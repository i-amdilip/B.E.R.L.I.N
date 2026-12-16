import { app, BrowserWindow, globalShortcut, ipcMain, systemPreferences } from 'electron';
import path from 'node:path';

let orbWindow: BrowserWindow | null = null;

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

app.whenReady().then(() => {
  createOrb();

  // Global voice-session shortcut. The orb itself also toggles on click.
  globalShortcut.register('CommandOrControl+Shift+Space', () => {
    orbWindow?.webContents.send('berlin:toggle-listening');
    if (orbWindow && !orbWindow.isVisible()) orbWindow.show();
  });

  ipcMain.on('berlin:set-expanded', (_event, expanded: boolean) => {
    if (!orbWindow) return;
    orbWindow.setSize(expanded ? 360 : 104, expanded ? 260 : 104);
  });

  ipcMain.on('berlin:drag-start', (event, point) => {
  if (!orbWindow || event.sender !== orbWindow.webContents) return;

  const [windowX, windowY] = orbWindow.getPosition();

  dragStart = {
    mouseX: point.screenX,
    mouseY: point.screenY,
    windowX,
    windowY
  };
});

ipcMain.on('berlin:drag-move', (event, point) => {
  if (!orbWindow || event.sender !== orbWindow.webContents || !dragStart) return;

  const x = dragStart.windowX + point.screenX - dragStart.mouseX;
  const y = dragStart.windowY + point.screenY - dragStart.mouseY;

  orbWindow.setPosition(Math.round(x), Math.round(y));
});

ipcMain.on('berlin:drag-end', () => {
  dragStart = null;
});

  ipcMain.handle('berlin:get-mic-permission', () => {
    if (process.platform !== 'darwin') return 'unsupported-platform';
    return systemPreferences.getMediaAccessStatus('microphone');
  });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => {
  // Keep the tray-like assistant alive on macOS; quit explicitly with Cmd+Q.
  if (process.platform !== 'darwin') app.quit();
});
