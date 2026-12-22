import crypto from 'node:crypto';
import type { SummaryRecord } from '../shared/types.js';
import type { BerlinDatabase } from './database.js';
import type { ConversationManager, StoredMessage } from './conversation-manager.js';
import type { MemoryRetrieval } from './retrieval.js';

export type LlmSummarizeFn = (transcript: string, previousSummary: string | null) => Promise<string>;

export interface SummarizerOptions {
  /** Number of unsummarized messages before triggering a rolling summary. */
  triggerThreshold?: number;
  /** Number of most recent messages left verbatim outside the summary window. */
  keepRecentCount?: number;
}

function buildExtractiveSummary(messages: StoredMessage[], previousSummary: string | null): string {
  const highlights: string[] = [];
  if (previousSummary) {
    highlights.push(previousSummary.trim());
  }

  for (const m of messages) {
    const clean = m.content.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const prefix = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'BERLIN' : m.role;
    const snippet = clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
    highlights.push(`- ${prefix}: ${snippet}`);
  }

  const combined = highlights.join('\n');
  // Keep summaries compact while NEVER altering original messages in SQLite.
  return combined.length > 2_400 ? combined.slice(combined.length - 2_400) : combined;
}

export class ConversationSummarizer {
  private readonly berlinDb: BerlinDatabase;
  private readonly conversations: ConversationManager;
  private readonly retrieval: MemoryRetrieval;
  private readonly triggerThreshold: number;
  private readonly keepRecentCount: number;

  constructor(
    berlinDb: BerlinDatabase,
    conversations: ConversationManager,
    retrieval: MemoryRetrieval,
    options: SummarizerOptions = {}
  ) {
    this.berlinDb = berlinDb;
    this.conversations = conversations;
    this.retrieval = retrieval;
    this.triggerThreshold = options.triggerThreshold ?? 18;
    this.keepRecentCount = options.keepRecentCount ?? 10;
  }

  public getLatestSummary(conversationId: string): (SummaryRecord & { coveredUntilSeq: number }) | null {
    const row = this.berlinDb.db
      .prepare(
        `SELECT id, conversation_id, summary_text, covered_until_message_id,
                covered_until_seq, covered_message_count, created_at
         FROM summaries
         WHERE conversation_id = ?
         ORDER BY covered_until_seq DESC
         LIMIT 1`
      )
      .get(conversationId) as {
      id: string;
      conversation_id: string;
      summary_text: string;
      covered_until_message_id: string;
      covered_until_seq: number;
      covered_message_count: number;
      created_at: string;
    } | undefined;

    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      summaryText: row.summary_text,
      coveredUntilMessageId: row.covered_until_message_id,
      coveredUntilSeq: row.covered_until_seq,
      coveredMessageCount: row.covered_message_count,
      createdAt: row.created_at
    };
  }

  /**
   * Produces a new rolling summary if enough unsummarized messages have accumulated.
   * Original messages remain untouched in the `messages` table.
   */
  public async maybeSummarize(
    conversationId: string,
    llmSummarize?: LlmSummarizeFn
  ): Promise<SummaryRecord | null> {
    const totalCount = this.conversations.getMessageCount(conversationId);
    const previous = this.getLatestSummary(conversationId);
    const lastCoveredSeq = previous?.coveredUntilSeq ?? 0;
    const unsummarizedCount = totalCount - lastCoveredSeq;

    if (unsummarizedCount < this.triggerThreshold) {
      return null;
    }

    const targetSeq = totalCount - this.keepRecentCount;
    if (targetSeq <= lastCoveredSeq) {
      return null;
    }

    const slice = this.conversations.getMessagesBetweenSeq(conversationId, lastCoveredSeq, targetSeq);
    if (slice.length === 0) return null;

    let summaryText: string;
    if (llmSummarize) {
      try {
        const transcript = slice
          .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
          .join('\n');
        const generated = await llmSummarize(transcript, previous?.summaryText ?? null);
        summaryText = generated.trim() || buildExtractiveSummary(slice, previous?.summaryText ?? null);
      } catch {
        summaryText = buildExtractiveSummary(slice, previous?.summaryText ?? null);
      }
    } else {
      summaryText = buildExtractiveSummary(slice, previous?.summaryText ?? null);
    }

    const lastMsg = slice[slice.length - 1];
    const id = `sum_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const coveredCount = (previous?.coveredMessageCount ?? 0) + slice.length;

    this.berlinDb.db
      .prepare(
        `INSERT INTO summaries (
          id, conversation_id, summary_text, covered_until_message_id,
          covered_until_seq, covered_message_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, conversationId, summaryText, lastMsg.id, lastMsg.seq, coveredCount, now);

    this.retrieval.indexEmbedding('summary', id, summaryText);

    return {
      id,
      conversationId,
      summaryText,
      coveredUntilMessageId: lastMsg.id,
      coveredMessageCount: coveredCount,
      createdAt: now
    };
  }
}
