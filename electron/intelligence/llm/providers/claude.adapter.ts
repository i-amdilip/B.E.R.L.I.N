import Anthropic from '@anthropic-ai/sdk';
import type {
  ContentBlockParam,
  MessageParam,
  Tool
} from '@anthropic-ai/sdk/resources/messages/messages.js';
import type {
  NormalizedMessage,
  NormalizedResponse,
  NormalizedToolCall,
  ProviderRequest
} from '../../shared/types.js';
import type { LLMProviderAdapter } from './provider.interface.js';
import type { CredentialStore } from '../../security/credentials.js';
import type { ProviderModelConfig } from '../provider-config.js';
import {
  ProviderAdapterError,
  buildNormalizedResponse,
  normalizeProviderError
} from '../response-normalizer.js';

function pushMergedMessage(
  target: MessageParam[],
  role: 'user' | 'assistant',
  blocks: ContentBlockParam[]
): void {
  if (blocks.length === 0) return;
  const last = target[target.length - 1];
  if (last && last.role === role) {
    const existing = Array.isArray(last.content)
      ? last.content
      : [{ type: 'text' as const, text: last.content }];
    last.content = [...existing, ...blocks];
  } else {
    target.push({ role, content: blocks });
  }
}

function mapMessagesToAnthropic(messages: NormalizedMessage[]): MessageParam[] {
  const result: MessageParam[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') continue;

    if (msg.role === 'tool' && msg.toolResult) {
      pushMergedMessage(result, 'user', [
        {
          type: 'tool_result',
          tool_use_id: msg.toolResult.toolCallId,
          content: msg.toolResult.content,
          is_error: msg.toolResult.isError
        }
      ]);
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: ContentBlockParam[] = [];
      if (msg.content.trim().length > 0) {
        blocks.push({ type: 'text', text: msg.content });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: call.arguments ?? {}
          });
        }
      }
      pushMergedMessage(result, 'assistant', blocks);
      continue;
    }

    // User message
    const blocks: ContentBlockParam[] = [];
    for (const att of msg.attachments ?? []) {
      if (att.kind === 'image' && att.dataBase64) {
        const supported = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        if (supported.includes(att.mimeType)) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: att.mimeType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
              data: att.dataBase64
            }
          });
        }
      } else if (att.textContent) {
        const label = att.fileName ? `[Attachment: ${att.fileName}]` : '[Attachment]';
        blocks.push({ type: 'text', text: `${label}\n${att.textContent}` });
      }
    }

    if (msg.content.trim().length > 0) {
      blocks.push({ type: 'text', text: msg.content });
    }
    pushMergedMessage(result, 'user', blocks);
  }

  // Anthropic Messages API requires the first turn to be from the user.
  while (result.length > 0 && result[0].role !== 'user') {
    result.shift();
  }

  return result;
}

export class ClaudeAdapter implements LLMProviderAdapter {
  public readonly id = 'claude' as const;
  public readonly displayName = 'Claude';
  public readonly defaultModel: string;
  public readonly fastModel: string;
  public readonly supportsWebSearch = false;
  public readonly supportsMultimodal = true;
  public readonly supportsTools = true;

  private readonly credentials: CredentialStore;
  private readonly defaultMaxOutputTokens: number;
  private client: Anthropic | null = null;
  private lastApiKey: string | null = null;

  constructor(credentials: CredentialStore, config: ProviderModelConfig) {
    this.credentials = credentials;
    this.defaultModel = config.defaultModel;
    this.fastModel = config.fastModel;
    this.defaultMaxOutputTokens = config.defaultMaxOutputTokens;
  }

  public isConfigured(): boolean {
    return this.credentials.hasApiKey('claude');
  }

  private getClient(): Anthropic {
    const apiKey = this.credentials.getApiKey('claude');
    if (!apiKey) {
      throw new ProviderAdapterError({
        provider: 'claude',
        code: 'not_configured',
        message: 'Anthropic API key is not configured.',
        retryable: false
      });
    }
    if (!this.client || this.lastApiKey !== apiKey) {
      this.client = new Anthropic({ apiKey, maxRetries: 0 });
      this.lastApiKey = apiKey;
    }
    return this.client;
  }

  public async generate(request: ProviderRequest): Promise<NormalizedResponse> {
    const started = Date.now();
    const model = request.model ?? this.defaultModel;

    try {
      const client = this.getClient();
      const messages = mapMessagesToAnthropic(request.messages);

      const tools: Tool[] = (request.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: {
          type: 'object',
          ...t.inputSchema
        }
      }));

      // Note: Do NOT pass removed sampling params (temperature/top_p/top_k) for Anthropic SDK v1+.
      const response = await client.messages.create(
        {
          model,
          max_tokens: request.maxOutputTokens ?? this.defaultMaxOutputTokens,
          system: request.systemPrompt,
          messages,
          ...(tools.length > 0 ? { tools } : {})
        },
        { signal: request.signal }
      );

      const textParts: string[] = [];
      const toolCalls: NormalizedToolCall[] = [];

      for (const block of response.content ?? []) {
        if (block.type === 'text') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            name: block.name,
            arguments:
              block.input && typeof block.input === 'object'
                ? (block.input as Record<string, unknown>)
                : {}
          });
        }
      }

      return buildNormalizedResponse({
        provider: 'claude',
        model: response.model || model,
        text: textParts.join('\n'),
        toolCalls,
        usage: {
          inputTokens: response.usage?.input_tokens,
          outputTokens: response.usage?.output_tokens
        },
        rawFinishReason: response.stop_reason,
        latencyMs: Date.now() - started,
        usedWebSearch: false,
        providerMetadata: { messageId: response.id }
      });
    } catch (error) {
      throw normalizeProviderError('claude', error);
    }
  }
}
