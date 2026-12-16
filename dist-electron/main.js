"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const node_path_1 = __importDefault(require("node:path"));
let orbWindow = null;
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
electron_1.app.whenReady().then(() => {
    createOrb();
    // Global voice-session shortcut. The orb itself also toggles on click.
    electron_1.globalShortcut.register('CommandOrControl+Shift+Space', () => {
        orbWindow?.webContents.send('berlin:toggle-listening');
        if (orbWindow && !orbWindow.isVisible())
            orbWindow.show();
    });
    electron_1.ipcMain.on('berlin:set-expanded', (_event, expanded) => {
        if (!orbWindow)
            return;
        orbWindow.setSize(expanded ? 360 : 104, expanded ? 260 : 104);
    });
    electron_1.ipcMain.on('berlin:drag-start', (event, point) => {
        if (!orbWindow || event.sender !== orbWindow.webContents)
            return;
        const [windowX, windowY] = orbWindow.getPosition();
        dragStart = {
            mouseX: point.screenX,
            mouseY: point.screenY,
            windowX,
            windowY
        };
    });
    electron_1.ipcMain.on('berlin:drag-move', (event, point) => {
        if (!orbWindow || event.sender !== orbWindow.webContents || !dragStart)
            return;
        const x = dragStart.windowX + point.screenX - dragStart.mouseX;
        const y = dragStart.windowY + point.screenY - dragStart.mouseY;
        orbWindow.setPosition(Math.round(x), Math.round(y));
    });
    electron_1.ipcMain.on('berlin:drag-end', () => {
        dragStart = null;
    });
    electron_1.ipcMain.handle('berlin:get-mic-permission', () => {
        if (process.platform !== 'darwin')
            return 'unsupported-platform';
        return electron_1.systemPreferences.getMediaAccessStatus('microphone');
    });
});
electron_1.app.on('will-quit', () => electron_1.globalShortcut.unregisterAll());
electron_1.app.on('window-all-closed', () => {
    // Keep the tray-like assistant alive on macOS; quit explicitly with Cmd+Q.
    if (process.platform !== 'darwin')
        electron_1.app.quit();
});
