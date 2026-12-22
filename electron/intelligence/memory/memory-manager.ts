import crypto from 'node:crypto';
import type { MemoryKind, MemoryRecord } from '../shared/types.js';
import type { BerlinDatabase } from './database.js';
import type { MemoryRetrieval } from './retrieval.js';

export interface AddMemoryInput {
  kind: MemoryKind;
  content: string;
  importance?: number;
  tags?: string[];
  sourceMessageId?: string | null;
  conversationId?: string | null;
}

export class MemoryManager {
  private readonly berlinDb: BerlinDatabase;
  private readonly retrieval: MemoryRetrieval;

  constructor(berlinDb: BerlinDatabase, retrieval: MemoryRetrieval) {
    this.berlinDb = berlinDb;
    this.retrieval = retrieval;
  }

  public addMemory(input: AddMemoryInput): { record: MemoryRecord; deduplicated: boolean } {
    const content = input.content.trim().replace(/\s+/g, ' ');
    if (!content) throw new Error('Memory content cannot be empty.');

    const normalized = content.toLowerCase();
    const exactMatch = this.berlinDb.db
      .prepare('SELECT id FROM memories WHERE active = 1 AND lower(content) = ? LIMIT 1')
      .get(normalized) as { id: string } | undefined;

    if (exactMatch) {
      this.touchMemory(exactMatch.id, input.importance);
      return { record: this.getMemory(exactMatch.id)!, deduplicated: true };
    }

    const nearMatch = this.retrieval.findSimilarMemory(content, 0.9);
    if (nearMatch) {
      this.touchMemory(nearMatch.memoryId, input.importance);
      return { record: this.getMemory(nearMatch.memoryId)!, deduplicated: true };
    }

    const id = `mem_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const importance = Math.min(1, Math.max(0.1, input.importance ?? 0.65));
    const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)));

    this.berlinDb.db
      .prepare(
        `INSERT INTO memories (
          id, kind, content, importance, tags_json, source_message_id,
          conversation_id, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        id,
        input.kind,
        content,
        importance,
        JSON.stringify(tags),
        input.sourceMessageId ?? null,
        input.conversationId ?? null,
        now,
        now
      );

    this.berlinDb.db
      .prepare('INSERT INTO memories_fts (memory_id, kind, content, tags) VALUES (?, ?, ?, ?)')
      .run(id, input.kind, content, tags.join(' '));

    this.retrieval.indexEmbedding('memory', id, `${input.kind} ${content} ${tags.join(' ')}`);

    return {
      record: {
        id,
        kind: input.kind,
        content,
        importance,
        tags,
        sourceMessageId: input.sourceMessageId ?? null,
        conversationId: input.conversationId ?? null,
        active: true,
        createdAt: now,
        updatedAt: now
      },
      deduplicated: false
    };
  }

  public getMemory(id: string): MemoryRecord | null {
    const row = this.berlinDb.db
      .prepare('SELECT * FROM memories WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listMemories(options: { kind?: MemoryKind; limit?: number; includeInactive?: boolean } = {}): MemoryRecord[] {
    const limit = options.limit ?? 50;
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (!options.includeInactive) clauses.push('active = 1');
    if (options.kind) {
      clauses.push('kind = ?');
      params.push(options.kind);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.berlinDb.db
      .prepare(`SELECT * FROM memories ${where} ORDER BY importance DESC, updated_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRow(r));
  }

  public deactivateMemory(id: string): void {
    this.berlinDb.db
      .prepare('UPDATE memories SET active = 0, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
    this.berlinDb.db
      .prepare('DELETE FROM memories_fts WHERE memory_id = ?')
      .run(id);
  }

  public getRelevantMemories(query: string, limit = 8): MemoryRecord[] {
    return this.retrieval.retrieveMemories(query, limit).map((s) => s.memory);
  }

  private touchMemory(id: string, newImportance?: number): void {
    const now = new Date().toISOString();
    if (newImportance !== undefined) {
      this.berlinDb.db
        .prepare('UPDATE memories SET importance = MAX(importance, ?), updated_at = ? WHERE id = ?')
        .run(Math.min(1, Math.max(0.1, newImportance)), now, id);
    } else {
      this.berlinDb.db
        .prepare('UPDATE memories SET updated_at = ? WHERE id = ?')
        .run(now, id);
    }
  }

  private mapRow(row: Record<string, unknown>): MemoryRecord {
    let tags: string[] = [];
    if (typeof row.tags_json === 'string') {
      try {
        tags = JSON.parse(row.tags_json) as string[];
      } catch {
        tags = [];
      }
    }

    return {
      id: String(row.id),
      kind: row.kind as MemoryKind,
      content: String(row.content),
      importance: Number(row.importance),
      tags,
      sourceMessageId: (row.source_message_id as string | null) ?? null,
      conversationId: (row.conversation_id as string | null) ?? null,
      active: Number(row.active) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }
}
