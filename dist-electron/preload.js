"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld('berlin', {
    onToggleListening: (callback) => {
        const listener = () => callback();
        electron_1.ipcRenderer.on('berlin:toggle-listening', listener);
        return () => electron_1.ipcRenderer.removeListener('berlin:toggle-listening', listener);
    },
    getMicrophonePermission: () => electron_1.ipcRenderer.invoke('berlin:get-mic-permission'),
    setExpanded: (expanded) => electron_1.ipcRenderer.send('berlin:set-expanded', expanded),
    startWindowDrag: (screenX, screenY) => electron_1.ipcRenderer.send('berlin:drag-start', { screenX, screenY }),
    moveWindowDrag: (screenX, screenY) => electron_1.ipcRenderer.send('berlin:drag-move', { screenX, screenY }),
    endWindowDrag: () => electron_1.ipcRenderer.send('berlin:drag-end')
});
