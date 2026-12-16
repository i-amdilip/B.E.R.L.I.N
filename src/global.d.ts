export {};

declare global {
  interface Window {
    berlin: {
      onToggleListening: (callback: () => void) => () => void;
      getMicrophonePermission: () => Promise<string>;
      setExpanded: (expanded: boolean) => void;
      startWindowDrag: (screenX: number, screenY: number) => void;
moveWindowDrag: (screenX: number, screenY: number) => void;
endWindowDrag: () => void;
    };
  }
}
