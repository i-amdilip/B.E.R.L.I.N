import type {
  NormalizedCitation,
  NormalizedProviderError,
  NormalizedResponse,
  NormalizedToolCall,
  NormalizedUsage,
  ProviderErrorCode,
  ProviderId
} from '../shared/types.js';
import { safeErrorMessage } from '../shared/logger.js';

export class ProviderAdapterError extends Error {
  public readonly normalized: NormalizedProviderError;

  constructor(normalized: NormalizedProviderError) {
    super(normalized.message);
    this.name = 'ProviderAdapterError';
    this.normalized = normalized;
  }
}

export function normalizeUsage(partial: Partial<NormalizedUsage>): NormalizedUsage {
  const inputTokens =
    typeof partial.inputTokens === 'number' && Number.isFinite(partial.inputTokens)
      ? partial.inputTokens
      : undefined;
  const outputTokens =
    typeof partial.outputTokens === 'number' && Number.isFinite(partial.outputTokens)
      ? partial.outputTokens
      : undefined;
  const totalTokens =
    typeof partial.totalTokens === 'number' && Number.isFinite(partial.totalTokens)
      ? partial.totalTokens
      : inputTokens !== undefined && outputTokens !== undefined
        ? inputTokens + outputTokens
        : undefined;

  return { inputTokens, outputTokens, totalTokens };
}

export function dedupeCitations(citations: NormalizedCitation[]): NormalizedCitation[] {
  const seen = new Set<string>();
  const out: NormalizedCitation[] = [];
  for (const cite of citations) {
    const url = cite.url?.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      title: cite.title?.trim() || url,
      url,
      snippet: cite.snippet?.trim() || undefined
    });
  }
  return out;
}

export function normalizeFinishReason(
  raw: string | null | undefined,
  toolCalls: NormalizedToolCall[]
): NormalizedResponse['finishReason'] {
  if (toolCalls.length > 0) return 'tool_call';
  if (!raw) return 'stop';
  const lowered = raw.toLowerCase();
  if (lowered.includes('stop') || lowered.includes('end_turn') || lowered.includes('completed')) {
    return 'stop';
  }
  if (lowered.includes('length') || lowered.includes('max_token') || lowered.includes('incomplete')) {
    return 'length';
  }
  if (lowered.includes('tool') || lowered.includes('function')) {
    return 'tool_call';
  }
  if (lowered.includes('safety') || lowered.includes('refusal') || lowered.includes('filter')) {
    return 'safety';
  }
  return 'other';
}

export function buildNormalizedResponse(params: {
  provider: ProviderId;
  model: string;
  text: string;
  toolCalls?: NormalizedToolCall[];
  citations?: NormalizedCitation[];
  searchQueries?: string[];
  usage?: Partial<NormalizedUsage>;
  rawFinishReason?: string | null;
  latencyMs: number;
  usedWebSearch: boolean;
  providerMetadata?: Record<string, unknown>;
}): NormalizedResponse {
  const toolCalls = params.toolCalls ?? [];
  return {
    provider: params.provider,
    model: params.model,
    text: params.text.trim(),
    toolCalls,
    citations: dedupeCitations(params.citations ?? []),
    searchQueries: Array.from(new Set((params.searchQueries ?? []).filter(Boolean))),
    usage: normalizeUsage(params.usage ?? {}),
    finishReason: normalizeFinishReason(params.rawFinishReason, toolCalls),
    latencyMs: params.latencyMs,
    usedWebSearch: params.usedWebSearch,
    providerMetadata: params.providerMetadata
  };
}

export function normalizeProviderError(
  provider: ProviderId,
  error: unknown
): ProviderAdapterError {
  if (error instanceof ProviderAdapterError) return error;

  const message = safeErrorMessage(error);
  const errObj = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const statusCode =
    typeof errObj.status === 'number'
      ? errObj.status
      : typeof errObj.statusCode === 'number'
        ? errObj.statusCode
        : undefined;
  const causeName = error instanceof Error ? error.name : undefined;
  const lower = message.toLowerCase();

  let code: ProviderErrorCode = 'unknown';
  let retryable = false;

  if (
    causeName === 'AbortError' ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    statusCode === 408
  ) {
    code = 'timeout';
    retryable = true;
  } else if (statusCode === 401 || statusCode === 403 || lower.includes('api key') || lower.includes('unauthorized') || lower.includes('invalid x-api-key')) {
    code = 'auth';
    retryable = false;
  } else if (
    statusCode === 404 ||
    lower.includes('model_not_found') ||
    lower.includes('does not exist') ||
    (lower.includes('model') && lower.includes('not found'))
  ) {
    code = 'model_not_found';
    retryable = false;
  } else if (
    lower.includes('no credits') ||
    lower.includes('credit balance is too low') ||
    lower.includes('insufficient_quota') ||
    lower.includes('purchase credits') ||
    lower.includes('billing')
  ) {
    code = 'insufficient_credits';
    retryable = false;
  } else if (statusCode === 429 || lower.includes('rate limit') || lower.includes('quota')) {
    code = 'rate_limit';
    retryable = true;
  } else if (statusCode !== undefined && statusCode >= 500) {
    code = 'server';
    retryable = true;
  } else if (
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('fetch failed') ||
    lower.includes('network')
  ) {
    code = 'network';
    retryable = true;
  } else if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    code = 'bad_request';
    retryable = false;
  }

  return new ProviderAdapterError({
    provider,
    code,
    message,
    statusCode,
    retryable,
    causeName
  });
}

export function safeJsonParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}
