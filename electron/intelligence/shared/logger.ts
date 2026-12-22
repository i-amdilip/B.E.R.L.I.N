import type { ProviderId, ProviderErrorCode, TaskCategory, NormalizedUsage } from './types.js';

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /(api[_-]?key|authorization|token|secret)["']?\s*[:=]\s*["']?[^\s"',}]{8,}/gi
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (match.toLowerCase().startsWith('bearer ')) return 'Bearer [REDACTED]';
      return '[REDACTED]';
    });
  }
  return out;
}

export function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return redactSecrets(error.message);
  if (typeof error === 'string') return redactSecrets(error);
  try {
    return redactSecrets(JSON.stringify(error));
  } catch {
    return 'Unknown error';
  }
}

export interface ProviderEventLog {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  provider?: ProviderId;
  model?: string;
  category?: TaskCategory;
  latencyMs?: number;
  usage?: NormalizedUsage;
  errorCode?: ProviderErrorCode;
  fallbackFrom?: ProviderId;
  message?: string;
}

export type LogSink = (entry: ProviderEventLog) => void;

const sinks: Set<LogSink> = new Set();

export function registerLogSink(sink: LogSink): () => void {
  sinks.add(sink);
  return () => sinks.delete(sink);
}

export function logEvent(entry: Omit<ProviderEventLog, 'timestamp'>): void {
  const sanitized: ProviderEventLog = {
    ...entry,
    timestamp: new Date().toISOString(),
    message: entry.message ? redactSecrets(entry.message) : undefined
  };

  for (const sink of sinks) {
    try {
      sink(sanitized);
    } catch {
      // Never let logging failures break core execution.
    }
  }

  const line = JSON.stringify(sanitized);
  if (sanitized.level === 'error') {
    console.error(`[BERLIN] ${line}`);
  } else if (sanitized.level === 'warn') {
    console.warn(`[BERLIN] ${line}`);
  } else if (process.env.BERLIN_DEBUG === '1') {
    console.info(`[BERLIN] ${line}`);
  }
}
