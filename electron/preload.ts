
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('berlin', {
  onToggleListening: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('berlin:toggle-listening', listener);
    return () => ipcRenderer.removeListener('berlin:toggle-listening', listener);
  },

  getMicrophonePermission: () =>
    ipcRenderer.invoke('berlin:get-mic-permission') as Promise<string>,

  setExpanded: (expanded: boolean) =>
    ipcRenderer.send('berlin:set-expanded', expanded),

  startWindowDrag: (screenX: number, screenY: number) =>
    ipcRenderer.send('berlin:drag-start', { screenX, screenY }),

  moveWindowDrag: (screenX: number, screenY: number) =>
    ipcRenderer.send('berlin:drag-move', { screenX, screenY }),

  endWindowDrag: () =>
    ipcRenderer.send('berlin:drag-end')
});
