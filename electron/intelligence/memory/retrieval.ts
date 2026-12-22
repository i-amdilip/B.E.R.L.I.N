import type { MemoryKind, MemoryRecord, NormalizedMessage } from '../shared/types.js';
import type { BerlinDatabase } from './database.js';

export interface EmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  embed(text: string): Float32Array;
}

/**
 * Provider-independent async embedding contract for future local neural models
 * (e.g. Ollama `nomic-embed-text`, ONNX/transformers.js, llama.cpp embeddings).
 * Keeping this decoupled from LLM providers ensures BERLIN owns its vector index.
 */
export interface AsyncEmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  readonly isLocal: boolean;
  embed(text: string): Promise<Float32Array>;
  embedBatch?(texts: string[]): Promise<Float32Array[]>;
  healthCheck?(): Promise<boolean>;
}

export function wrapSyncEmbeddingProvider(
  syncProvider: EmbeddingProvider,
  isLocal = true
): AsyncEmbeddingProvider {
  return {
    modelId: syncProvider.modelId,
    dimensions: syncProvider.dimensions,
    isLocal,
    async embed(text: string): Promise<Float32Array> {
      return syncProvider.embed(text);
    },
    async embedBatch(texts: string[]): Promise<Float32Array[]> {
      return texts.map((t) => syncProvider.embed(t));
    },
    async healthCheck(): Promise<boolean> {
      return true;
    }
  };
}

const DEFAULT_VECTOR_DIM = 256;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by',
  'from', 'as', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'me', 'my',
  'you', 'your', 'we', 'our', 'they', 'their', 'he', 'she', 'do', 'does', 'did',
  'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'what', 'when',
  'where', 'who', 'why', 'how', 'about', 'into', 'just', 'so', 'not', 'no', 'yes'
]);

function fnv1aHash(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_+#./-]+/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

/**
 * Deterministic, provider-independent local embedding generator.
 * Uses signed feature hashing over word unigrams, bigrams, and character 4-grams,
 * producing an L2-normalized Float32Array with zero external API or model dependencies.
 * Can be replaced with a local neural EmbeddingProvider (e.g. Ollama / transformers) later.
 */
export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  public readonly modelId = 'berlin-local-hash-v1';
  public readonly dimensions: number;

  constructor(dimensions = DEFAULT_VECTOR_DIM) {
    this.dimensions = dimensions;
  }

  public embed(text: string): Float32Array {
    const vec = new Float32Array(this.dimensions);
    const tokens = tokenize(text);
    if (tokens.length === 0) return vec;

    const addFeature = (feature: string, weight: number) => {
      const h = fnv1aHash(feature);
      const idx = h % this.dimensions;
      const sign = (h & 0x80000000) === 0 ? 1 : -1;
      vec[idx] += sign * weight;
    };

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      addFeature(`u:${tok}`, 1.0);
      if (i + 1 < tokens.length) {
        addFeature(`b:${tok}_${tokens[i + 1]}`, 1.25);
      }
      // Character 4-grams improve fuzzy matching across inflections (e.g. debug/debugging).
      if (tok.length >= 4) {
        for (let j = 0; j <= tok.length - 4; j++) {
          addFeature(`c:${tok.slice(j, j + 4)}`, 0.35);
        }
      }
    }

    let normSq = 0;
    for (let i = 0; i < vec.length; i++) {
      normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (let i = 0; i < vec.length; i++) {
        vec[i] /= norm;
      }
    }
    return vec;
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

function toBuffer(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function fromBuffer(raw: Uint8Array): Float32Array {
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  return new Float32Array(copy.buffer);
}

function toFtsQuery(query: string): string {
  const tokens = tokenize(query).slice(0, 10);
  if (tokens.length === 0) return '';
  return tokens
    .map((t) => `"${t.replace(/"/g, '')}"*`)
    .join(' OR ');
}

function recencyBoost(isoDate: string): number {
  const ageMs = Math.max(0, Date.now() - Date.parse(isoDate));
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  return 1 / (1 + ageDays / 30);
}

export interface ScoredMemory {
  memory: MemoryRecord;
  score: number;
}

export interface ScoredMessage {
  messageId: string;
  conversationId: string;
  message: NormalizedMessage;
  score: number;
}

export class MemoryRetrieval {
  private readonly berlinDb: BerlinDatabase;
  private readonly embedder: EmbeddingProvider;

  constructor(berlinDb: BerlinDatabase, embedder?: EmbeddingProvider) {
    this.berlinDb = berlinDb;
    this.embedder = embedder ?? new LocalHashEmbeddingProvider();
  }

  public indexEmbedding(ownerType: 'memory' | 'message' | 'summary', ownerId: string, text: string): void {
    const vec = this.embedder.embed(text);
    this.berlinDb.db
      .prepare(
        `INSERT INTO embeddings (owner_type, owner_id, model, dimensions, vector_blob, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_type, owner_id, model) DO UPDATE SET
           dimensions = excluded.dimensions,
           vector_blob = excluded.vector_blob,
           updated_at = excluded.updated_at`
      )
      .run(
        ownerType,
        ownerId,
        this.embedder.modelId,
        this.embedder.dimensions,
        toBuffer(vec),
        new Date().toISOString()
      );
  }

  public findSimilarMemory(text: string, minSimilarity = 0.86): { memoryId: string; similarity: number } | null {
    const queryVec = this.embedder.embed(text);
    const rows = this.berlinDb.db
      .prepare(
        `SELECT e.owner_id AS memory_id, e.vector_blob
         FROM embeddings e
         JOIN memories m ON m.id = e.owner_id
         WHERE e.owner_type = 'memory' AND e.model = ? AND m.active = 1`
      )
      .all(this.embedder.modelId) as Array<{ memory_id: string; vector_blob: Uint8Array }>;

    let best: { memoryId: string; similarity: number } | null = null;
    for (const row of rows) {
      const sim = cosineSimilarity(queryVec, fromBuffer(row.vector_blob));
      if (sim >= minSimilarity && (!best || sim > best.similarity)) {
        best = { memoryId: row.memory_id, similarity: sim };
      }
    }
    return best;
  }

  public retrieveMemories(query: string, limit = 8): ScoredMemory[] {
    const queryVec = this.embedder.embed(query);
    const ftsScores = new Map<string, number>();

    const ftsQuery = toFtsQuery(query);
    if (ftsQuery) {
      try {
        const ftsRows = this.berlinDb.db
          .prepare(
            `SELECT memory_id, bm25(memories_fts) AS rank
             FROM memories_fts
             WHERE memories_fts MATCH ?
             ORDER BY rank
             LIMIT 30`
          )
          .all(ftsQuery) as Array<{ memory_id: string; rank: number }>;

        for (const r of ftsRows) {
          // FTS5 bm25 returns negative values where more negative = better match.
          const normalized = 1 / (1 + Math.max(0, 1 + r.rank));
          ftsScores.set(r.memory_id, normalized);
        }
      } catch {
        // Ignore malformed FTS match expressions gracefully.
      }
    }

    const memRows = this.berlinDb.db
      .prepare(
        `SELECT m.id, m.kind, m.content, m.importance, m.tags_json, m.source_message_id,
                m.conversation_id, m.active, m.created_at, m.updated_at, e.vector_blob
         FROM memories m
         LEFT JOIN embeddings e
           ON e.owner_type = 'memory' AND e.owner_id = m.id AND e.model = ?
         WHERE m.active = 1
         ORDER BY m.importance DESC, m.updated_at DESC
         LIMIT 200`
      )
      .all(this.embedder.modelId) as Array<{
      id: string;
      kind: MemoryKind;
      content: string;
      importance: number;
      tags_json: string;
      source_message_id: string | null;
      conversation_id: string | null;
      active: number;
      created_at: string;
      updated_at: string;
      vector_blob: Uint8Array | null;
    }>;

    const scored: ScoredMemory[] = memRows.map((row) => {
      const fts = ftsScores.get(row.id) ?? 0;
      const vec = row.vector_blob ? Math.max(0, cosineSimilarity(queryVec, fromBuffer(row.vector_blob))) : 0;
      const importance = Math.min(1, Math.max(0, row.importance));
      const recency = recencyBoost(row.updated_at);
      // High-importance personal/preference memories still surface cleanly even for general turns.
      const basePriority = row.kind === 'personal' || row.kind === 'preference' ? 0.14 : 0.06;
      const score = fts * 0.42 + vec * 0.34 + importance * 0.16 + recency * 0.08 + basePriority;

      let tags: string[] = [];
      try {
        tags = JSON.parse(row.tags_json) as string[];
      } catch {
        tags = [];
      }

      return {
        memory: {
          id: row.id,
          kind: row.kind,
          content: row.content,
          importance: row.importance,
          tags,
          sourceMessageId: row.source_message_id,
          conversationId: row.conversation_id,
          active: row.active === 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        },
        score
      };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  public retrieveRelevantMessages(
    query: string,
    options: { excludeMessageIds?: Set<string>; limit?: number } = {}
  ): ScoredMessage[] {
    const limit = options.limit ?? 5;
    const exclude = options.excludeMessageIds ?? new Set<string>();
    const queryVec = this.embedder.embed(query);
    const ftsScores = new Map<string, number>();

    const ftsQuery = toFtsQuery(query);
    if (ftsQuery) {
      try {
        const ftsRows = this.berlinDb.db
          .prepare(
            `SELECT message_id, bm25(messages_fts) AS rank
             FROM messages_fts
             WHERE messages_fts MATCH ?
             ORDER BY rank
             LIMIT 40`
          )
          .all(ftsQuery) as Array<{ message_id: string; rank: number }>;

        for (const r of ftsRows) {
          ftsScores.set(r.message_id, 1 / (1 + Math.max(0, 1 + r.rank)));
        }
      } catch {
        // Ignore FTS parse issues gracefully.
      }
    }

    const candidates = this.berlinDb.db
      .prepare(
        `SELECT m.id, m.conversation_id, m.role, m.content, m.provider, m.model,
                m.task_category, m.created_at, e.vector_blob
         FROM messages m
         LEFT JOIN embeddings e
           ON e.owner_type = 'message' AND e.owner_id = m.id AND e.model = ?
         WHERE m.role IN ('user', 'assistant')
         ORDER BY m.created_at DESC
         LIMIT 250`
      )
      .all(this.embedder.modelId) as Array<{
      id: string;
      conversation_id: string;
      role: 'user' | 'assistant';
      content: string;
      provider: string | null;
      model: string | null;
      task_category: string | null;
      created_at: string;
      vector_blob: Uint8Array | null;
    }>;

    const scored: ScoredMessage[] = [];
    for (const row of candidates) {
      if (exclude.has(row.id)) continue;
      const fts = ftsScores.get(row.id) ?? 0;
      const vec = row.vector_blob ? Math.max(0, cosineSimilarity(queryVec, fromBuffer(row.vector_blob))) : 0;
      if (fts < 0.05 && vec < 0.22) continue;

      const score = fts * 0.55 + vec * 0.35 + recencyBoost(row.created_at) * 0.1;
      scored.push({
        messageId: row.id,
        conversationId: row.conversation_id,
        message: {
          id: row.id,
          role: row.role,
          content: row.content,
          provider: (row.provider as NormalizedMessage['provider']) ?? undefined,
          model: row.model ?? undefined,
          taskCategory: (row.task_category as NormalizedMessage['taskCategory']) ?? undefined,
          createdAt: row.created_at
        },
        score
      });
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
