"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld('berlin', {
    onToggleListening: (callback) => {
        const listener = () => callback();
        electron_1.ipcRenderer.on('berlin:toggle-listening', listener);
        return () => electron_1.ipcRenderer.removeListener('berlin:toggle-listening', listener);
    },
    onStatusChanged: (callback) => {
        const listener = (_event, status) => {
            callback(status);
        };
        electron_1.ipcRenderer.on('berlin:status-changed', listener);
        return () => electron_1.ipcRenderer.removeListener('berlin:status-changed', listener);
    },
    getMicrophonePermission: () => electron_1.ipcRenderer.invoke('berlin:get-mic-permission'),
    requestMicrophonePermission: () => electron_1.ipcRenderer.invoke('berlin:request-mic-permission'),
    getStatus: () => electron_1.ipcRenderer.invoke('berlin:get-status'),
    sendMessage: (payload) => electron_1.ipcRenderer.invoke('berlin:send-message', payload),
    processVoice: (payload) => electron_1.ipcRenderer.invoke('berlin:process-voice', payload),
    setOverride: (provider) => electron_1.ipcRenderer.invoke('berlin:set-override', provider),
    getConversations: (limit) => electron_1.ipcRenderer.invoke('berlin:get-conversations', limit),
    getMemories: (options) => electron_1.ipcRenderer.invoke('berlin:get-memories', options),
    setExpanded: (expanded) => electron_1.ipcRenderer.send('berlin:set-expanded', expanded),
    startWindowDrag: (screenX, screenY) => electron_1.ipcRenderer.send('berlin:drag-start', { screenX, screenY }),
    moveWindowDrag: (screenX, screenY) => electron_1.ipcRenderer.send('berlin:drag-move', { screenX, screenY }),
    endWindowDrag: () => electron_1.ipcRenderer.send('berlin:drag-end')
});
