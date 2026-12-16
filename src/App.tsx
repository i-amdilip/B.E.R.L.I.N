import { useEffect, useState, useRef } from 'react';

type Mode = 'idle' | 'listening' | 'thinking';

export default function App() {
  const [mode, setMode] = useState<Mode>('idle');
  const [expanded, setExpanded] = useState(false);
  const [permission, setPermission] = useState('unknown');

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
    return window.berlin.onToggleListening(() => {
      setMode(current => current === 'listening' ? 'idle' : 'listening');
      setExpanded(true);
    });
  }, []);

  useEffect(() => { window.berlin.setExpanded(expanded); }, [expanded]);

  const toggle = () => {
    setMode(current => current === 'listening' ? 'idle' : 'listening');
    setExpanded(true);
  };

  return (
    <main className={`assistant ${expanded ? 'expanded' : ''}`}>
      <button   className={`orb ${mode}`}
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
          <p className="status">{mode === 'listening' ? 'Listening for your command…' : mode === 'thinking' ? 'Processing…' : 'Standing by.'}</p>
          <p className="hint">Click the orb or press ⌘ ⇧ Space</p>
          <p className="permission">Microphone permission: {permission}</p>
        </section>
      )}
    </main>
  );
}
