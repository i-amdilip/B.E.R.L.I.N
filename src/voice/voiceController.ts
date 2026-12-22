/**
 * Renderer-side ephemeral voice capture & TTS helper.
 * - Never records unless explicitly started by click or global shortcut.
 * - Stops every MediaStreamTrack immediately on stop, cancel, or error.
 * - Never persists raw audio to disk or localStorage.
 * - Ready for a future wake-word trigger calling `start()`.
 */

export interface RecordedAudio {
  dataBase64: string;
  mimeType: string;
  durationMs: number;
  hadSpeech: boolean;
}

export interface VoiceSessionCallbacks {
  onError?: (message: string) => void;
  onAutoStop?: (audio: RecordedAudio | null) => void;
}

const SPEECH_RMS_THRESHOLD = 0.02;
const SILENCE_AFTER_SPEECH_MS = 1_600;
const MAX_RECORDING_MS = 20_000;
const MIN_RECORDING_MS = 350;

function chooseMimeType(): string {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4'
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('Failed to encode audio buffer.'));
        return;
      }
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read audio buffer.'));
    reader.readAsDataURL(blob);
  });
}

export function stopSpeaking(): void {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

export function speakText(text: string): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  const trimmed = text.trim();
  if (!trimmed) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(trimmed);
  utterance.rate = 1.02;
  utterance.pitch = 1.0;
  window.speechSynthesis.speak(utterance);
}

export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private audioCtx: AudioContext | null = null;
  private rafId: number | null = null;
  private maxTimer: number | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private hasSpeech = false;
  private lastSpeechAt = 0;
  private active = false;
  private finalized = false;

  public isActive(): boolean {
    return this.active;
  }

  public async start(callbacks: VoiceSessionCallbacks = {}): Promise<void> {
    if (this.active) return;
    stopSpeaking();

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture is not available in this environment.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    });

    this.stream = stream;
    this.chunks = [];
    this.startedAt = Date.now();
    this.hasSpeech = false;
    this.lastSpeechAt = Date.now();
    this.finalized = false;
    this.active = true;

    const preferredMime = chooseMimeType();
    const recorder = preferredMime
      ? new MediaRecorder(stream, { mimeType: preferredMime })
      : new MediaRecorder(stream);
    this.recorder = recorder;

    recorder.ondataavailable = (evt) => {
      if (evt.data && evt.data.size > 0) this.chunks.push(evt.data);
    };

    recorder.onerror = () => {
      this.cleanup();
      callbacks.onError?.('Microphone recording error.');
    };

    recorder.start(200);

    // Lightweight RMS silence detector for automatic end-of-utterance stop.
    try {
      const audioCtx = new AudioContext();
      this.audioCtx = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);

      const tick = () => {
        if (!this.active || this.finalized) return;
        analyser.getByteTimeDomainData(samples);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
          const normalized = (samples[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = Math.sqrt(sumSq / samples.length);
        const now = Date.now();
        if (rms >= SPEECH_RMS_THRESHOLD) {
          this.hasSpeech = true;
          this.lastSpeechAt = now;
        } else if (this.hasSpeech && now - this.lastSpeechAt >= SILENCE_AFTER_SPEECH_MS) {
          void this.stop().then((audio) => callbacks.onAutoStop?.(audio));
          return;
        }
        this.rafId = window.requestAnimationFrame(tick);
      };
      this.rafId = window.requestAnimationFrame(tick);
    } catch {
      // Fallback safely to manual click-to-stop + max duration cap if Web Audio fails.
    }

    this.maxTimer = window.setTimeout(() => {
      if (this.active && !this.finalized) {
        void this.stop().then((audio) => callbacks.onAutoStop?.(audio));
      }
    }, MAX_RECORDING_MS);
  }

  public async stop(): Promise<RecordedAudio | null> {
    if (!this.active || this.finalized || !this.recorder) {
      this.cleanup();
      return null;
    }
    this.finalized = true;
    const recorder = this.recorder;
    const mimeType = recorder.mimeType || 'audio/webm';
    const durationMs = Date.now() - this.startedAt;
    const hadSpeech = this.hasSpeech;

    const stopped = new Promise<void>((resolve) => {
      if (recorder.state === 'inactive') {
        resolve();
        return;
      }
      recorder.onstop = () => resolve();
      try {
        recorder.stop();
      } catch {
        resolve();
      }
    });

    await stopped;
    const chunks = this.chunks;
    this.cleanup();

    if (durationMs < MIN_RECORDING_MS || chunks.length === 0) {
      return null;
    }

    const blob = new Blob(chunks, { type: mimeType });
    if (blob.size < 400) return null;

    const dataBase64 = await blobToBase64(blob);
    return {
      dataBase64,
      mimeType,
      durationMs,
      hadSpeech
    };
  }

  public cancel(): void {
    this.finalized = true;
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // Ignore stop errors during cancel.
      }
    }
    this.cleanup();
  }

  private cleanup(): void {
    this.active = false;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.maxTimer !== null) {
      window.clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.recorder = null;
    this.chunks = [];
  }
}
