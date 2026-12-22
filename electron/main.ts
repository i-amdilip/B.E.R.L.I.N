import { app, BrowserWindow, globalShortcut, ipcMain, session, systemPreferences } from 'electron';
import path from 'node:path';
import { BerlinCore } from './intelligence/berlin-core.js';
import {
  isTrustedSender,
  validateBoolean,
  validatePoint,
  validateSendMessagePayload
} from './intelligence/security/ipc-guards.js';
import { validateAudioPayload } from './intelligence/voice/stt.service.js';
import type { MemoryKind, ProviderId } from './intelligence/shared/types.js';

let orbWindow: BrowserWindow | null = null;
let berlinCore: BerlinCore | null = null;

function createOrb() {
  orbWindow = new BrowserWindow({
    width: 104,
    height: 104,
    minWidth: 104,
    minHeight: 104,
    maxWidth: 360,
    maxHeight: 260,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  orbWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (process.env.VITE_DEV_SERVER_URL) {
    void orbWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void orbWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  orbWindow.on('closed', () => { orbWindow = null; });
}

let dragStart: {
  mouseX: number;
  mouseY: number;
  windowX: number;
  windowY: number;
} | null = null;

const VALID_MEMORY_KINDS = new Set<MemoryKind>([
  'personal',
  'project',
  'preference',
  'decision',
  'task',
  'fact'
]);

const VALID_PROVIDERS = new Set<ProviderId>(['openai', 'claude', 'gemini']);

app.whenReady().then(() => {
  // Allow audio-only microphone permission requests strictly from the trusted orb window.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const isOrb = Boolean(orbWindow && !orbWindow.isDestroyed() && webContents === orbWindow.webContents);
    if (!isOrb) {
      callback(false);
      return;
    }
    if (permission === 'media') {
      const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes;
      const audioOnly = !mediaTypes || (mediaTypes.includes('audio') && !mediaTypes.includes('video'));
      callback(audioOnly);
      return;
    }
    callback(false);
  });

  berlinCore = new BerlinCore({
    dataDir: app.getPath('userData'),
    onStatusChange: (status) => {
      if (orbWindow && !orbWindow.isDestroyed()) {
        orbWindow.webContents.send('berlin:status-changed', status);
      }
    }
  });

  createOrb();

  // Global voice-session shortcut. The orb itself also toggles on click.
  globalShortcut.register('CommandOrControl+Shift+Space', () => {
    orbWindow?.webContents.send('berlin:toggle-listening');
    if (orbWindow && !orbWindow.isVisible()) orbWindow.show();
  });

  ipcMain.on('berlin:set-expanded', (event, rawExpanded: unknown) => {
    if (!isTrustedSender(event, orbWindow) || !orbWindow) return;
    const expanded = validateBoolean(rawExpanded, 'expanded');
    orbWindow.setSize(expanded ? 360 : 104, expanded ? 260 : 104);
  });

  ipcMain.on('berlin:drag-start', (event, rawPoint: unknown) => {
    if (!isTrustedSender(event, orbWindow) || !orbWindow) return;
    const point = validatePoint(rawPoint);
    const [windowX, windowY] = orbWindow.getPosition();

    dragStart = {
      mouseX: point.screenX,
      mouseY: point.screenY,
      windowX,
      windowY
    };
  });

  ipcMain.on('berlin:drag-move', (event, rawPoint: unknown) => {
    if (!isTrustedSender(event, orbWindow) || !orbWindow || !dragStart) return;
    const point = validatePoint(rawPoint);
    const x = dragStart.windowX + point.screenX - dragStart.mouseX;
    const y = dragStart.windowY + point.screenY - dragStart.mouseY;

    orbWindow.setPosition(Math.round(x), Math.round(y));
  });

  ipcMain.on('berlin:drag-end', (event) => {
    if (!isTrustedSender(event, orbWindow)) return;
    dragStart = null;
  });

  ipcMain.handle('berlin:get-mic-permission', (event) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (process.platform !== 'darwin') return 'unsupported-platform';
    return systemPreferences.getMediaAccessStatus('microphone');
  });

  ipcMain.handle('berlin:request-mic-permission', async (event) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (process.platform !== 'darwin') return 'unsupported-platform';
    const current = systemPreferences.getMediaAccessStatus('microphone');
    if (current === 'granted') return 'granted';
    const granted = await systemPreferences.askForMediaAccess('microphone');
    return granted ? 'granted' : systemPreferences.getMediaAccessStatus('microphone');
  });

  // --- B.E.R.L.I.N. 2.0 Intelligence & Voice IPC (API keys never leave main process) ---

  ipcMain.handle('berlin:get-status', (event) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (!berlinCore) throw new Error('Intelligence core is not initialized.');
    return berlinCore.getStatus();
  });

  ipcMain.handle('berlin:send-message', async (event, rawPayload: unknown) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (!berlinCore) throw new Error('Intelligence core is not initialized.');
    const payload = validateSendMessagePayload(rawPayload);
    return berlinCore.handleMessage(payload);
  });

  ipcMain.handle('berlin:process-voice', async (event, rawAudio: unknown) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (!berlinCore) throw new Error('Intelligence core is not initialized.');
    const audio = validateAudioPayload(rawAudio);
    try {
      const result = await berlinCore.handleVoiceAudio(audio);
      return {
        empty: result.empty,
        transcript: result.transcript,
        spokenText: result.spokenText,
        provider: result.reply?.provider ?? null,
        model: result.reply?.model ?? null,
        text: result.reply?.text ?? ''
      };
    } catch (err) {
      const code = (err as { normalized?: { code?: string; statusCode?: number } })?.normalized?.code;
      const status = (err as { normalized?: { statusCode?: number } })?.normalized?.statusCode;
      if (status === 503 || code === 'server') {
        throw new Error('Gemini is temporarily busy (503). Please try again.');
      }
      if (code === 'rate_limit' || code === 'insufficient_credits') {
        throw new Error('Gemini quota or rate limit reached. Please retry shortly.');
      }
      if (code === 'timeout') {
        throw new Error('Voice request timed out. Please try again.');
      }
      throw new Error('Unable to process voice right now.');
    }
  });

  ipcMain.handle('berlin:set-override', (event, rawProvider: unknown) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (!berlinCore) throw new Error('Intelligence core is not initialized.');
    if (rawProvider === null || rawProvider === undefined) {
      return berlinCore.setStickyOverride(null);
    }
    if (typeof rawProvider !== 'string' || !VALID_PROVIDERS.has(rawProvider as ProviderId)) {
      throw new Error('Invalid provider override.');
    }
    return berlinCore.setStickyOverride(rawProvider as ProviderId);
  });

  ipcMain.handle('berlin:get-conversations', (event, rawLimit: unknown) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (!berlinCore) throw new Error('Intelligence core is not initialized.');
    const limit =
      typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit > 0 && rawLimit <= 100
        ? rawLimit
        : 20;
    return berlinCore.listConversations(limit);
  });

  ipcMain.handle('berlin:get-memories', (event, rawOptions: unknown) => {
    if (!isTrustedSender(event, orbWindow)) {
      throw new Error('Unauthorized IPC sender.');
    }
    if (!berlinCore) throw new Error('Intelligence core is not initialized.');
    let kind: MemoryKind | undefined;
    let limit = 50;
    if (rawOptions && typeof rawOptions === 'object') {
      const opts = rawOptions as Record<string, unknown>;
      if (typeof opts.kind === 'string' && VALID_MEMORY_KINDS.has(opts.kind as MemoryKind)) {
        kind = opts.kind as MemoryKind;
      }
      if (typeof opts.limit === 'number' && Number.isInteger(opts.limit) && opts.limit > 0 && opts.limit <= 200) {
        limit = opts.limit;
      }
    }
    return berlinCore.listMemories(kind, limit);
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  berlinCore?.close();
  berlinCore = null;
});

app.on('window-all-closed', () => {
  // Keep the tray-like assistant alive on macOS; quit explicitly with Cmd+Q.
  if (process.platform !== 'darwin') app.quit();
});
