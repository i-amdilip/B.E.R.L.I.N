import { useEffect, useState, useRef } from 'react';
import type { BerlinStatus } from './global';

type Mode = 'idle' | 'listening' | 'thinking';

export default function App() {
  const [mode, setMode] = useState<Mode>('idle');
  const [expanded, setExpanded] = useState(false);
  const [permission, setPermission] = useState('unknown');
  const [engineStatus, setEngineStatus] = useState<BerlinStatus | null>(null);

  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);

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

    toggle();
  };

  useEffect(() => {
    void window.berlin.getMicrophonePermission().then(setPermission).catch(() => setPermission('unknown'));
    void window.berlin.getStatus().then((status) => {
      setEngineStatus(status);
      if (status.mode === 'thinking') setMode('thinking');
    }).catch(() => {});

    const unsubToggle = window.berlin.onToggleListening(() => {
      setMode(current => current === 'listening' ? 'idle' : 'listening');
      setExpanded(true);
    });

    const unsubStatus = window.berlin.onStatusChanged((status) => {
      setEngineStatus(status);
      setMode((current) => {
        if (status.mode === 'thinking') return 'thinking';
        if (current === 'thinking') return 'idle';
        return current;
      });
    });

    return () => {
      unsubToggle();
      unsubStatus();
    };
  }, []);

  useEffect(() => { window.berlin.setExpanded(expanded); }, [expanded]);

  const toggle = () => {
    setMode(current => current === 'listening' ? 'idle' : 'listening');
    setExpanded(true);
  };

  const providerLabel = engineStatus?.activeProvider === 'openai'
    ? 'OpenAI'
    : engineStatus?.activeProvider === 'claude'
      ? 'Claude'
      : engineStatus?.activeProvider === 'gemini'
        ? 'Gemini'
        : null;

  const statusText = engineStatus?.error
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
        data-error={engineStatus?.error ? 'true' : undefined}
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
          <div className="brand-row"><span className="brand-mark">B</span><span>B.E.R.L.I.N.</span><button className="close" onClick={() => setExpanded(false)} aria-label="Collapse">×</button></div>
          <p className="status">{statusText}</p>
          <p className="hint">Click the orb or press ⌘ ⇧ Space</p>
          <p className="permission">Microphone permission: {permission}</p>
        </section>
      )}
    </main>
  );
}
