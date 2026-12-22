import path from 'node:path';
import type {
  AssistantStatusPayload,
  Attachment,
  BerlinReply,
  ConversationRecord,
  MemoryKind,
  MemoryRecord,
  ProviderId,
  TaskCategory
} from './shared/types.js';
import { registerLogSink, logEvent, type ProviderEventLog } from './shared/logger.js';
import { CredentialStore, loadDevEnvFile } from './security/credentials.js';
import { loadProviderConfig, type BerlinLLMConfig } from './llm/provider-config.js';
import { OpenAIAdapter } from './llm/providers/openai.adapter.js';
import { ClaudeAdapter } from './llm/providers/claude.adapter.js';
import { GeminiAdapter } from './llm/providers/gemini.adapter.js';
import { ModelRouter } from './llm/model-router.js';
import type { LLMProviderAdapter } from './llm/providers/provider.interface.js';
import { BerlinDatabase } from './memory/database.js';
import { MemoryRetrieval } from './memory/retrieval.js';
import { ConversationManager, type StoredMessage } from './memory/conversation-manager.js';
import { MemoryManager } from './memory/memory-manager.js';
import { MemoryExtractor } from './memory/memory-extractor.js';
import { ConversationSummarizer } from './memory/summarizer.js';
import { ContextManager } from './memory/context-manager.js';
import { GeminiSttProvider, type SttAudioInput, type SttProvider } from './voice/stt.service.js';
import { prepareTextForSpeech } from './voice/tts.service.js';

const STICKY_OVERRIDE_SETTING_KEY = 'sticky_provider_override';

export interface BerlinCoreOptions {
  /** Directory where SQLite database and encrypted credential store live. */
  dataDir: string;
  /** Optional explicit DB path (e.g. ':memory:' for tests). */
  dbPath?: string;
  /** Optional custom LLM config (defaults to env-backed loadProviderConfig()). */
  config?: BerlinLLMConfig;
  /** Optional custom credential store. */
  credentials?: CredentialStore;
  /** Optional injected provider adapters (useful for unit/integration tests). */
  adapters?: LLMProviderAdapter[];
  /** Optional status listener pushed to the Electron orb window. */
  onStatusChange?: (status: AssistantStatusPayload) => void;
}

export interface HandleMessageInput {
  text: string;
  conversationId?: string;
  attachments?: Attachment[];
  overrideProvider?: ProviderId;
  overrideScope?: 'once' | 'sticky';
  signal?: AbortSignal;
}

export class BerlinCore {
  public readonly credentials: CredentialStore;
  public readonly config: BerlinLLMConfig;
  public readonly database: BerlinDatabase;
  public readonly retrieval: MemoryRetrieval;
  public readonly conversations: ConversationManager;
  public readonly memories: MemoryManager;
  public readonly memoryExtractor: MemoryExtractor;
  public readonly summarizer: ConversationSummarizer;
  public readonly contextManager: ContextManager;
  public readonly router: ModelRouter;
  public readonly stt: SttProvider;

  private readonly onStatusChange?: (status: AssistantStatusPayload) => void;
  private readonly unregisterLogSink: () => void;
  private status: AssistantStatusPayload;

  constructor(options: BerlinCoreOptions) {
    // Ensure dev `.env` overrides (including provider enabled flags and model IDs) load before config.
    loadDevEnvFile();
    this.credentials = options.credentials ?? new CredentialStore(options.dataDir);
    this.config = options.config ?? loadProviderConfig();
    this.onStatusChange = options.onStatusChange;

    const dbPath = options.dbPath ?? path.join(options.dataDir, 'berlin-memory.sqlite');
    this.database = new BerlinDatabase(dbPath);
    this.retrieval = new MemoryRetrieval(this.database);
    this.conversations = new ConversationManager(this.database, this.retrieval);
    this.memories = new MemoryManager(this.database, this.retrieval);
    this.memoryExtractor = new MemoryExtractor(this.memories);
    this.summarizer = new ConversationSummarizer(
      this.database,
      this.conversations,
      this.retrieval
    );
    this.contextManager = new ContextManager(
      this.conversations,
      this.memories,
      this.retrieval,
      this.summarizer
    );

    // Record sanitized usage & error logs into SQLite (never API keys).
    this.unregisterLogSink = registerLogSink((entry) => this.persistLogEvent(entry));

    let geminiAdapter: GeminiAdapter | null = null;
    const adapters: LLMProviderAdapter[] = [];

    if (options.adapters) {
      for (const a of options.adapters) {
        if (this.config.providers[a.id]?.enabled) {
          adapters.push(a);
          if (a.id === 'gemini') geminiAdapter = a as GeminiAdapter;
        } else {
          logEvent({
            level: 'info',
            event: 'provider_disabled',
            provider: a.id,
            message: `${a.displayName} is disabled for testing and was not initialized.`
          });
        }
      }
    } else {
      // Only instantiate ENABLED providers so disabled provider API keys are never even read.
      if (this.config.providers.openai.enabled) {
        adapters.push(new OpenAIAdapter(this.credentials, this.config.providers.openai));
      } else {
        logEvent({
          level: 'info',
          event: 'provider_disabled',
          provider: 'openai',
          message: 'OpenAI is disabled for testing. Adapter kept intact but not initialized.'
        });
      }

      if (this.config.providers.claude.enabled) {
        adapters.push(new ClaudeAdapter(this.credentials, this.config.providers.claude));
      } else {
        logEvent({
          level: 'info',
          event: 'provider_disabled',
          provider: 'claude',
          message: 'Claude is disabled for testing. Adapter kept intact but not initialized.'
        });
      }

      if (this.config.providers.gemini.enabled) {
        geminiAdapter = new GeminiAdapter(this.credentials, this.config.providers.gemini, {
          searchEnabled: this.config.geminiSearchEnabled
        });
        adapters.push(geminiAdapter);
      } else {
        logEvent({
          level: 'info',
          event: 'provider_disabled',
          provider: 'gemini',
          message: 'Gemini is disabled for testing. Adapter kept intact but not initialized.'
        });
      }
    }

    this.router = new ModelRouter(this.config, adapters);
    this.stt = new GeminiSttProvider(geminiAdapter);

    // Restore persisted sticky provider override only if that provider is currently enabled.
    const savedSticky = this.database.getSetting(STICKY_OVERRIDE_SETTING_KEY);
    if (savedSticky === 'openai' || savedSticky === 'claude' || savedSticky === 'gemini') {
      if (this.router.isProviderEnabled(savedSticky)) {
        this.router.setStickyOverride(savedSticky);
      } else {
        logEvent({
          level: 'warn',
          event: 'override_rejected_disabled',
          provider: savedSticky,
          message: `Persisted sticky override "${savedSticky}" ignored because provider is disabled for testing.`
        });
      }
    }

    this.status = {
      mode: 'idle',
      activeProvider: this.router.getStickyOverride(),
      activeModel: null,
      lastCategory: null,
      switching: false,
      stickyProvider: this.router.getStickyOverride(),
      error: null,
      configuredProviders: this.router.getConfiguredProviders(),
      updatedAt: new Date().toISOString()
    };
  }

  public getStatus(): AssistantStatusPayload {
    return {
      ...this.status,
      stickyProvider: this.router.getStickyOverride(),
      configuredProviders: this.router.getConfiguredProviders()
    };
  }

  public setStickyOverride(provider: ProviderId | null): AssistantStatusPayload {
    this.router.setStickyOverride(provider);
    if (provider) {
      this.database.setSetting(STICKY_OVERRIDE_SETTING_KEY, provider);
    } else {
      this.database.deleteSetting(STICKY_OVERRIDE_SETTING_KEY);
    }
    this.updateStatus({
      stickyProvider: provider,
      activeProvider: provider ?? this.status.activeProvider,
      error: null
    });
    return this.getStatus();
  }

  public listConversations(limit = 20): ConversationRecord[] {
    return this.conversations.listConversations(limit);
  }

  public getConversationMessages(conversationId: string): StoredMessage[] {
    return this.conversations.getAllMessages(conversationId);
  }

  public listMemories(kind?: MemoryKind, limit = 50): MemoryRecord[] {
    return this.memories.listMemories({ kind, limit });
  }

  public async handleMessage(input: HandleMessageInput): Promise<BerlinReply> {
    const trimmed = input.text.trim();
    if (!trimmed) throw new Error('Message text cannot be empty.');

    const conversation = input.conversationId
      ? this.conversations.getConversation(input.conversationId) ??
        this.conversations.createConversation()
      : this.conversations.getOrCreateActiveConversation();

    const recentHistory = this.conversations.getRecentMessages(conversation.id, 6);

    this.updateStatus({
      mode: 'thinking',
      switching: false,
      error: null
    });

    try {
      const explicitOverride = input.overrideProvider
        ? { provider: input.overrideProvider, scope: input.overrideScope ?? 'once' }
        : undefined;

      const decision = await this.router.planRoute({
        prompt: trimmed,
        attachments: input.attachments,
        recentHistory,
        explicitOverride
      });

      // Persist sticky override transitions triggered by natural language.
      if (decision.classification.clearStickyOverride) {
        this.database.deleteSetting(STICKY_OVERRIDE_SETTING_KEY);
      } else if (decision.classification.override?.scope === 'sticky') {
        this.database.setSetting(STICKY_OVERRIDE_SETTING_KEY, decision.classification.override.provider);
      }

      const effectivePrompt = decision.classification.cleanedPrompt?.trim() ?? trimmed;

      // Save user message in canonical SQLite history before calling any provider.
      const userMsg = this.conversations.appendMessage({
        conversationId: conversation.id,
        role: 'user',
        content: trimmed,
        attachments: input.attachments,
        taskCategory: decision.classification.category
      });

      // Extract durable personal/project/preference/decision/task memories locally.
      const extracted = this.memoryExtractor.extractAndPersist({
        userText: effectivePrompt || trimmed,
        sourceMessageId: userMsg.id,
        conversationId: conversation.id
      });

      // Handle pure mode-switch commands ("Switch to Gemini", "Switch back to auto") without an API call.
      const isPureModeSwitch =
        decision.classification.clearStickyOverride ||
        (decision.classification.override?.scope === 'sticky' && effectivePrompt.length === 0);

      if (isPureModeSwitch) {
        const replyText = decision.classification.clearStickyOverride
          ? 'Automatic model routing is back on. I will choose the best engine for each request.'
          : `Understood. Switched to ${decision.primaryProvider.toUpperCase()} until you tell me otherwise. Your memory and conversation remain intact.`;

        const assistantMsg = this.conversations.appendMessage({
          conversationId: conversation.id,
          role: 'assistant',
          content: replyText,
          provider: decision.primaryProvider,
          model: decision.primaryModel,
          taskCategory: decision.classification.category
        });

        this.updateStatus({
          mode: 'idle',
          activeProvider: this.router.getStickyOverride(),
          activeModel: null,
          lastCategory: decision.classification.category,
          switching: false,
          stickyProvider: this.router.getStickyOverride(),
          error: null
        });

        return {
          conversationId: conversation.id,
          userMessageId: userMsg.id,
          assistantMessageId: assistantMsg.id,
          text: replyText,
          provider: decision.primaryProvider,
          model: decision.primaryModel,
          routing: decision,
          citations: [],
          searchQueries: [],
          usage: {},
          fallbackUsed: false,
          attempts: [],
          memoriesExtracted: extracted.length
        };
      }

      // Build canonical cross-provider context from SQLite.
      const context = this.contextManager.buildContext({
        conversationId: conversation.id,
        userText: effectivePrompt,
        attachments: input.attachments,
        currentUserMessageId: userMsg.id
      });

      const previousProvider = this.status.activeProvider;
      if (previousProvider && previousProvider !== decision.primaryProvider) {
        this.updateStatus({
          switching: true,
          activeProvider: decision.primaryProvider,
          activeModel: decision.primaryModel,
          lastCategory: decision.classification.category
        });
      }

      const execution = await this.router.execute({
        decision,
        request: {
          systemPrompt: context.systemPrompt,
          messages: context.messages,
          signal: input.signal,
          requestId: userMsg.id
        },
        onStatus: (evt) => {
          this.updateStatus({
            mode: evt.phase === 'succeeded' || evt.phase === 'failed' ? 'idle' : 'thinking',
            activeProvider: evt.provider ?? this.status.activeProvider,
            activeModel: evt.model,
            lastCategory: (evt.category as TaskCategory | null) ?? this.status.lastCategory,
            switching: evt.phase === 'switching',
            error: evt.error ?? null
          });
        }
      });

      // Persist assistant response + provenance + citations + token usage in SQLite.
      const assistantMsg = this.conversations.appendMessage({
        conversationId: conversation.id,
        role: 'assistant',
        content: execution.response.text,
        toolCalls: execution.response.toolCalls.length > 0 ? execution.response.toolCalls : undefined,
        citations: execution.response.citations,
        searchQueries: execution.response.searchQueries,
        provider: execution.response.provider,
        model: execution.response.model,
        taskCategory: decision.classification.category,
        usage: execution.response.usage
      });

      // Persist any tool call records gracefully for future tool-execution loops.
      if (execution.response.toolCalls.length > 0) {
        for (const call of execution.response.toolCalls) {
          this.conversations.recordToolResult({
            conversationId: conversation.id,
            messageId: assistantMsg.id,
            toolCallId: call.id,
            toolName: call.name,
            arguments: call.arguments,
            resultText: 'Pending execution confirmation',
            isError: false
          });
        }
      }

      // Rolling summary in background (original messages are NEVER modified or deleted).
      void this.summarizer.maybeSummarize(conversation.id).catch(() => {
        // Never disrupt user replies for optional background summarization.
      });

      this.updateStatus({
        mode: 'idle',
        activeProvider: execution.response.provider,
        activeModel: execution.response.model,
        lastCategory: decision.classification.category,
        switching: false,
        stickyProvider: this.router.getStickyOverride(),
        error: null
      });

      return {
        conversationId: conversation.id,
        userMessageId: userMsg.id,
        assistantMessageId: assistantMsg.id,
        text: execution.response.text,
        provider: execution.response.provider,
        model: execution.response.model,
        routing: execution.decision,
        citations: execution.response.citations,
        searchQueries: execution.response.searchQueries,
        usage: execution.response.usage,
        fallbackUsed: execution.fallbackUsed,
        attempts: execution.attempts,
        memoriesExtracted: extracted.length
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to process request.';
      this.updateStatus({
        mode: 'idle',
        switching: false,
        error: message
      });
      throw err;
    }
  }

  public async handleVoiceAudio(input: SttAudioInput): Promise<{
    transcript: string;
    spokenText: string;
    empty: boolean;
    reply: BerlinReply | null;
  }> {
    this.updateStatus({
      mode: 'thinking',
      switching: false,
      error: null
    });

    try {
      const transcription = await this.stt.transcribe(input);
      if (transcription.empty) {
        this.updateStatus({
          mode: 'idle',
          switching: false,
          error: null
        });
        return {
          transcript: '',
          spokenText: '',
          empty: true,
          reply: null
        };
      }

      const reply = await this.handleMessage({
        text: transcription.text,
        signal: input.signal
      });

      return {
        transcript: transcription.text,
        spokenText: prepareTextForSpeech(reply.text),
        empty: false,
        reply
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Voice processing failed.';
      this.updateStatus({
        mode: 'idle',
        switching: false,
        error: message
      });
      throw err;
    }
  }

  public close(): void {
    this.unregisterLogSink();
    this.database.close();
  }

  private updateStatus(partial: Partial<AssistantStatusPayload>): void {
    this.status = {
      ...this.status,
      ...partial,
      stickyProvider: this.router.getStickyOverride(),
      configuredProviders: this.router.getConfiguredProviders(),
      updatedAt: new Date().toISOString()
    };
    this.onStatusChange?.({ ...this.status });
  }

  private persistLogEvent(entry: ProviderEventLog): void {
    try {
      this.database.db
        .prepare(
          `INSERT INTO provider_events (
            level, event, provider, model, category, latency_ms,
            input_tokens, output_tokens, error_code, fallback_from, message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.level,
          entry.event,
          entry.provider ?? null,
          entry.model ?? null,
          entry.category ?? null,
          entry.latencyMs ?? null,
          entry.usage?.inputTokens ?? null,
          entry.usage?.outputTokens ?? null,
          entry.errorCode ?? null,
          entry.fallbackFrom ?? null,
          entry.message ?? null,
          entry.timestamp
        );
    } catch {
      // Never break core execution on telemetry write failures.
    }
  }
}
