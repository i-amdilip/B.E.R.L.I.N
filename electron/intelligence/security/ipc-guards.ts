import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import type { Attachment, ProviderId } from '../shared/types.js';

const MAX_PROMPT_LENGTH = 32_000;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BASE64_BYTES = 10 * 1024 * 1024; // 10 MB cap per attachment
const VALID_PROVIDERS = new Set<ProviderId>(['openai', 'claude', 'gemini']);

export function isTrustedSender(
  event: IpcMainEvent | IpcMainInvokeEvent,
  window: BrowserWindow | null
): boolean {
  if (!window || window.isDestroyed()) return false;
  return event.sender === window.webContents;
}

export function validateBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid IPC payload: "${field}" must be a boolean.`);
  }
  return value;
}

export function validatePoint(value: unknown): { screenX: number; screenY: number } {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid IPC payload: point must be an object.');
  }
  const { screenX, screenY } = value as Record<string, unknown>;
  if (typeof screenX !== 'number' || !Number.isFinite(screenX)) {
    throw new Error('Invalid IPC payload: screenX must be a finite number.');
  }
  if (typeof screenY !== 'number' || !Number.isFinite(screenY)) {
    throw new Error('Invalid IPC payload: screenY must be a finite number.');
  }
  return { screenX, screenY };
}

export interface ValidatedSendMessagePayload {
  text: string;
  conversationId?: string;
  attachments?: Attachment[];
  overrideProvider?: ProviderId;
  overrideScope?: 'once' | 'sticky';
}

export function validateSendMessagePayload(raw: unknown): ValidatedSendMessagePayload {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid IPC payload: message request must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.text !== 'string' || obj.text.trim().length === 0) {
    throw new Error('Invalid IPC payload: "text" must be a non-empty string.');
  }
  if (obj.text.length > MAX_PROMPT_LENGTH) {
    throw new Error(`Invalid IPC payload: "text" exceeds ${MAX_PROMPT_LENGTH} characters.`);
  }

  let conversationId: string | undefined;
  if (obj.conversationId !== undefined) {
    if (typeof obj.conversationId !== 'string' || obj.conversationId.length > 128) {
      throw new Error('Invalid IPC payload: "conversationId" must be a short string.');
    }
    conversationId = obj.conversationId;
  }

  let overrideProvider: ProviderId | undefined;
  if (obj.overrideProvider !== undefined && obj.overrideProvider !== null) {
    if (typeof obj.overrideProvider !== 'string' || !VALID_PROVIDERS.has(obj.overrideProvider as ProviderId)) {
      throw new Error('Invalid IPC payload: unsupported "overrideProvider".');
    }
    overrideProvider = obj.overrideProvider as ProviderId;
  }

  let overrideScope: 'once' | 'sticky' | undefined;
  if (obj.overrideScope !== undefined) {
    if (obj.overrideScope !== 'once' && obj.overrideScope !== 'sticky') {
      throw new Error('Invalid IPC payload: "overrideScope" must be "once" or "sticky".');
    }
    overrideScope = obj.overrideScope;
  }

  let attachments: Attachment[] | undefined;
  if (obj.attachments !== undefined) {
    if (!Array.isArray(obj.attachments) || obj.attachments.length > MAX_ATTACHMENTS) {
      throw new Error(`Invalid IPC payload: "attachments" must be an array of at most ${MAX_ATTACHMENTS} items.`);
    }
    attachments = obj.attachments.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new Error('Invalid IPC payload: attachment must be an object.');
      }
      const a = item as Record<string, unknown>;
      if (a.kind !== 'image' && a.kind !== 'audio' && a.kind !== 'document' && a.kind !== 'text') {
        throw new Error('Invalid IPC payload: invalid attachment kind.');
      }
      if (typeof a.mimeType !== 'string' || a.mimeType.length > 128) {
        throw new Error('Invalid IPC payload: invalid attachment mimeType.');
      }
      if (a.dataBase64 !== undefined) {
        if (typeof a.dataBase64 !== 'string' || a.dataBase64.length > MAX_ATTACHMENT_BASE64_BYTES) {
          throw new Error('Invalid IPC payload: attachment dataBase64 exceeds limit.');
        }
      }
      if (a.textContent !== undefined) {
        if (typeof a.textContent !== 'string' || a.textContent.length > MAX_PROMPT_LENGTH) {
          throw new Error('Invalid IPC payload: attachment textContent exceeds limit.');
        }
      }
      return {
        kind: a.kind,
        mimeType: a.mimeType,
        dataBase64: a.dataBase64 as string | undefined,
        textContent: a.textContent as string | undefined,
        fileName: typeof a.fileName === 'string' ? a.fileName.slice(0, 255) : undefined
      };
    });
  }

  return {
    text: obj.text.trim(),
    conversationId,
    attachments,
    overrideProvider,
    overrideScope
  };
}
