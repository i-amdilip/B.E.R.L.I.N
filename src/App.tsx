import { useEffect, useState, useRef, useCallback } from 'react';
import type { BerlinStatus } from './global';
import { VoiceRecorder, speakText, stopSpeaking, type RecordedAudio } from './voice/voiceController';

type Mode = 'idle' | 'listening' | 'thinking';

export default function App() {
  const [mode, setMode] = useState<Mode>('idle');
  const [expanded, setExpanded] = useState(false);
  const [permission, setPermission] = useState('unknown');
  const [engineStatus, setEngineStatus] = useState<BerlinStatus | null>(null);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);

  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const recorderRef = useRef<VoiceRecorder>(new VoiceRecorder());
  const submittingRef = useRef(false);
  const modeRef = useRef<Mode>('idle');

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  const submitRecordedAudio = useCallback(async (audio: RecordedAudio | null) => {
    if (submittingRef.current) return;
    if (!audio || !audio.hadSpeech) {
      setVoiceNote(audio ? 'No speech detected.' : null);
      setMode('idle');
      return;
    }

    submittingRef.current = true;
    setVoiceNote(null);
    setMode('thinking');

    try {
      const result = await window.berlin.processVoice({
        dataBase64: audio.dataBase64,
        mimeType: audio.mimeType
      });

      if (result.empty) {
        setVoiceNote('No speech detected.');
      } else if (result.spokenText) {
        speakText(result.spokenText);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Voice request failed.';
      setVoiceNote(msg.length > 90 ? `${msg.slice(0, 87)}...` : msg);
    } finally {
      submittingRef.current = false;
      setMode('idle');
    }
  }, []);

  const toggle = useCallback(async () => {
    if (submittingRef.current) return;

    if (recorderRef.current.isActive()) {
      const audio = await recorderRef.current.stop();
      await submitRecordedAudio(audio);
      return;
    }

    if (modeRef.current === 'thinking') return;

    stopSpeaking();
    setVoiceNote(null);
    setExpanded(true);

    try {
      const micStatus = await window.berlin.requestMicrophonePermission();
      setPermission(micStatus);
      if (micStatus === 'denied' || micStatus === 'restricted') {
        setVoiceNote('Microphone access denied.');
        setMode('idle');
        return;
      }

      await recorderRef.current.start({
        onError: (msg) => {
          setVoiceNote(msg);
          setMode('idle');
        },
        onAutoStop: (audio) => {
          void submitRecordedAudio(audio);
        }
      });
      setMode('listening');
    } catch (err) {
      recorderRef.current.cancel();
      const msg = err instanceof Error ? err.message : 'Unable to start microphone.';
      setVoiceNote(msg.length > 90 ? `${msg.slice(0, 87)}...` : msg);
      setMode('idle');
    }
  }, [submitRecordedAudio]);

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    dragStart.current = { x: e.screenX, y: e.screenY };
    dragged.current = false;

    window.berlin.startWindowDrag(e.screenX, e.screenY);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragStart.current) return;

    const dx = e.screenX - dragStart.current.x;
    const dy = e.screenY - dragStart.current.y;

    if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
      dragged.current = true;
      window.berlin.moveWindowDrag(e.screenX, e.screenY);
    }
  };

  const handlePointerUp = () => {
    dragStart.current = null;
    window.berlin.endWindowDrag();
  };

  const handleOrbClick = () => {
    if (dragged.current) {
      dragged.current = false;
      return;
    }

    void toggle();
  };

  useEffect(() => {
    void window.berlin.getMicrophonePermission().then(setPermission).catch(() => setPermission('unknown'));
    void window.berlin.getStatus().then((status) => {
      setEngineStatus(status);
      if (status.mode === 'thinking') setMode('thinking');
    }).catch(() => {});

    const unsubToggle = window.berlin.onToggleListening(() => {
      void toggle();
    });

    const unsubStatus = window.berlin.onStatusChanged((status) => {
      setEngineStatus(status);
      setMode((current) => {
        if (current === 'listening') return current;
        if (status.mode === 'thinking') return 'thinking';
        if (current === 'thinking' && !submittingRef.current) return 'idle';
        return current;
      });
    });

    return () => {
      unsubToggle();
      unsubStatus();
      recorderRef.current.cancel();
      stopSpeaking();
    };
  }, [toggle]);

  useEffect(() => { window.berlin.setExpanded(expanded); }, [expanded]);

  const providerLabel = engineStatus?.activeProvider === 'openai'
    ? 'OpenAI'
    : engineStatus?.activeProvider === 'claude'
      ? 'Claude'
      : engineStatus?.activeProvider === 'gemini'
        ? 'Gemini'
        : null;

  const statusText = voiceNote
    ? voiceNote
    : engineStatus?.error
      ? 'Engine error.'
      : mode === 'listening'
        ? 'Listening for your command…'
        : mode === 'thinking'
          ? engineStatus?.switching && providerLabel
            ? `Switching to ${providerLabel}…`
            : providerLabel
              ? `Processing via ${providerLabel}…`
              : 'Processing…'
          : providerLabel
            ? `Standing by · ${providerLabel}`
            : 'Standing by.';

  return (
    <main className={`assistant ${expanded ? 'expanded' : ''}`}>
      <button
        className={`orb ${mode}`}
        data-provider={engineStatus?.activeProvider ?? undefined}
        data-switching={engineStatus?.switching ? 'true' : undefined}
        data-error={(engineStatus?.error || voiceNote) ? 'true' : undefined}
        onClick={handleOrbClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        aria-label="Toggle B.E.R.L.I.N. listening">

        <span className="core" />
        <span className="ring ring-one" />
        <span className="ring ring-two" />
        <span className="orbit-dot" />
      </button>
      {expanded && (
        <section className="status-panel">
          <div className="brand-row"><span className="brand-mark">B</span><span>B.E.R.L.I.N.</span><button className="close" onClick={() => { recorderRef.current.cancel(); stopSpeaking(); setMode('idle'); setExpanded(false); }} aria-label="Collapse">×</button></div>
          <p className="status">{statusText}</p>
          <p className="hint">Click the orb or press ⌘ ⇧ Space</p>
          <p className="permission">Microphone permission: {permission}</p>
        </section>
      )}
    </main>
  );
}
