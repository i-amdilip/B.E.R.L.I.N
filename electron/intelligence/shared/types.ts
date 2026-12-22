export type ProviderId = 'openai' | 'claude' | 'gemini';

export type TaskCategory =
  | 'general'
  | 'explanation'
  | 'coding'
  | 'debugging'
  | 'architecture'
  | 'code_analysis'
  | 'reasoning'
  | 'current_news'
  | 'research'
  | 'multimodal';

export type TaskComplexity = 'low' | 'medium' | 'high';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface Attachment {
  id?: string;
  kind: 'image' | 'audio' | 'document' | 'text';
  mimeType: string;
  /** Base64-encoded bytes (for images/audio/small documents) or omitted when textContent is set. */
  dataBase64?: string;
  /** Plain text payload for code/text attachments. */
  textContent?: string;
  fileName?: string;
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface NormalizedToolResult {
  toolCallId: string;
  toolName: string;
  content: string;
  isError?: boolean;
}

export interface NormalizedToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface NormalizedCitation {
  title: string;
  url: string;
  snippet?: string;
}

export interface NormalizedUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface NormalizedMessage {
  id?: string;
  role: MessageRole;
  content: string;
  attachments?: Attachment[];
  toolCalls?: NormalizedToolCall[];
  toolResult?: NormalizedToolResult;
  /** Source metadata (audit/continuity only; never used as a provider session ID). */
  provider?: ProviderId;
  model?: string;
  taskCategory?: TaskCategory;
  createdAt?: string;
}

export interface ProviderRequest {
  /** Unified B.E.R.L.I.N. persona + contextual system instructions. */
  systemPrompt: string;
  /** Reconstructed canonical conversation messages (provider-independent). */
  messages: NormalizedMessage[];
  /** Explicit model override for this call. */
  model?: string;
  /** Optional tool schemas (strictly allowlisted, never unrestricted shell). */
  tools?: NormalizedToolDefinition[];
  /** Request live web/search grounding (used by Gemini for fresh news/research). */
  useWebSearch?: boolean;
  /** Upper bound on generated tokens. */
  maxOutputTokens?: number;
  /** Abort signal for cancellation / timeouts. */
  signal?: AbortSignal;
  /** Internal tag for logging/diagnostics. */
  requestId?: string;
}

export interface NormalizedResponse {
  provider: ProviderId;
  model: string;
  text: string;
  toolCalls: NormalizedToolCall[];
  citations: NormalizedCitation[];
  searchQueries: string[];
  usage: NormalizedUsage;
  finishReason: 'stop' | 'length' | 'tool_call' | 'safety' | 'other';
  latencyMs: number;
  usedWebSearch: boolean;
  /** Optional safe provider response metadata (never secrets or raw headers). */
  providerMetadata?: Record<string, unknown>;
}

export type ProviderErrorCode =
  | 'auth'
  | 'insufficient_credits'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'server'
  | 'model_not_found'
  | 'bad_request'
  | 'not_configured'
  | 'provider_disabled'
  | 'unsupported'
  | 'unknown';

export interface NormalizedProviderError {
  provider: ProviderId;
  code: ProviderErrorCode;
  message: string;
  statusCode?: number;
  retryable: boolean;
  causeName?: string;
}

export type OverrideScope = 'once' | 'sticky';

export interface ManualOverride {
  provider: ProviderId;
  scope: OverrideScope;
  rawPhrase?: string;
}

export interface TaskClassification {
  category: TaskCategory;
  complexity: TaskComplexity;
  needsFreshData: boolean;
  isMultimodal: boolean;
  confidence: number;
  source: 'override' | 'rule' | 'llm_classifier' | 'default';
  reason: string;
  /** User-requested prompt with override prefix stripped, if applicable. */
  cleanedPrompt?: string;
  override?: ManualOverride | null;
  clearStickyOverride?: boolean;
}

export interface RoutingDecision {
  primaryProvider: ProviderId;
  primaryModel: string;
  fallbackChain: ProviderId[];
  classification: TaskClassification;
  useWebSearch: boolean;
  overridden: boolean;
}

export type MemoryKind =
  | 'personal'
  | 'project'
  | 'preference'
  | 'decision'
  | 'task'
  | 'fact';

export interface MemoryRecord {
  id: string;
  kind: MemoryKind;
  content: string;
  importance: number;
  tags: string[];
  sourceMessageId?: string | null;
  conversationId?: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface SummaryRecord {
  id: string;
  conversationId: string;
  summaryText: string;
  coveredUntilMessageId: string;
  coveredMessageCount: number;
  createdAt: string;
}

export interface ToolResultRecord {
  id: string;
  conversationId: string;
  messageId?: string | null;
  toolCallId: string;
  toolName: string;
  argumentsJson: string;
  resultText: string;
  isError: boolean;
  createdAt: string;
}

export interface AssistantStatusPayload {
  mode: 'idle' | 'listening' | 'thinking';
  activeProvider: ProviderId | null;
  activeModel: string | null;
  lastCategory: TaskCategory | null;
  switching: boolean;
  stickyProvider: ProviderId | null;
  error: string | null;
  configuredProviders: ProviderId[];
  updatedAt: string;
}

export interface BerlinReply {
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  text: string;
  provider: ProviderId;
  model: string;
  routing: RoutingDecision;
  citations: NormalizedCitation[];
  searchQueries: string[];
  usage: NormalizedUsage;
  fallbackUsed: boolean;
  attempts: Array<{
    provider: ProviderId;
    model: string;
    ok: boolean;
    latencyMs: number;
    errorCode?: ProviderErrorCode;
  }>;
  memoriesExtracted: number;
}
