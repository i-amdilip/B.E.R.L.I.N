import type { MemoryKind, MemoryRecord } from '../shared/types.js';
import type { MemoryManager } from './memory-manager.js';

export interface MemoryCandidate {
  kind: MemoryKind;
  content: string;
  importance: number;
  tags: string[];
}

interface ExtractionRule {
  kind: MemoryKind;
  pattern: RegExp;
  importance: number;
  tags: string[];
  format?: (match: RegExpMatchArray) => string;
}

const EXTRACTION_RULES: ExtractionRule[] = [
  {
    kind: 'personal',
    pattern: /\bremember(?:\s+that)?\s+(.{6,220}?)(?:[.!]|$)/i,
    importance: 0.92,
    tags: ['explicit']
  },
  {
    kind: 'personal',
    pattern: /\bmy name is\s+([A-Z][a-zA-Z' -]{1,50})/i,
    importance: 0.95,
    tags: ['identity', 'name'],
    format: (m) => `User's name is ${m[1].trim()}.`
  },
  {
    kind: 'personal',
    pattern: /\b(?:i live in|i am based in|i'm based in|i am from)\s+([A-Za-z][A-Za-z ,'-]{2,60}?)(?:[.!,]|$)/i,
    importance: 0.8,
    tags: ['location'],
    format: (m) => `User lives in / is based in ${m[1].trim()}.`
  },
  {
    kind: 'preference',
    pattern: /\b(?:i prefer|always use|i like to use|please always)\s+(.{4,160}?)(?:[.!]|$)/i,
    importance: 0.82,
    tags: ['preference'],
    format: (m) => `User prefers: ${m[1].trim()}.`
  },
  {
    kind: 'project',
    pattern: /\b(?:i am working on|i'm working on|i am building|i'm building|my project is)\s+(.{4,180}?)(?:[.!]|$)/i,
    importance: 0.84,
    tags: ['project'],
    format: (m) => `Ongoing project: ${m[1].trim()}.`
  },
  {
    kind: 'decision',
    pattern: /\b(?:we decided to|i decided to|let's go with|we chose)\s+(.{4,180}?)(?:[.!]|$)/i,
    importance: 0.8,
    tags: ['decision'],
    format: (m) => `Decision made: ${m[1].trim()}.`
  },
  {
    kind: 'task',
    pattern: /\b(?:i need to|remind me to|todo:|task:)\s+(.{4,180}?)(?:[.!]|$)/i,
    importance: 0.78,
    tags: ['task'],
    format: (m) => `Ongoing task: ${m[1].trim()}.`
  }
];

function containsSecretLikeValue(text: string): boolean {
  return (
    /\bsk-[A-Za-z0-9_-]{12,}\b/.test(text) ||
    /\bAIza[0-9A-Za-z_-]{20,}\b/.test(text) ||
    /\bpassword\s*[:=]/i.test(text) ||
    /\bapi[_-]?key\s*[:=]/i.test(text)
  );
}

/**
 * Extracts durable memories from user statements without extra LLM API calls.
 * Filters out ephemeral questions and refuses to persist secret-like values.
 */
export class MemoryExtractor {
  private readonly memoryManager: MemoryManager;

  constructor(memoryManager: MemoryManager) {
    this.memoryManager = memoryManager;
  }

  public extractCandidates(userText: string): MemoryCandidate[] {
    const trimmed = userText.trim();
    if (!trimmed || trimmed.length < 10) return [];
    if (containsSecretLikeValue(trimmed)) return [];

    // Avoid turning plain questions into facts.
    const sentences = trimmed.split(/(?<=[.!?])\s+/);
    const candidates: MemoryCandidate[] = [];
    const seen = new Set<string>();

    for (const sentence of sentences) {
      if (sentence.trim().endsWith('?') && !/\bremember\b/i.test(sentence)) continue;

      for (const rule of EXTRACTION_RULES) {
        const match = sentence.match(rule.pattern);
        if (!match) continue;
        const formatted = rule.format ? rule.format(match) : match[1].trim();
        const key = `${rule.kind}:${formatted.toLowerCase()}`;
        if (!formatted || seen.has(key)) continue;
        seen.add(key);

        candidates.push({
          kind: rule.kind,
          content: formatted,
          importance: rule.importance,
          tags: rule.tags
        });
      }
    }

    return candidates;
  }

  public extractAndPersist(params: {
    userText: string;
    sourceMessageId?: string | null;
    conversationId?: string | null;
  }): MemoryRecord[] {
    const candidates = this.extractCandidates(params.userText);
    const saved: MemoryRecord[] = [];
    for (const c of candidates) {
      const { record, deduplicated } = this.memoryManager.addMemory({
        kind: c.kind,
        content: c.content,
        importance: c.importance,
        tags: c.tags,
        sourceMessageId: params.sourceMessageId,
        conversationId: params.conversationId
      });
      if (!deduplicated) saved.push(record);
    }
    return saved;
  }
}
