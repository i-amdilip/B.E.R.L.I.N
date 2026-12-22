export {};

type ProviderId = 'openai' | 'claude' | 'gemini';

export interface BerlinStatus {
  mode: 'idle' | 'listening' | 'thinking';
  activeProvider: ProviderId | null;
  activeModel: string | null;
  lastCategory: string | null;
  switching: boolean;
  stickyProvider: ProviderId | null;
  error: string | null;
  configuredProviders: ProviderId[];
  updatedAt: string;
}

declare global {
  interface Window {
    berlin: {
      onToggleListening: (callback: () => void) => () => void;
      onStatusChanged: (callback: (status: BerlinStatus) => void) => () => void;
      getMicrophonePermission: () => Promise<string>;
      getStatus: () => Promise<BerlinStatus>;
      sendMessage: (payload: {
        text: string;
        conversationId?: string;
        overrideProvider?: ProviderId;
        overrideScope?: 'once' | 'sticky';
      }) => Promise<unknown>;
      setOverride: (provider: ProviderId | null) => Promise<BerlinStatus>;
      getConversations: (limit?: number) => Promise<unknown[]>;
      getMemories: (options?: { kind?: string; limit?: number }) => Promise<unknown[]>;
      setExpanded: (expanded: boolean) => void;
      startWindowDrag: (screenX: number, screenY: number) => void;
      moveWindowDrag: (screenX: number, screenY: number) => void;
      endWindowDrag: () => void;
    };
  }
}
