import type { Attachment, MemoryRecord, NormalizedMessage } from '../shared/types.js';
import type { ConversationManager, StoredMessage } from './conversation-manager.js';
import type { MemoryManager } from './memory-manager.js';
import type { MemoryRetrieval } from './retrieval.js';
import type { ConversationSummarizer } from './summarizer.js';
import { BERLIN_SYSTEM_PERSONA } from '../llm/provider-config.js';

export interface ContextBuildOptions {
  conversationId: string;
  userText: string;
  attachments?: Attachment[];
  recentMessageLimit?: number;
  memoryLimit?: number;
  recalledMessageLimit?: number;
  maxHistoryChars?: number;
  currentUserMessageId?: string;
}

export interface BuiltContext {
  systemPrompt: string;
  messages: NormalizedMessage[];
  includedMemoryCount: number;
  includedRecentMessageCount: number;
  includedRecalledMessageCount: number;
  includedSummary: boolean;
}

function formatMemoriesBlock(memories: MemoryRecord[]): string {
  if (memories.length === 0) return '';
  const lines = memories.map((m) => `- [${m.kind}] ${m.content}`);
  return `\n\nKnown persistent context about the user:\n${lines.join('\n')}`;
}

function formatRecalledMessages(messages: Array<{ message: NormalizedMessage }>): string {
  if (messages.length === 0) return '';
  const lines = messages.map((item) => {
    const role = item.message.role === 'user' ? 'User' : 'BERLIN';
    const snippet =
      item.message.content.length > 260
        ? `${item.message.content.slice(0, 257)}...`
        : item.message.content;
    return `- ${role}: ${snippet}`;
  });
  return `\n\nRelevant earlier conversation snippets (from B.E.R.L.I.N.'s permanent memory):\n${lines.join('\n')}`;
}

function toNormalized(msg: StoredMessage): NormalizedMessage {
  return {
    id: msg.id,
    role: msg.role,
    content: msg.content,
    attachments: msg.attachments,
    toolCalls: msg.toolCalls,
    toolResult: msg.toolResult,
    provider: msg.provider,
    model: msg.model,
    taskCategory: msg.taskCategory,
    createdAt: msg.createdAt
  };
}

/**
 * Reconstructs a canonical, provider-independent conversation context from SQLite.
 * Guarantees seamless continuity when switching between OpenAI, Claude, and Gemini
 * without ever sending the entire database or relying on provider-specific thread IDs.
 */
export class ContextManager {
  private readonly conversations: ConversationManager;
  private readonly memories: MemoryManager;
  private readonly retrieval: MemoryRetrieval;
  private readonly summarizer: ConversationSummarizer;

  constructor(
    conversations: ConversationManager,
    memories: MemoryManager,
    retrieval: MemoryRetrieval,
    summarizer: ConversationSummarizer
  ) {
    this.conversations = conversations;
    this.memories = memories;
    this.retrieval = retrieval;
    this.summarizer = summarizer;
  }

  public buildContext(options: ContextBuildOptions): BuiltContext {
    const recentLimit = options.recentMessageLimit ?? 12;
    const memoryLimit = options.memoryLimit ?? 8;
    const recalledLimit = options.recalledMessageLimit ?? 4;
    const maxHistoryChars = options.maxHistoryChars ?? 16_000;

    // 1. Fetch recent verbatim turns regardless of which provider generated them.
    const recentRaw = this.conversations.getRecentMessages(options.conversationId, recentLimit + 1);
    const recentFiltered = options.currentUserMessageId
      ? recentRaw.filter((m) => m.id !== options.currentUserMessageId)
      : recentRaw;
    const recentSlice = recentFiltered.slice(-recentLimit);

    // Enforce character budget from newest to oldest.
    const budgetedRecent: StoredMessage[] = [];
    let charCount = 0;
    for (let i = recentSlice.length - 1; i >= 0; i--) {
      const msg = recentSlice[i];
      const cost = msg.content.length;
      if (budgetedRecent.length > 0 && charCount + cost > maxHistoryChars) break;
      budgetedRecent.unshift(msg);
      charCount += cost;
    }

    const excludeIds = new Set<string>(budgetedRecent.map((m) => m.id));
    if (options.currentUserMessageId) excludeIds.add(options.currentUserMessageId);

    // 2. Retrieve relevant persistent memories.
    const relevantMemories = this.memories.getRelevantMemories(options.userText, memoryLimit);

    // 3. Include latest rolling summary if it exists.
    const summary = this.summarizer.getLatestSummary(options.conversationId);

    // 4. Retrieve semantically relevant older messages from outside the recent window.
    const recalled = this.retrieval.retrieveRelevantMessages(options.userText, {
      excludeMessageIds: excludeIds,
      limit: recalledLimit
    });

    // 5. Recent tool execution results (compact reference).
    const toolResults = this.conversations.getRecentToolResults(options.conversationId, 3);
    const toolBlock =
      toolResults.length > 0
        ? `\n\nRecent tool execution results:\n${toolResults
            .map((t) => `- ${t.toolName}: ${t.resultText.slice(0, 220)}`)
            .join('\n')}`
        : '';

    const summaryBlock = summary
      ? `\n\nSummary of earlier conversation (${summary.coveredMessageCount} messages):\n${summary.summaryText}`
      : '';

    const systemPrompt = [
      BERLIN_SYSTEM_PERSONA,
      `\nCurrent local date/time: ${new Date().toISOString()}`,
      formatMemoriesBlock(relevantMemories),
      summaryBlock,
      formatRecalledMessages(recalled),
      toolBlock
    ]
      .filter(Boolean)
      .join('');

    const messages: NormalizedMessage[] = budgetedRecent.map(toNormalized);
    messages.push({
      id: options.currentUserMessageId,
      role: 'user',
      content: options.userText,
      attachments: options.attachments
    });

    return {
      systemPrompt,
      messages,
      includedMemoryCount: relevantMemories.length,
      includedRecentMessageCount: budgetedRecent.length,
      includedRecalledMessageCount: recalled.length,
      includedSummary: Boolean(summary)
    };
  }
}
