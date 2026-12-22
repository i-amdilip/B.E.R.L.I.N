import { app } from 'electron';
import readline from 'node:readline';
import { CredentialStore } from '../intelligence/security/credentials.js';
import type { ProviderId } from '../intelligence/shared/types.js';

const VALID = new Set<ProviderId>(['openai', 'claude', 'gemini']);

interface MutableReadline {
  _writeToOutput?: (str: string) => void;
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const internal = rl as unknown as MutableReadline;
    const origWrite = internal._writeToOutput;
    let muted = false;

    internal._writeToOutput = (str: string) => {
      if (muted) {
        if (str.includes('\n') || str.includes('\r')) process.stdout.write('\n');
        return;
      }
      if (origWrite) origWrite.call(rl, str);
      else process.stdout.write(str);
    };

    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
    muted = true;
  });
}

app.whenReady().then(async () => {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'status';
  const provider = args[1] as ProviderId | undefined;
  const store = new CredentialStore(app.getPath('userData'));

  try {
    if (cmd === 'status') {
      console.log('Keychain (safeStorage) available:', store.isKeychainAvailable());
      console.table(store.getStatus());
    } else if (cmd === 'set') {
      if (!provider || !VALID.has(provider)) {
        throw new Error('Usage: npm run berlin:keys -- set <openai|claude|gemini>');
      }
      const key = await promptHidden(`Enter ${provider} API key (hidden): `);
      store.setApiKey(provider, key);
      console.log(`Stored ${provider} API key securely via macOS Keychain (safeStorage).`);
    } else if (cmd === 'delete') {
      if (!provider || !VALID.has(provider)) {
        throw new Error('Usage: npm run berlin:keys -- delete <openai|claude|gemini>');
      }
      store.deleteApiKey(provider);
      console.log(`Deleted ${provider} API key from Keychain store.`);
    } else {
      console.log('Commands: status | set <openai|claude|gemini> | delete <openai|claude|gemini>');
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
