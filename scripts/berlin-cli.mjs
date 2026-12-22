import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { BerlinCore } = require('../dist-electron/intelligence/berlin-core.js');

const defaultDataDir =
  process.env.BERLIN_DATA_DIR ||
  path.join(os.homedir(), 'Library', 'Application Support', 'berlin-desktop');

const core = new BerlinCore({ dataDir: defaultDataDir });

console.log('B.E.R.L.I.N. 2.0 Headless Dev CLI');
console.log('Configured providers:', core.router.getConfiguredProviders().join(', ') || '(none — set keys in .env or npm run berlin:keys)');
console.log('Sticky override:', core.router.getStickyOverride() ?? 'auto');
console.log('Commands: /status  /memories  /history  /auto  /exit\n');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const ask = () => {
  rl.question('you > ', async (raw) => {
    const line = raw.trim();
    if (!line) return ask();
    if (line === '/exit' || line === '/quit') {
      core.close();
      rl.close();
      return;
    }
    if (line === '/status') {
      console.log(core.getStatus());
      return ask();
    }
    if (line === '/memories') {
      const mems = core.listMemories(undefined, 20);
      if (mems.length === 0) console.log('(no memories saved yet)');
      for (const m of mems) console.log(`- [${m.kind}] ${m.content}`);
      return ask();
    }
    if (line === '/history') {
      const conv = core.conversations.getOrCreateActiveConversation();
      const msgs = core.getConversationMessages(conv.id);
      for (const m of msgs.slice(-20)) {
        const tag = m.provider ? ` (${m.provider}/${m.model})` : '';
        console.log(`${m.role}${tag}: ${m.content}`);
      }
      return ask();
    }
    if (line === '/auto') {
      console.log(core.setStickyOverride(null));
      return ask();
    }

    try {
      const reply = await core.handleMessage({ text: line });
      const meta = `[${reply.provider} · ${reply.model} · ${reply.routing.classification.category}${reply.fallbackUsed ? ' · fallback' : ''}]`;
      console.log(`\nberlin ${meta} >\n${reply.text}`);
      if (reply.citations.length > 0) {
        console.log('Sources:');
        for (const c of reply.citations.slice(0, 5)) {
          console.log(`  - ${c.title}: ${c.url}`);
        }
      }
      if (reply.memoriesExtracted > 0) {
        console.log(`(saved ${reply.memoriesExtracted} new memory item(s))`);
      }
      console.log('');
    } catch (err) {
      console.error('Error:', err instanceof Error ? err.message : String(err));
    }
    ask();
  });
};

ask();
