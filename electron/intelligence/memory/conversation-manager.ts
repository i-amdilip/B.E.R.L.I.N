import crypto from 'node:crypto';
import type {
  Attachment,
  ConversationRecord,
  NormalizedCitation,
  NormalizedMessage,
  NormalizedToolCall,
  NormalizedToolResult,
  NormalizedUsage,
  ProviderId,
  TaskCategory,
  ToolResultRecord
} from '../shared/types.js';
import type { BerlinDatabase } from './database.js';
import type { MemoryRetrieval } from './retrieval.js';

export interface StoredMessage extends NormalizedMessage {
  id: string;
  conversationId: string;
  seq: number;
  citations: NormalizedCitation[];
  searchQueries: string[];
  usage: NormalizedUsage;
  createdAt: string;
}

export interface AppendMessageInput {
  conversationId: string;
  role: NormalizedMessage['role'];
  content: string;
  attachments?: Attachment[];
  toolCalls?: NormalizedToolCall[];
  toolResult?: NormalizedToolResult;
  citations?: NormalizedCitation[];
  searchQueries?: string[];
  provider?: ProviderId;
  model?: string;
  taskCategory?: TaskCategory;
  usage?: NormalizedUsage;
}

export class ConversationManager {
  private readonly berlinDb: BerlinDatabase;
  private readonly retrieval: MemoryRetrieval;

  constructor(berlinDb: BerlinDatabase, retrieval: MemoryRetrieval) {
    this.berlinDb = berlinDb;
    this.retrieval = retrieval;
  }

  public createConversation(title = 'Main Session'): ConversationRecord {
    const id = `conv_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    this.berlinDb.db
      .prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, title, now, now);
    this.berlinDb.setSetting('active_conversation_id', id);
    return { id, title, createdAt: now, updatedAt: now };
  }

  public getConversation(id: string): ConversationRecord | null {
    const row = this.berlinDb.db
      .prepare('SELECT id, title, created_at, updated_at FROM conversations WHERE id = ?')
      .get(id) as { id: string; title: string; created_at: string; updated_at: string } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  public getOrCreateActiveConversation(): ConversationRecord {
    const activeId = this.berlinDb.getSetting('active_conversation_id');
    if (activeId) {
      const existing = this.getConversation(activeId);
      if (existing) return existing;
    }

    const latest = this.berlinDb.db
      .prepare('SELECT id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC LIMIT 1')
      .get() as { id: string; title: string; created_at: string; updated_at: string } | undefined;

    if (latest) {
      this.berlinDb.setSetting('active_conversation_id', latest.id);
      return {
        id: latest.id,
        title: latest.title,
        createdAt: latest.created_at,
        updatedAt: latest.updated_at
      };
    }

    return this.createConversation('Main Session');
  }

  public listConversations(limit = 20): ConversationRecord[] {
    const rows = this.berlinDb.db
      .prepare('SELECT id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Array<{ id: string; title: string; created_at: string; updated_at: string }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  public appendMessage(input: AppendMessageInput): StoredMessage {
    const id = `msg_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    const seqRow = this.berlinDb.db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE conversation_id = ?')
      .get(input.conversationId) as { next_seq: number };
    const seq = seqRow.next_seq;

    // Never store raw huge image/audio blobs directly in the FTS index or text column.
    const sanitizedAttachments = input.attachments?.map((a) => ({
      id: a.id,
      kind: a.kind,
      mimeType: a.mimeType,
      fileName: a.fileName,
      textContent: a.textContent?.slice(0, 8_000)
    }));

    this.berlinDb.db
      .prepare(
        `INSERT INTO messages (
          id, conversation_id, seq, role, content, attachments_json, tool_calls_json,
          tool_result_json, citations_json, search_queries_json, provider, model,
          task_category, input_tokens, output_tokens, total_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.conversationId,
        seq,
        input.role,
        input.content,
        sanitizedAttachments ? JSON.stringify(sanitizedAttachments) : null,
        input.toolCalls ? JSON.stringify(input.toolCalls) : null,
        input.toolResult ? JSON.stringify(input.toolResult) : null,
        input.citations ? JSON.stringify(input.citations) : null,
        input.searchQueries ? JSON.stringify(input.searchQueries) : null,
        input.provider ?? null,
        input.model ?? null,
        input.taskCategory ?? null,
        input.usage?.inputTokens ?? null,
        input.usage?.outputTokens ?? null,
        input.usage?.totalTokens ?? null,
        now
      );

    this.berlinDb.db
      .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
      .run(now, input.conversationId);

    // Auto-title conversation on first user message.
    if (seq === 1 && input.role === 'user') {
      const title = input.content.replace(/\s+/g, ' ').trim().slice(0, 64) || 'Main Session';
      this.berlinDb.db
        .prepare('UPDATE conversations SET title = ? WHERE id = ? AND title = ?')
        .run(title, input.conversationId, 'Main Session');
    }

    if (input.content.trim().length > 0 && (input.role === 'user' || input.role === 'assistant')) {
      this.berlinDb.db
        .prepare('INSERT INTO messages_fts (message_id, conversation_id, content) VALUES (?, ?, ?)')
        .run(id, input.conversationId, input.content);
      this.retrieval.indexEmbedding('message', id, input.content);
    }

    return {
      id,
      conversationId: input.conversationId,
      seq,
      role: input.role,
      content: input.content,
      attachments: sanitizedAttachments,
      toolCalls: input.toolCalls,
      toolResult: input.toolResult,
      citations: input.citations ?? [],
      searchQueries: input.searchQueries ?? [],
      provider: input.provider,
      model: input.model,
      taskCategory: input.taskCategory,
      usage: input.usage ?? {},
      createdAt: now
    };
  }

  public recordToolResult(params: {
    conversationId: string;
    messageId?: string | null;
    toolCallId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    resultText: string;
    isError?: boolean;
  }): ToolResultRecord {
    const id = `tool_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const argumentsJson = JSON.stringify(params.arguments ?? {});
    this.berlinDb.db
      .prepare(
        `INSERT INTO tool_results (
          id, conversation_id, message_id, tool_call_id, tool_name,
          arguments_json, result_text, is_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.conversationId,
        params.messageId ?? null,
        params.toolCallId,
        params.toolName,
        argumentsJson,
        params.resultText,
        params.isError ? 1 : 0,
        now
      );

    return {
      id,
      conversationId: params.conversationId,
      messageId: params.messageId ?? null,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      argumentsJson,
      resultText: params.resultText,
      isError: Boolean(params.isError),
      createdAt: now
    };
  }

  public getRecentMessages(conversationId: string, limit = 16): StoredMessage[] {
    const rows = this.berlinDb.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`
      )
      .all(conversationId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRow(r));
  }

  public getMessagesBetweenSeq(
    conversationId: string,
    afterSeqExclusive: number,
    upToSeqInclusive: number
  ): StoredMessage[] {
    const rows = this.berlinDb.db
      .prepare(
        `SELECT * FROM messages
         WHERE conversation_id = ? AND seq > ? AND seq <= ?
         ORDER BY seq ASC`
      )
      .all(conversationId, afterSeqExclusive, upToSeqInclusive) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRow(r));
  }

  public getAllMessages(conversationId: string): StoredMessage[] {
    const rows = this.berlinDb.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC')
      .all(conversationId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public getMessageCount(conversationId: string): number {
    const row = this.berlinDb.db
      .prepare('SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ?')
      .get(conversationId) as { count: number };
    return row.count;
  }

  public getRecentToolResults(conversationId: string, limit = 5): ToolResultRecord[] {
    const rows = this.berlinDb.db
      .prepare(
        `SELECT id, conversation_id, message_id, tool_call_id, tool_name,
                arguments_json, result_text, is_error, created_at
         FROM tool_results
         WHERE conversation_id = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(conversationId, limit) as Array<{
      id: string;
      conversation_id: string;
      message_id: string | null;
      tool_call_id: string;
      tool_name: string;
      arguments_json: string;
      result_text: string;
      is_error: number;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      messageId: r.message_id,
      toolCallId: r.tool_call_id,
      toolName: r.tool_name,
      argumentsJson: r.arguments_json,
      resultText: r.result_text,
      isError: r.is_error === 1,
      createdAt: r.created_at
    }));
  }

  private mapRow(r: Record<string, unknown>): StoredMessage {
    const parseJson = <T>(val: unknown, fallback: T): T => {
      if (typeof val !== 'string' || !val) return fallback;
      try {
        return JSON.parse(val) as T;
      } catch {
        return fallback;
      }
    };

    return {
      id: String(r.id),
      conversationId: String(r.conversation_id),
      seq: Number(r.seq),
      role: r.role as NormalizedMessage['role'],
      content: String(r.content ?? ''),
      attachments: parseJson<Attachment[] | undefined>(r.attachments_json, undefined),
      toolCalls: parseJson<NormalizedToolCall[] | undefined>(r.tool_calls_json, undefined),
      toolResult: parseJson<NormalizedToolResult | undefined>(r.tool_result_json, undefined),
      citations: parseJson<NormalizedCitation[]>(r.citations_json, []),
      searchQueries: parseJson<string[]>(r.search_queries_json, []),
      provider: (r.provider as ProviderId | null) ?? undefined,
      model: (r.model as string | null) ?? undefined,
      taskCategory: (r.task_category as TaskCategory | null) ?? undefined,
      usage: {
        inputTokens: typeof r.input_tokens === 'number' ? r.input_tokens : undefined,
        outputTokens: typeof r.output_tokens === 'number' ? r.output_tokens : undefined,
        totalTokens: typeof r.total_tokens === 'number' ? r.total_tokens : undefined
      },
      createdAt: String(r.created_at)
    };
  }
}
