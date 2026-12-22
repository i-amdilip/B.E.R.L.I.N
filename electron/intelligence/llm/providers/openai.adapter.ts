import OpenAI from 'openai';
import type {
  ResponseInputItem,
  Tool
} from 'openai/resources/responses/responses.js';
import type {
  NormalizedCitation,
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
  normalizeProviderError,
  safeJsonParseObject
} from '../response-normalizer.js';

function mapMessagesToOpenAIInput(messages: NormalizedMessage[]): ResponseInputItem[] {
  const items: ResponseInputItem[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') continue;

    if (msg.role === 'tool' && msg.toolResult) {
      items.push({
        type: 'function_call_output',
        call_id: msg.toolResult.toolCallId,
        output: msg.toolResult.content
      });
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.content.trim().length > 0) {
        items.push({
          role: 'assistant',
          content: msg.content
        });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          items.push({
            type: 'function_call',
            call_id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {})
          });
        }
      }
      continue;
    }

    // User message (supports optional multimodal image/text attachments)
    const attachments = msg.attachments ?? [];
    const hasBinaryMedia = attachments.some((a) => a.kind === 'image' && a.dataBase64);
    const textParts: string[] = [];
    if (msg.content.trim().length > 0) textParts.push(msg.content);

    for (const att of attachments) {
      if (att.textContent) {
        const label = att.fileName ? `[Attachment: ${att.fileName}]` : '[Attachment]';
        textParts.push(`${label}\n${att.textContent}`);
      }
    }

    if (!hasBinaryMedia) {
      items.push({
        role: 'user',
        content: textParts.join('\n\n')
      });
      continue;
    }

    const contentParts: Array<
      | { type: 'input_text'; text: string }
      | { type: 'input_image'; image_url: string; detail: 'auto' }
    > = [];

    if (textParts.length > 0) {
      contentParts.push({ type: 'input_text', text: textParts.join('\n\n') });
    }
    for (const att of attachments) {
      if (att.kind === 'image' && att.dataBase64) {
        contentParts.push({
          type: 'input_image',
          image_url: `data:${att.mimeType};base64,${att.dataBase64}`,
          detail: 'auto'
        });
      }
    }

    items.push({
      role: 'user',
      content: contentParts
    });
  }

  return items;
}

export class OpenAIAdapter implements LLMProviderAdapter {
  public readonly id = 'openai' as const;
  public readonly displayName = 'OpenAI';
  public readonly defaultModel: string;
  public readonly fastModel: string;
  public readonly supportsWebSearch = true;
  public readonly supportsMultimodal = true;
  public readonly supportsTools = true;

  private readonly credentials: CredentialStore;
  private readonly defaultMaxOutputTokens: number;
  private client: OpenAI | null = null;
  private lastApiKey: string | null = null;

  constructor(credentials: CredentialStore, config: ProviderModelConfig) {
    this.credentials = credentials;
    this.defaultModel = config.defaultModel;
    this.fastModel = config.fastModel;
    this.defaultMaxOutputTokens = config.defaultMaxOutputTokens;
  }

  public isConfigured(): boolean {
    return this.credentials.hasApiKey('openai');
  }

  private getClient(): OpenAI {
    const apiKey = this.credentials.getApiKey('openai');
    if (!apiKey) {
      throw new ProviderAdapterError({
        provider: 'openai',
        code: 'not_configured',
        message: 'OpenAI API key is not configured.',
        retryable: false
      });
    }
    if (!this.client || this.lastApiKey !== apiKey) {
      this.client = new OpenAI({ apiKey, maxRetries: 0 });
      this.lastApiKey = apiKey;
    }
    return this.client;
  }

  public async generate(request: ProviderRequest): Promise<NormalizedResponse> {
    const started = Date.now();
    const model = request.model ?? this.defaultModel;

    try {
      const client = this.getClient();
      const input = mapMessagesToOpenAIInput(request.messages);

      const tools: Tool[] = [];
      if (request.useWebSearch) {
        tools.push({ type: 'web_search' });
      }
      if (request.tools) {
        for (const t of request.tools) {
          tools.push({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: t.inputSchema,
            strict: false
          });
        }
      }

      const response = await client.responses.create(
        {
          model,
          instructions: request.systemPrompt,
          input,
          max_output_tokens: request.maxOutputTokens ?? this.defaultMaxOutputTokens,
          ...(tools.length > 0 ? { tools } : {})
        },
        { signal: request.signal }
      );

      const toolCalls: NormalizedToolCall[] = [];
      const citations: NormalizedCitation[] = [];
      const searchQueries: string[] = [];

      for (const item of response.output ?? []) {
        if (item.type === 'function_call') {
          toolCalls.push({
            id: item.call_id,
            name: item.name,
            arguments: safeJsonParseObject(item.arguments)
          });
        } else if (item.type === 'web_search_call') {
          const action = (item as unknown as { action?: { query?: string } }).action;
          if (action?.query) searchQueries.push(action.query);
        } else if (item.type === 'message') {
          for (const part of item.content ?? []) {
            if (part.type === 'output_text' && part.annotations) {
              for (const ann of part.annotations) {
                if (ann.type === 'url_citation' && ann.url) {
                  citations.push({
                    title: ann.title || ann.url,
                    url: ann.url
                  });
                }
              }
            }
          }
        }
      }

      return buildNormalizedResponse({
        provider: 'openai',
        model: response.model || model,
        text: response.output_text ?? '',
        toolCalls,
        citations,
        searchQueries,
        usage: {
          inputTokens: response.usage?.input_tokens,
          outputTokens: response.usage?.output_tokens,
          totalTokens: response.usage?.total_tokens
        },
        rawFinishReason: response.status,
        latencyMs: Date.now() - started,
        usedWebSearch: Boolean(request.useWebSearch && (searchQueries.length > 0 || citations.length > 0)),
        providerMetadata: { responseId: response.id }
      });
    } catch (error) {
      throw normalizeProviderError('openai', error);
    }
  }
}
