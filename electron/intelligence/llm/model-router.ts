import type {
  Attachment,
  NormalizedMessage,
  NormalizedResponse,
  ProviderErrorCode,
  ProviderId,
  ProviderRequest,
  RoutingDecision,
  TaskCategory,
  TaskClassification,
  TaskComplexity
} from '../shared/types.js';
import type { LLMProviderAdapter } from './providers/provider.interface.js';
import type { BerlinLLMConfig } from './provider-config.js';
import { TaskClassifier, type LlmClassifierFn } from './task-classifier.js';
import { ProviderAdapterError, normalizeProviderError } from './response-normalizer.js';
import { logEvent } from '../shared/logger.js';

export interface RouteAttempt {
  provider: ProviderId;
  model: string;
  ok: boolean;
  latencyMs: number;
  errorCode?: ProviderErrorCode;
}

export interface RouteExecutionResult {
  response: NormalizedResponse;
  decision: RoutingDecision;
  fallbackUsed: boolean;
  attempts: RouteAttempt[];
}

export interface RouterStatusEvent {
  phase: 'classified' | 'calling' | 'switching' | 'succeeded' | 'failed';
  provider: ProviderId | null;
  model: string | null;
  category: TaskCategory | null;
  error?: string | null;
}

const VALID_CATEGORIES = new Set<TaskCategory>([
  'general',
  'explanation',
  'coding',
  'debugging',
  'architecture',
  'code_analysis',
  'reasoning',
  'current_news',
  'research',
  'multimodal'
]);

const VALID_COMPLEXITIES = new Set<TaskComplexity>(['low', 'medium', 'high']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function linkAbortSignals(timeoutMs: number, external?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) {
      controller.abort(external.reason);
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    }
  };
}

export class ModelRouter {
  private readonly adapters: Map<ProviderId, LLMProviderAdapter> = new Map();
  private readonly config: BerlinLLMConfig;
  private readonly classifier: TaskClassifier;
  private stickyOverride: ProviderId | null = null;

  constructor(config: BerlinLLMConfig, adapters: LLMProviderAdapter[] = []) {
    this.config = config;
    this.classifier = new TaskClassifier({
      enableLlmClassifier: config.enableLlmClassifier,
      minConfidenceThreshold: config.classifierMinConfidenceThreshold
    });
    for (const adapter of adapters) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  public registerAdapter(adapter: LLMProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  public getConfiguredProviders(): ProviderId[] {
    const out: ProviderId[] = [];
    for (const [id, adapter] of this.adapters.entries()) {
      if (adapter.isConfigured()) out.push(id);
    }
    return out;
  }

  public getStickyOverride(): ProviderId | null {
    return this.stickyOverride;
  }

  public setStickyOverride(provider: ProviderId | null): void {
    this.stickyOverride = provider;
  }

  private pickModelForTask(adapter: LLMProviderAdapter, classification: TaskClassification): string {
    // Use fast model for trivial general/explanation questions to save latency & cost.
    if (
      classification.complexity === 'low' &&
      (classification.category === 'general' || classification.category === 'explanation') &&
      adapter.id === 'openai'
    ) {
      return adapter.fastModel;
    }
    return adapter.defaultModel;
  }

  private buildClassifierFn(): LlmClassifierFn | undefined {
    const candidateId = this.config.classifierPreference.find((id) => {
      const adapter = this.adapters.get(id);
      return Boolean(adapter?.isConfigured());
    });
    if (!candidateId) return undefined;

    const adapter = this.adapters.get(candidateId)!;
    return async (prompt: string) => {
      const { signal, cleanup } = linkAbortSignals(8_000);
      try {
        const res = await adapter.generate({
          systemPrompt:
            'Classify the user request for routing. Reply with ONLY valid JSON: ' +
            '{"category":"general|explanation|coding|debugging|architecture|code_analysis|reasoning|current_news|research","complexity":"low|medium|high","needsFreshData":true|false,"reason":"short"}. ' +
            'Use current_news/research when live/fresh info is needed. Use coding/debugging/architecture/code_analysis/reasoning for complex technical tasks. Use general/explanation for everyday questions.',
          messages: [{ role: 'user', content: prompt.slice(0, 1_200) }],
          model: adapter.fastModel,
          maxOutputTokens: 120,
          useWebSearch: false,
          signal
        });

        const jsonMatch = res.text.match(/\{[\s\S]*\}/);
        if (!jsonMatch) return null;
        const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
        const category = String(parsed.category) as TaskCategory;
        const complexity = String(parsed.complexity) as TaskComplexity;
        if (!VALID_CATEGORIES.has(category) || !VALID_COMPLEXITIES.has(complexity)) {
          return null;
        }
        return {
          category,
          complexity,
          needsFreshData: Boolean(parsed.needsFreshData),
          reason: typeof parsed.reason === 'string' ? parsed.reason : undefined
        };
      } catch {
        return null;
      } finally {
        cleanup();
      }
    };
  }

  public async planRoute(params: {
    prompt: string;
    attachments?: Attachment[];
    recentHistory?: NormalizedMessage[];
    explicitOverride?: { provider: ProviderId; scope: 'once' | 'sticky' };
  }): Promise<RoutingDecision> {
    let classification: TaskClassification;

    if (params.explicitOverride) {
      const base = await this.classifier.classify({
        prompt: params.prompt,
        attachments: params.attachments,
        recentHistory: params.recentHistory,
        stickyOverride: params.explicitOverride.provider
      });
      classification = {
        ...base,
        source: 'override',
        confidence: 1,
        override: params.explicitOverride,
        reason: `Explicit ${params.explicitOverride.scope} override to ${params.explicitOverride.provider}.`
      };
      if (params.explicitOverride.scope === 'sticky') {
        this.stickyOverride = params.explicitOverride.provider;
      }
    } else {
      classification = await this.classifier.classify({
        prompt: params.prompt,
        attachments: params.attachments,
        recentHistory: params.recentHistory,
        stickyOverride: this.stickyOverride,
        llmClassify: this.buildClassifierFn()
      });

      if (classification.clearStickyOverride) {
        this.stickyOverride = null;
      } else if (classification.override?.scope === 'sticky') {
        this.stickyOverride = classification.override.provider;
      }
    }

    const desiredPrimary: ProviderId =
      classification.override?.provider ??
      this.config.categoryPrimaryProvider[classification.category] ??
      'openai';

    const preferredOrder: ProviderId[] = [
      desiredPrimary,
      ...this.config.fallbackChains[desiredPrimary]
    ];

    const configuredOrder = preferredOrder.filter((id) => this.adapters.get(id)?.isConfigured());
    if (configuredOrder.length === 0) {
      throw new ProviderAdapterError({
        provider: desiredPrimary,
        code: 'not_configured',
        message: 'No LLM provider API keys are configured. Add keys via `npm run berlin:keys` or .env.',
        retryable: false
      });
    }

    const primaryProvider = configuredOrder[0];
    const primaryAdapter = this.adapters.get(primaryProvider)!;
    const useWebSearch =
      classification.needsFreshData ||
      classification.category === 'current_news' ||
      classification.category === 'research';

    return {
      primaryProvider,
      primaryModel: this.pickModelForTask(primaryAdapter, classification),
      fallbackChain: configuredOrder.slice(1),
      classification,
      useWebSearch,
      overridden: Boolean(classification.override)
    };
  }

  public async execute(params: {
    decision: RoutingDecision;
    request: Omit<ProviderRequest, 'model' | 'useWebSearch'>;
    onStatus?: (event: RouterStatusEvent) => void;
  }): Promise<RouteExecutionResult> {
    const chain: ProviderId[] = [
      params.decision.primaryProvider,
      ...params.decision.fallbackChain
    ];

    const attempts: RouteAttempt[] = [];
    let lastError: ProviderAdapterError | null = null;

    params.onStatus?.({
      phase: 'classified',
      provider: params.decision.primaryProvider,
      model: params.decision.primaryModel,
      category: params.decision.classification.category
    });

    for (let providerIdx = 0; providerIdx < chain.length; providerIdx++) {
      const providerId = chain[providerIdx];
      const adapter = this.adapters.get(providerId);
      if (!adapter || !adapter.isConfigured()) continue;

      const providerCfg = this.config.providers[providerId];
      const model =
        providerIdx === 0
          ? params.decision.primaryModel
          : this.pickModelForTask(adapter, params.decision.classification);

      if (providerIdx > 0) {
        const previousProvider = chain[providerIdx - 1];
        logEvent({
          level: 'warn',
          event: 'provider_fallback',
          provider: providerId,
          fallbackFrom: previousProvider,
          model,
          category: params.decision.classification.category,
          message: `Switching from ${previousProvider} to fallback provider ${providerId}.`
        });
        params.onStatus?.({
          phase: 'switching',
          provider: providerId,
          model,
          category: params.decision.classification.category
        });
      } else {
        params.onStatus?.({
          phase: 'calling',
          provider: providerId,
          model,
          category: params.decision.classification.category
        });
      }

      const maxAttempts = 1 + providerCfg.maxRetries;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const started = Date.now();
        const { signal, cleanup } = linkAbortSignals(providerCfg.timeoutMs, params.request.signal);

        try {
          const response = await adapter.generate({
            ...params.request,
            model,
            useWebSearch: params.decision.useWebSearch && adapter.supportsWebSearch,
            maxOutputTokens: params.request.maxOutputTokens ?? providerCfg.defaultMaxOutputTokens,
            signal
          });

          attempts.push({
            provider: providerId,
            model: response.model,
            ok: true,
            latencyMs: response.latencyMs
          });

          logEvent({
            level: 'info',
            event: 'provider_success',
            provider: providerId,
            model: response.model,
            category: params.decision.classification.category,
            latencyMs: response.latencyMs,
            usage: response.usage,
            message: providerIdx > 0 ? 'Completed via fallback provider.' : undefined
          });

          params.onStatus?.({
            phase: 'succeeded',
            provider: providerId,
            model: response.model,
            category: params.decision.classification.category,
            error: null
          });

          return {
            response,
            decision: params.decision,
            fallbackUsed: providerIdx > 0,
            attempts
          };
        } catch (err) {
          const normalized = normalizeProviderError(providerId, err);
          const latencyMs = Date.now() - started;
          lastError = normalized;

          attempts.push({
            provider: providerId,
            model,
            ok: false,
            latencyMs,
            errorCode: normalized.normalized.code
          });

          logEvent({
            level: attempt < maxAttempts && normalized.normalized.retryable ? 'warn' : 'error',
            event: 'provider_error',
            provider: providerId,
            model,
            category: params.decision.classification.category,
            latencyMs,
            errorCode: normalized.normalized.code,
            message: `Attempt ${attempt}/${maxAttempts}: ${normalized.normalized.message}`
          });

          const canRetry =
            normalized.normalized.retryable &&
            attempt < maxAttempts &&
            !params.request.signal?.aborted;

          if (!canRetry) break;

          const backoff =
            providerCfg.retryBaseDelayMs * Math.pow(2, attempt - 1) +
            Math.floor(Math.random() * 200);
          await sleep(backoff);
        } finally {
          cleanup();
        }
      }
    }

    const finalError =
      lastError ??
      new ProviderAdapterError({
        provider: params.decision.primaryProvider,
        code: 'unknown',
        message: 'All configured LLM providers failed.',
        retryable: false
      });

    params.onStatus?.({
      phase: 'failed',
      provider: finalError.normalized.provider,
      model: null,
      category: params.decision.classification.category,
      error: finalError.normalized.message
    });

    throw finalError;
  }
}
