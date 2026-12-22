import type { GeminiAdapter } from '../llm/providers/gemini.adapter.js';
import { normalizeProviderError } from '../llm/response-normalizer.js';
import { logEvent } from '../shared/logger.js';

export interface SttAudioInput {
  /** Ephemeral base64-encoded audio bytes (never persisted to disk). */
  dataBase64: string;
  mimeType: string;
  signal?: AbortSignal;
}

export interface TranscriptionResult {
  text: string;
  provider: 'gemini' | 'local';
  latencyMs: number;
  empty: boolean;
}

/**
 * Provider-independent Speech-to-Text contract.
 * Currently backed by Gemini audio transcription; future local Whisper / macOS Speech
 * engines can implement this interface without changing IPC or orb code.
 */
export interface SttProvider {
  readonly id: 'gemini' | 'local';
  isAvailable(): boolean;
  transcribe(input: SttAudioInput): Promise<TranscriptionResult>;
}

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/wav',
  'audio/mpeg',
  'audio/aac',
  'audio/flac',
  'audio/x-m4a'
]);

const MAX_AUDIO_BASE64_LENGTH = 8 * 1024 * 1024; // ~6 MB binary audio max (plenty for short commands)
const MIN_AUDIO_BASE64_LENGTH = 512;

export function normalizeAudioMimeType(raw: string): string {
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!ALLOWED_AUDIO_MIMES.has(base)) {
    throw new Error(`Unsupported audio format: "${base || 'unknown'}".`);
  }
  return base;
}

export function validateAudioPayload(raw: unknown): SttAudioInput {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid voice payload: expected an object.');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.dataBase64 !== 'string' || obj.dataBase64.length === 0) {
    throw new Error('Invalid voice payload: audio data is required.');
  }
  if (obj.dataBase64.length > MAX_AUDIO_BASE64_LENGTH) {
    throw new Error('Invalid voice payload: audio recording exceeds maximum size.');
  }
  if (obj.dataBase64.length < MIN_AUDIO_BASE64_LENGTH) {
    throw new Error('Recording was too short to contain speech.');
  }
  if (typeof obj.mimeType !== 'string') {
    throw new Error('Invalid voice payload: mimeType is required.');
  }
  const mimeType = normalizeAudioMimeType(obj.mimeType);
  return {
    dataBase64: obj.dataBase64,
    mimeType
  };
}

function cleanTranscript(raw: string): string {
  const trimmed = raw
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const lowered = trimmed.toLowerCase();
  if (
    !trimmed ||
    lowered === '[silence]' ||
    lowered === '(silence)' ||
    lowered === 'silence' ||
    lowered === '[no speech]' ||
    lowered === '(no speech)' ||
    lowered === 'no speech detected' ||
    lowered === '[unintelligible]' ||
    lowered === 'none'
  ) {
    return '';
  }
  return trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GeminiSttProvider implements SttProvider {
  public readonly id = 'gemini' as const;
  private readonly geminiAdapter: GeminiAdapter | null;

  constructor(geminiAdapter: GeminiAdapter | null) {
    this.geminiAdapter = geminiAdapter;
  }

  public isAvailable(): boolean {
    return Boolean(this.geminiAdapter?.isConfigured());
  }

  public async transcribe(input: SttAudioInput): Promise<TranscriptionResult> {
    if (!this.geminiAdapter || !this.geminiAdapter.isConfigured()) {
      throw new Error('Gemini STT is unavailable: Gemini provider is disabled or missing API key.');
    }

    const started = Date.now();
    const mimeType = normalizeAudioMimeType(input.mimeType);
    // Prefer low-latency fastModel (gemini-3.5-flash-lite) for STT, falling back to defaultModel on transient errors.
    const modelCandidates = Array.from(
      new Set([this.geminiAdapter.fastModel, this.geminiAdapter.defaultModel])
    );

    let lastError: unknown = null;
    for (let mIdx = 0; mIdx < modelCandidates.length; mIdx++) {
      const model = modelCandidates[mIdx];
      const maxAttempts = 2;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const response = await this.geminiAdapter.generate({
            model,
            systemPrompt: [
              'You are a strict Speech-to-Text transcriber.',
              'Transcribe ONLY the exact words spoken by the user in the audio.',
              'Output plain text with no commentary, quotes, or timestamps.',
              'If there is only silence, background noise, or no intelligible speech, output exactly: [SILENCE]'
            ].join(' '),
            messages: [
              {
                role: 'user',
                content: 'Transcribe this audio recording verbatim.',
                attachments: [
                  {
                    kind: 'audio',
                    mimeType,
                    dataBase64: input.dataBase64
                  }
                ]
              }
            ],
            maxOutputTokens: 256,
            useWebSearch: false,
            signal: input.signal
          });

          const text = cleanTranscript(response.text);
          const latencyMs = Date.now() - started;

          logEvent({
            level: 'info',
            event: 'voice_stt_complete',
            provider: 'gemini',
            model: response.model || model,
            latencyMs,
            usage: response.usage,
            message: text ? `Transcribed ${text.length} chars.` : 'No speech detected in recording.'
          });

          return {
            text,
            provider: 'gemini',
            latencyMs,
            empty: text.length === 0
          };
        } catch (err) {
          const normalized = normalizeProviderError('gemini', err);
          lastError = normalized;
          logEvent({
            level: 'warn',
            event: 'voice_stt_error',
            provider: 'gemini',
            model,
            errorCode: normalized.normalized.code,
            message: `STT attempt ${attempt}/${maxAttempts} on ${model}: ${normalized.normalized.message}`
          });

          const canRetry = normalized.normalized.retryable && !input.signal?.aborted;
          if (!canRetry) throw normalized;
          if (attempt < maxAttempts) {
            await sleep(450 * attempt);
          }
        }
      }
    }

    throw lastError ?? new Error('Gemini STT failed after retries.');
  }
}
