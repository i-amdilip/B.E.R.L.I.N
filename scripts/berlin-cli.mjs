import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { BerlinCore } = require('../dist-electron/intelligence/berlin-core.js');
const { OpenAIAdapter } = require('../dist-electron/intelligence/llm/providers/openai.adapter.js');
const { ClaudeAdapter } = require('../dist-electron/intelligence/llm/providers/claude.adapter.js');
const { GeminiAdapter } = require('../dist-electron/intelligence/llm/providers/gemini.adapter.js');
const { redactSecrets } = require('../dist-electron/intelligence/shared/logger.js');

const defaultDataDir =
  process.env.BERLIN_DATA_DIR ||
  path.join(os.homedir(), 'Library', 'Application Support', 'berlin-desktop');

const core = new BerlinCore({ dataDir: defaultDataDir });

const PROVIDERS = ['openai', 'claude', 'gemini'];

function createAdapter(provider) {
  if (provider === 'openai') {
    return new OpenAIAdapter(core.credentials, core.config.providers.openai);
  }
  if (provider === 'claude') {
    return new ClaudeAdapter(core.credentials, core.config.providers.claude);
  }
  return new GeminiAdapter(core.credentials, core.config.providers.gemini);
}

async function testProvider(provider) {
  const cfg = core.config.providers[provider];
  if (!cfg.enabled) {
    return {
      provider,
      enabled: false,
      apiKeyDetected: core.credentials.getStatus()[provider].configured,
      keySource: core.credentials.getStatus()[provider].source,
      model: cfg.defaultModel,
      auth: 'skipped (disabled)',
      modelAvailable: false,
      connected: false,
      latencyMs: null,
      responsePreview: null,
      citations: 0,
      errorCode: 'provider_disabled',
      error: `${provider} is temporarily disabled for testing. No API call was made.`
    };
  }

  const keyStatus = core.credentials.getStatus()[provider];
  const adapter = createAdapter(provider);

  const report = {
    provider,
    enabled: true,
    apiKeyDetected: keyStatus.configured,
    keySource: keyStatus.source,
    model: cfg.defaultModel,
    auth: 'untested',
    modelAvailable: false,
    connected: false,
    latencyMs: null,
    responsePreview: null,
    citations: 0,
    errorCode: null,
    error: null
  };

  if (!keyStatus.configured) {
    report.auth = 'missing-key';
    report.errorCode = 'not_configured';
    report.error = 'API key missing. Set in .env or via `npm run berlin:keys`.';
    return report;
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${cfg.timeoutMs}ms`)), Math.min(cfg.timeoutMs, 25_000));

  try {
    const res = await adapter.generate({
      systemPrompt: 'You are B.E.R.L.I.N. running a connectivity health check. Reply concisely.',
      messages: [{ role: 'user', content: 'Reply with: OK' }],
      model: cfg.defaultModel,
      maxOutputTokens: 64,
      useWebSearch: false,
      signal: controller.signal
    });
    report.latencyMs = Date.now() - started;
    report.auth = 'ok';
    report.modelAvailable = true;
    report.connected = true;
    report.responsePreview = redactSecrets(res.text).replace(/\s+/g, ' ').trim().slice(0, 120);
    report.citations = res.citations.length;
  } catch (err) {
    report.latencyMs = Date.now() - started;
    const norm = err?.normalized;
    const code = norm?.code ?? 'unknown';
    report.errorCode = code;
    report.error = redactSecrets(norm?.message ?? (err instanceof Error ? err.message : String(err))).slice(0, 260);
    if (code === 'auth') {
      report.auth = 'failed';
    } else if (code === 'insufficient_credits') {
      report.auth = 'ok (no billing credits)';
    } else if (code === 'model_not_found') {
      report.auth = 'ok';
      report.modelAvailable = false;
    } else {
      report.auth = 'unknown';
    }
  } finally {
    clearTimeout(timer);
  }

  return report;
}

function printProviderReport(r) {
  const icon = !r.enabled ? 'DISABLED' : r.connected ? 'PASS' : 'FAIL';
  console.log(`\n[${icon}] ${r.provider.toUpperCase()}`);
  console.log(`  Enabled:         ${r.enabled ? 'yes' : 'no (0 API calls)'}`);
  console.log(`  API key:         ${r.apiKeyDetected ? `detected (${r.keySource})` : 'MISSING'}`);
  console.log(`  Configured model:${r.model}`);
  console.log(`  Authentication:  ${r.auth}`);
  console.log(`  Model available: ${r.modelAvailable ? 'yes' : 'no'}`);
  if (r.latencyMs !== null) console.log(`  Latency:         ${r.latencyMs} ms`);
  if (r.responsePreview) console.log(`  Test response:   "${r.responsePreview}"`);
  if (r.error) console.log(`  Info (${r.errorCode}): ${r.error}`);
}

async function runProviderTests(target) {
  const list = target && PROVIDERS.includes(target) ? [target] : PROVIDERS;
  console.log('B.E.R.L.I.N. 2.0 — Live Provider Connection Test');
  let allPassed = true;
  for (const p of list) {
    const report = await testProvider(p);
    printProviderReport(report);
    if (report.enabled && !report.connected) allPassed = false;
  }
  console.log('');
  return allPassed;
}

async function runRoutingChecks() {
  const cases = [
    { label: 'Simple question', prompt: 'What is the capital of France?' },
    { label: 'Java coding question', prompt: 'Write a Java class implementing a thread-safe LRU cache.' },
    { label: 'Complex debugging task', prompt: 'Debug this NullPointerException in Java:\n```java\npublic String name(User u) { return u.getProfile().getName(); }\n```' },
    { label: 'Latest tech news', prompt: 'What is the latest technology news today?' },
    { label: 'Ambiguous question', prompt: 'I have been thinking about my options lately and wondering whether to take the second path or wait until next quarter.' }
  ];

  console.log('B.E.R.L.I.N. 2.0 — Automatic Routing Decisions (CLI diagnostics only)');
  for (const c of cases) {
    const decision = await core.router.planRoute({ prompt: c.prompt });
    console.log(`\nCase: ${c.label}`);
    console.log(`  Prompt:      ${c.prompt.replace(/\n/g, ' ').slice(0, 90)}`);
    console.log(`  Category:    ${decision.classification.category} (complexity: ${decision.classification.complexity}, confidence: ${decision.classification.confidence}, source: ${decision.classification.source})`);
    console.log(`  Selected:    ${decision.primaryProvider} / ${decision.primaryModel}`);
    console.log(`  Web search:  ${decision.useWebSearch ? 'enabled' : 'off'}`);
    console.log(`  Fallbacks:   ${decision.fallbackChain.join(' -> ') || 'none'}`);
    console.log(`  Reason:      ${decision.classification.reason}`);
  }
  console.log('');
}

const argv = process.argv.slice(2);
if (argv[0] === '--test') {
  const target = argv[1];
  const ok = await runProviderTests(target);
  core.close();
  process.exit(ok ? 0 : 1);
}

if (argv[0] === '--route') {
  await runRoutingChecks();
  core.close();
  process.exit(0);
}

if (argv[0] === '--status') {
  console.log('Configured providers:', core.router.getConfiguredProviders());
  console.log('Models:', Object.fromEntries(PROVIDERS.map((p) => [p, { default: core.config.providers[p].defaultModel, fast: core.config.providers[p].fastModel }])));
  console.log('Sticky override:', core.router.getStickyOverride() ?? 'auto');
  core.close();
  process.exit(0);
}

console.log('B.E.R.L.I.N. 2.0 Headless Dev CLI');
console.log('Configured providers:', core.router.getConfiguredProviders().join(', ') || '(none — set keys in .env or npm run berlin:keys)');
console.log('Sticky override:', core.router.getStickyOverride() ?? 'auto');
console.log('Commands: /test [provider]  /route  /status  /memories  /history  /auto  /exit\n');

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
    if (line === '/test' || line.startsWith('/test ')) {
      const target = line.split(/\s+/)[1];
      await runProviderTests(target);
      return ask();
    }
    if (line === '/route') {
      await runRoutingChecks();
      return ask();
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
      const meta = `[${reply.provider} · ${reply.model} · ${reply.routing.classification.category} · ${reply.routing.classification.source}${reply.fallbackUsed ? ' · fallback' : ''}]`;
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
      console.error('Error:', redactSecrets(err instanceof Error ? err.message : String(err)));
    }
    ask();
  });
};

ask();
