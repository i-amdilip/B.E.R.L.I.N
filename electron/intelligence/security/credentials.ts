import fs from 'node:fs';
import path from 'node:path';
import type { ProviderId } from '../shared/types.js';

export const PROVIDER_ENV_KEYS: Record<ProviderId, string[]> = {
  openai: ['OPENAI_API_KEY'],
  claude: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
};

interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

type StoredKeyMap = Partial<Record<ProviderId, string>>;

let cachedSafeStorage: SafeStorageLike | null | undefined;
let envLoaded = false;

function getElectronSafeStorage(): SafeStorageLike | null {
  if (cachedSafeStorage !== undefined) return cachedSafeStorage;
  try {
    // Electron is only available inside the Electron main process, not plain Node CLI scripts.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require('electron') as { safeStorage?: SafeStorageLike };
    if (electronMod?.safeStorage && electronMod.safeStorage.isEncryptionAvailable()) {
      cachedSafeStorage = electronMod.safeStorage;
      return cachedSafeStorage;
    }
  } catch {
    // Running outside Electron (e.g., unit tests or headless CLI).
  }
  cachedSafeStorage = null;
  return null;
}

/**
 * Minimal zero-dependency `.env` loader strictly for development in the main process.
 * Existing process.env values always take precedence.
 */
export function loadDevEnvFile(envPath = path.resolve(process.cwd(), '.env')): void {
  if (envLoaded) return;
  envLoaded = true;
  if (!fs.existsSync(envPath)) return;

  const raw = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env) && value.length > 0) {
      process.env[key] = value;
    }
  }
}

export class CredentialStore {
  private readonly storePath: string | null;
  private memoryCache: StoredKeyMap = {};
  private loaded = false;

  constructor(userDataDir?: string) {
    this.storePath = userDataDir
      ? path.join(userDataDir, 'credentials.enc')
      : null;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    loadDevEnvFile();

    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    const safeStorage = getElectronSafeStorage();
    if (!safeStorage) return;

    try {
      const encrypted = fs.readFileSync(this.storePath);
      const decrypted = safeStorage.decryptString(encrypted);
      const parsed = JSON.parse(decrypted) as Record<string, unknown>;
      for (const provider of ['openai', 'claude', 'gemini'] as ProviderId[]) {
        const val = parsed[provider];
        if (typeof val === 'string' && val.trim().length > 0) {
          this.memoryCache[provider] = val.trim();
        }
      }
    } catch {
      // Do not leak encrypted contents or crash startup if Keychain access is denied.
      this.memoryCache = {};
    }
  }

  public isKeychainAvailable(): boolean {
    return getElectronSafeStorage() !== null;
  }

  /**
   * Resolves a provider API key.
   * Priority: macOS Keychain (via Electron safeStorage) -> process.env (dev fallback).
   */
  public getApiKey(provider: ProviderId): string | null {
    this.ensureLoaded();
    const stored = this.memoryCache[provider];
    if (stored && stored.trim().length > 0) return stored.trim();

    for (const envName of PROVIDER_ENV_KEYS[provider]) {
      const envVal = process.env[envName];
      if (envVal && envVal.trim().length > 0) return envVal.trim();
    }
    return null;
  }

  public hasApiKey(provider: ProviderId): boolean {
    return this.getApiKey(provider) !== null;
  }

  public getConfiguredProviders(): ProviderId[] {
    return (['openai', 'claude', 'gemini'] as ProviderId[]).filter((p) =>
      this.hasApiKey(p)
    );
  }

  /**
   * Persists an API key encrypted by macOS Keychain via Electron `safeStorage`.
   * Throws if secure storage is unavailable (never writes plaintext secrets to disk).
   */
  public setApiKey(provider: ProviderId, apiKey: string): void {
    this.ensureLoaded();
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error('API key cannot be empty.');
    if (!this.storePath) {
      throw new Error('Credential storage path is not configured.');
    }
    const safeStorage = getElectronSafeStorage();
    if (!safeStorage) {
      throw new Error(
        'macOS Keychain (Electron safeStorage) is unavailable in this runtime. Refusing to write plaintext API key.'
      );
    }

    const next: StoredKeyMap = { ...this.memoryCache, [provider]: trimmed };
    const encrypted = safeStorage.encryptString(JSON.stringify(next));
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    fs.writeFileSync(this.storePath, encrypted, { mode: 0o600 });
    this.memoryCache = next;
  }

  public deleteApiKey(provider: ProviderId): void {
    this.ensureLoaded();
    if (!this.storePath) {
      delete this.memoryCache[provider];
      return;
    }
    const safeStorage = getElectronSafeStorage();
    if (!safeStorage) {
      throw new Error('macOS Keychain (Electron safeStorage) is unavailable.');
    }

    const next: StoredKeyMap = { ...this.memoryCache };
    delete next[provider];
    const encrypted = safeStorage.encryptString(JSON.stringify(next));
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    fs.writeFileSync(this.storePath, encrypted, { mode: 0o600 });
    this.memoryCache = next;
  }

  /** Returns a non-secret status summary suitable for diagnostics. */
  public getStatus(): Record<ProviderId, { configured: boolean; source: 'keychain' | 'env' | 'none' }> {
    this.ensureLoaded();
    const result = {} as Record<ProviderId, { configured: boolean; source: 'keychain' | 'env' | 'none' }>;
    for (const provider of ['openai', 'claude', 'gemini'] as ProviderId[]) {
      if (this.memoryCache[provider]) {
        result[provider] = { configured: true, source: 'keychain' };
      } else if (PROVIDER_ENV_KEYS[provider].some((k) => Boolean(process.env[k]?.trim()))) {
        result[provider] = { configured: true, source: 'env' };
      } else {
        result[provider] = { configured: false, source: 'none' };
      }
    }
    return result;
  }
}
