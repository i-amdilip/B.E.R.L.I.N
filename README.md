# B.E.R.L.I.N. Desktop — macOS starter

A minimal Electron + React + TypeScript floating assistant shell.

## Requirements
- macOS
- Node.js 20+ recommended

## Run locally

```bash
npm install
npm run dev
```

The floating orb can be clicked to toggle the prototype listening state. The window expands to show a small status panel. Use `Command + Shift + Space` to toggle it globally.

## Current scope
- Transparent, frameless, always-on-top floating orb
- Expandable minimal status panel
- Global activation shortcut
- Microphone permission status query
- Secure Electron defaults: context isolation, sandbox, no renderer Node integration

## Not implemented yet
Actual wake-word detection, speech recognition, AI reasoning, screen capture, and computer control are intentionally not stubbed as if they were working. They will be added in later phases with explicit macOS permissions and confirmation gates for sensitive actions.
