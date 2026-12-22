himport type { ProviderId, TaskCategory } from '../shared/types.js';

export interface ProviderModelConfig {
  defaultModel: string;
  fastModel: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  defaultMaxOutputTokens: number;
}

export interface BerlinLLMConfig {
  providers: Record<ProviderId, ProviderModelConfig>;
  fallbackChains: Record<ProviderId, ProviderId[]>;
  categoryPrimaryProvider: Record<TaskCategory, ProviderId>;
  enableLlmClassifier: boolean;
  classifierMinConfidenceThreshold: number;
  /** Default order for selecting the cheapest configured classifier provider. */
  classifierPreference: ProviderId[];
}

function envOrDefault(key: string, fallback: string): string {
  const value = process.env[key]?.trim();
  return value && value.length > 0 ? value : fallback;
}

function intEnvOrDefault(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadProviderConfig(): BerlinLLMConfig {
  return {
    providers: {
      openai: {
        defaultModel: envOrDefault('OPENAI_MODEL', 'gpt-6.3-astra'),
        fastModel: envOrDefault('OPENAI_FAST_MODEL', 'gpt-6.2-sol'),
        timeoutMs: intEnvOrDefault('OPENAI_TIMEOUT_MS', 45_000),
        maxRetries: intEnvOrDefault('OPENAI_MAX_RETRIES', 2),
        retryBaseDelayMs: 600,
        defaultMaxOutputTokens: 2_048
      },
      claude: {
        defaultModel: envOrDefault('ANTHROPIC_MODEL', 'claude-sonnet-5-6'),
        fastModel: envOrDefault('ANTHROPIC_FAST_MODEL', 'claude-haiku-5-5'),
        timeoutMs: intEnvOrDefault('ANTHROPIC_TIMEOUT_MS', 60_000),
        maxRetries: intEnvOrDefault('ANTHROPIC_MAX_RETRIES', 2),
        retryBaseDelayMs: 700,
        defaultMaxOutputTokens: 4_096
      },
      gemini: {
        defaultModel: envOrDefault('GEMINI_MODEL', 'gemini-4-hydrogen'),
        fastModel: envOrDefault('GEMINI_FAST_MODEL', 'gemini-4-hydrogen'),
        timeoutMs: intEnvOrDefault('GEMINI_TIMEOUT_MS', 45_000),
        maxRetries: intEnvOrDefault('GEMINI_MAX_RETRIES', 2),
        retryBaseDelayMs: 600,
        defaultMaxOutputTokens: 2_048
      }
    },
    fallbackChains: {
      openai: ['claude', 'gemini'],
      claude: ['openai', 'gemini'],
      gemini: ['openai', 'claude']
    },
    categoryPrimaryProvider: {
      general: 'openai',
      explanation: 'openai',
      coding: 'claude',
      debugging: 'claude',
      architecture: 'claude',
      code_analysis: 'claude',
      reasoning: 'claude',
      current_news: 'gemini',
      research: 'gemini',
      multimodal: 'gemini'
    },
    enableLlmClassifier: process.env.BERLIN_ENABLE_LLM_CLASSIFIER !== '0',
    classifierMinConfidenceThreshold: 0.62,
    classifierPreference: ['openai', 'gemini', 'claude']
  };
}

export const BERLIN_SYSTEM_PERSONA = [
  'You are B.E.R.L.I.N., a personal AI desktop assistant running locally on the user’s macOS machine.',
  'You have one consistent identity and one persistent memory regardless of which underlying AI engine generates this reply.',
  'Never claim to be a different assistant or mention internal switching unless the user explicitly asks which engine is active.',
  'Be concise, direct, sharp, and genuinely helpful—tailored for a single power user.',
  'Respect continuity: naturally use relevant memories and prior conversation turns even if earlier answers were produced by a different model.',
  'For current events or fresh facts, ground claims in live search citations and state clearly when live data was unavailable.',
  'Never propose or execute unrestricted destructive shell commands without explicit user confirmation.'
].join(' ');
