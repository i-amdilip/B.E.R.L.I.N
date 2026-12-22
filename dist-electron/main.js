"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const node_path_1 = __importDefault(require("node:path"));
const berlin_core_js_1 = require("./intelligence/berlin-core.js");
const ipc_guards_js_1 = require("./intelligence/security/ipc-guards.js");
const stt_service_js_1 = require("./intelligence/voice/stt.service.js");
let orbWindow = null;
let berlinCore = null;
function createOrb() {
    orbWindow = new electron_1.BrowserWindow({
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
            preload: node_path_1.default.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    orbWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    if (process.env.VITE_DEV_SERVER_URL) {
        void orbWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
    }
    else {
        void orbWindow.loadFile(node_path_1.default.join(__dirname, '../dist/index.html'));
    }
    orbWindow.on('closed', () => { orbWindow = null; });
}
let dragStart = null;
const VALID_MEMORY_KINDS = new Set([
    'personal',
    'project',
    'preference',
    'decision',
    'task',
    'fact'
]);
const VALID_PROVIDERS = new Set(['openai', 'claude', 'gemini']);
electron_1.app.whenReady().then(() => {
    // Allow audio-only microphone permission requests strictly from the trusted orb window.
    electron_1.session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
        const isOrb = Boolean(orbWindow && !orbWindow.isDestroyed() && webContents === orbWindow.webContents);
        if (!isOrb) {
            callback(false);
            return;
        }
        if (permission === 'media') {
            const mediaTypes = details.mediaTypes;
            const audioOnly = !mediaTypes || (mediaTypes.includes('audio') && !mediaTypes.includes('video'));
            callback(audioOnly);
            return;
        }
        callback(false);
    });
    berlinCore = new berlin_core_js_1.BerlinCore({
        dataDir: electron_1.app.getPath('userData'),
        onStatusChange: (status) => {
            if (orbWindow && !orbWindow.isDestroyed()) {
                orbWindow.webContents.send('berlin:status-changed', status);
            }
        }
    });
    createOrb();
    // Global voice-session shortcut. The orb itself also toggles on click.
    electron_1.globalShortcut.register('CommandOrControl+Shift+Space', () => {
        orbWindow?.webContents.send('berlin:toggle-listening');
        if (orbWindow && !orbWindow.isVisible())
            orbWindow.show();
    });
    electron_1.ipcMain.on('berlin:set-expanded', (event, rawExpanded) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow) || !orbWindow)
            return;
        const expanded = (0, ipc_guards_js_1.validateBoolean)(rawExpanded, 'expanded');
        orbWindow.setSize(expanded ? 360 : 104, expanded ? 260 : 104);
    });
    electron_1.ipcMain.on('berlin:drag-start', (event, rawPoint) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow) || !orbWindow)
            return;
        const point = (0, ipc_guards_js_1.validatePoint)(rawPoint);
        const [windowX, windowY] = orbWindow.getPosition();
        dragStart = {
            mouseX: point.screenX,
            mouseY: point.screenY,
            windowX,
            windowY
        };
    });
    electron_1.ipcMain.on('berlin:drag-move', (event, rawPoint) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow) || !orbWindow || !dragStart)
            return;
        const point = (0, ipc_guards_js_1.validatePoint)(rawPoint);
        const x = dragStart.windowX + point.screenX - dragStart.mouseX;
        const y = dragStart.windowY + point.screenY - dragStart.mouseY;
        orbWindow.setPosition(Math.round(x), Math.round(y));
    });
    electron_1.ipcMain.on('berlin:drag-end', (event) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow))
            return;
        dragStart = null;
    });
    electron_1.ipcMain.handle('berlin:get-mic-permission', (event) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (process.platform !== 'darwin')
            return 'unsupported-platform';
        return electron_1.systemPreferences.getMediaAccessStatus('microphone');
    });
    electron_1.ipcMain.handle('berlin:request-mic-permission', async (event) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (process.platform !== 'darwin')
            return 'unsupported-platform';
        const current = electron_1.systemPreferences.getMediaAccessStatus('microphone');
        if (current === 'granted')
            return 'granted';
        const granted = await electron_1.systemPreferences.askForMediaAccess('microphone');
        return granted ? 'granted' : electron_1.systemPreferences.getMediaAccessStatus('microphone');
    });
    // --- B.E.R.L.I.N. 2.0 Intelligence & Voice IPC (API keys never leave main process) ---
    electron_1.ipcMain.handle('berlin:get-status', (event) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (!berlinCore)
            throw new Error('Intelligence core is not initialized.');
        return berlinCore.getStatus();
    });
    electron_1.ipcMain.handle('berlin:send-message', async (event, rawPayload) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (!berlinCore)
            throw new Error('Intelligence core is not initialized.');
        const payload = (0, ipc_guards_js_1.validateSendMessagePayload)(rawPayload);
        return berlinCore.handleMessage(payload);
    });
    electron_1.ipcMain.handle('berlin:process-voice', async (event, rawAudio) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (!berlinCore)
            throw new Error('Intelligence core is not initialized.');
        const audio = (0, stt_service_js_1.validateAudioPayload)(rawAudio);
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
        }
        catch (err) {
            const code = err?.normalized?.code;
            const status = err?.normalized?.statusCode;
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
    electron_1.ipcMain.handle('berlin:set-override', (event, rawProvider) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (!berlinCore)
            throw new Error('Intelligence core is not initialized.');
        if (rawProvider === null || rawProvider === undefined) {
            return berlinCore.setStickyOverride(null);
        }
        if (typeof rawProvider !== 'string' || !VALID_PROVIDERS.has(rawProvider)) {
            throw new Error('Invalid provider override.');
        }
        return berlinCore.setStickyOverride(rawProvider);
    });
    electron_1.ipcMain.handle('berlin:get-conversations', (event, rawLimit) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (!berlinCore)
            throw new Error('Intelligence core is not initialized.');
        const limit = typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit > 0 && rawLimit <= 100
            ? rawLimit
            : 20;
        return berlinCore.listConversations(limit);
    });
    electron_1.ipcMain.handle('berlin:get-memories', (event, rawOptions) => {
        if (!(0, ipc_guards_js_1.isTrustedSender)(event, orbWindow)) {
            throw new Error('Unauthorized IPC sender.');
        }
        if (!berlinCore)
            throw new Error('Intelligence core is not initialized.');
        let kind;
        let limit = 50;
        if (rawOptions && typeof rawOptions === 'object') {
            const opts = rawOptions;
            if (typeof opts.kind === 'string' && VALID_MEMORY_KINDS.has(opts.kind)) {
                kind = opts.kind;
            }
            if (typeof opts.limit === 'number' && Number.isInteger(opts.limit) && opts.limit > 0 && opts.limit <= 200) {
                limit = opts.limit;
            }
        }
        return berlinCore.listMemories(kind, limit);
    });
});
electron_1.app.on('will-quit', () => {
    electron_1.globalShortcut.unregisterAll();
    berlinCore?.close();
    berlinCore = null;
});
electron_1.app.on('window-all-closed', () => {
    // Keep the tray-like assistant alive on macOS; quit explicitly with Cmd+Q.
    if (process.platform !== 'darwin')
        electron_1.app.quit();
});
