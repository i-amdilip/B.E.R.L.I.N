import { contextBridge, ipcRenderer } from 'electron';

export interface AssistantStatusIPC {
  mode: 'idle' | 'listening' | 'thinking';
  activeProvider: 'openai' | 'claude' | 'gemini' | null;
  activeModel: string | null;
  lastCategory: string | null;
  switching: boolean;
  stickyProvider: 'openai' | 'claude' | 'gemini' | null;
  error: string | null;
  configuredProviders: Array<'openai' | 'claude' | 'gemini'>;
  updatedAt: string;
}

export interface VoiceProcessResultIPC {
  empty: boolean;
  transcript: string;
  spokenText: string;
  provider: 'openai' | 'claude' | 'gemini' | null;
  model: string | null;
  text: string;
}

contextBridge.exposeInMainWorld('berlin', {
  onToggleListening: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('berlin:toggle-listening', listener);
    return () => ipcRenderer.removeListener('berlin:toggle-listening', listener);
  },

  onStatusChanged: (callback: (status: AssistantStatusIPC) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: AssistantStatusIPC) => {
      callback(status);
    };
    ipcRenderer.on('berlin:status-changed', listener);
    return () => ipcRenderer.removeListener('berlin:status-changed', listener);
  },

  getMicrophonePermission: () =>
    ipcRenderer.invoke('berlin:get-mic-permission') as Promise<string>,

  requestMicrophonePermission: () =>
    ipcRenderer.invoke('berlin:request-mic-permission') as Promise<string>,

  getStatus: () =>
    ipcRenderer.invoke('berlin:get-status') as Promise<AssistantStatusIPC>,

  sendMessage: (payload: {
    text: string;
    conversationId?: string;
    overrideProvider?: 'openai' | 'claude' | 'gemini';
    overrideScope?: 'once' | 'sticky';
  }) => ipcRenderer.invoke('berlin:send-message', payload),

  processVoice: (payload: { dataBase64: string; mimeType: string }) =>
    ipcRenderer.invoke('berlin:process-voice', payload) as Promise<VoiceProcessResultIPC>,

  setOverride: (provider: 'openai' | 'claude' | 'gemini' | null) =>
    ipcRenderer.invoke('berlin:set-override', provider) as Promise<AssistantStatusIPC>,

  getConversations: (limit?: number) =>
    ipcRenderer.invoke('berlin:get-conversations', limit),

  getMemories: (options?: { kind?: string; limit?: number }) =>
    ipcRenderer.invoke('berlin:get-memories', options),

  setExpanded: (expanded: boolean) =>
    ipcRenderer.send('berlin:set-expanded', expanded),

  startWindowDrag: (screenX: number, screenY: number) =>
    ipcRenderer.send('berlin:drag-start', { screenX, screenY }),

  moveWindowDrag: (screenX: number, screenY: number) =>
    ipcRenderer.send('berlin:drag-move', { screenX, screenY }),

  endWindowDrag: () =>
    ipcRenderer.send('berlin:drag-end')
});
