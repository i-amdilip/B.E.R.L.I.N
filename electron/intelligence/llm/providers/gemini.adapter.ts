import type { Content, GoogleGenAI, Part, Tool } from '@google/genai' with { 'resolution-mode': 'import' };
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
  normalizeProviderError
} from '../response-normalizer.js';

function mapMessagesToGeminiContents(messages: NormalizedMessage[]): Content[] {
  const contents: Content[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') continue;

    if (msg.role === 'tool' && msg.toolResult) {
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: msg.toolResult.toolName,
              response: {
                result: msg.toolResult.content,
                isError: Boolean(msg.toolResult.isError)
              }
            }
          }
        ]
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const parts: Part[] = [];
      if (msg.content.trim().length > 0) parts.push({ text: msg.content });
      for (const call of msg.toolCalls ?? []) {
        parts.push({
          functionCall: {
            name: call.name,
            args: call.arguments ?? {}
          }
        });
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
      continue;
    }

    // User message (supports multimodal inlineData for images, audio, and PDFs/docs)
    const parts: Part[] = [];
    for (const att of msg.attachments ?? []) {
      if (att.dataBase64 && (att.kind === 'image' || att.kind === 'audio' || att.kind === 'document')) {
        parts.push({
          inlineData: {
            mimeType: att.mimeType,
            data: att.dataBase64
          }
        });
      } else if (att.textContent) {
        const label = att.fileName ? `[Attachment: ${att.fileName}]` : '[Attachment]';
        parts.push({ text: `${label}\n${att.textContent}` });
      }
    }
    if (msg.content.trim().length > 0) {
      parts.push({ text: msg.content });
    }
    if (parts.length > 0) {
      contents.push({ role: 'user', parts });
    }
  }

  return contents;
}

export class GeminiAdapter implements LLMProviderAdapter {
  public readonly id = 'gemini' as const;
  public readonly displayName = 'Gemini';
  public readonly defaultModel: string;
  public readonly fastModel: string;
  public readonly supportsWebSearch: boolean;
  public readonly supportsMultimodal = true;
  public readonly supportsTools = true;

  private readonly credentials: CredentialStore;
  private readonly defaultMaxOutputTokens: number;
  private client: GoogleGenAI | null = null;
  private lastApiKey: string | null = null;

  constructor(
    credentials: CredentialStore,
    config: ProviderModelConfig,
    options?: { searchEnabled?: boolean }
  ) {
    this.credentials = credentials;
    this.defaultModel = config.defaultModel;
    this.fastModel = config.fastModel;
    this.defaultMaxOutputTokens = config.defaultMaxOutputTokens;
    this.supportsWebSearch = Boolean(options?.searchEnabled);
  }

  public isConfigured(): boolean {
    return this.credentials.hasApiKey('gemini');
  }

  private async getClient(): Promise<GoogleGenAI> {
    const apiKey = this.credentials.getApiKey('gemini');
    if (!apiKey) {
      throw new ProviderAdapterError({
        provider: 'gemini',
        code: 'not_configured',
        message: 'Gemini API key is not configured.',
        retryable: false
      });
    }
    if (!this.client || this.lastApiKey !== apiKey) {
      // Dynamic import supports `@google/genai` ESM exports from CommonJS main process.
      const mod = await import('@google/genai');
      this.client = new mod.GoogleGenAI({ apiKey });
      this.lastApiKey = apiKey;
    }
    return this.client;
  }

  public async generate(request: ProviderRequest): Promise<NormalizedResponse> {
    const started = Date.now();
    const model = request.model ?? this.defaultModel;

    try {
      const client = await this.getClient();
      const contents = mapMessagesToGeminiContents(request.messages);

      const tools: Tool[] = [];
      // Enable Google Search grounding for current news, latest updates, and research.
      if (request.useWebSearch) {
        tools.push({ googleSearch: {} });
      }
      if (request.tools && request.tools.length > 0) {
        tools.push({
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parametersJsonSchema: t.inputSchema
          }))
        });
      }

      const response = await client.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: request.systemPrompt,
          maxOutputTokens: request.maxOutputTokens ?? this.defaultMaxOutputTokens,
          ...(tools.length > 0 ? { tools } : {}),
          ...(request.signal ? { abortSignal: request.signal } : {})
        }
      });

      const candidate = response.candidates?.[0];
      const toolCalls: NormalizedToolCall[] = [];

      for (const fc of response.functionCalls ?? []) {
        toolCalls.push({
          id: fc.id ?? `gemini_fc_${Date.now()}_${toolCalls.length}`,
          name: fc.name ?? 'unknown_tool',
          arguments:
            fc.args && typeof fc.args === 'object'
              ? (fc.args as Record<string, unknown>)
              : {}
        });
      }

      const citations: NormalizedCitation[] = [];
      const groundingMetadata = candidate?.groundingMetadata;
      const searchQueries = groundingMetadata?.webSearchQueries ?? [];

      for (const chunk of groundingMetadata?.groundingChunks ?? []) {
        if (chunk.web?.uri) {
          citations.push({
            title: chunk.web.title || chunk.web.uri,
            url: chunk.web.uri
          });
        }
      }

      return buildNormalizedResponse({
        provider: 'gemini',
        model: response.modelVersion || model,
        text: response.text ?? '',
        toolCalls,
        citations,
        searchQueries,
        usage: {
          inputTokens: response.usageMetadata?.promptTokenCount,
          outputTokens: response.usageMetadata?.candidatesTokenCount,
          totalTokens: response.usageMetadata?.totalTokenCount
        },
        rawFinishReason: candidate?.finishReason,
        latencyMs: Date.now() - started,
        usedWebSearch: Boolean(
          request.useWebSearch && (searchQueries.length > 0 || citations.length > 0)
        )
      });
    } catch (error) {
      throw normalizeProviderError('gemini', error);
    }
  }
}
