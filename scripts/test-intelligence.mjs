import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { BerlinCore } = require('../dist-electron/intelligence/berlin-core.js');
const { loadProviderConfig } = require('../dist-electron/intelligence/llm/provider-config.js');
const { TaskClassifier, detectManualOverride } = require('../dist-electron/intelligence/llm/task-classifier.js');
const { ProviderAdapterError } = require('../dist-electron/intelligence/llm/response-normalizer.js');
const { redactSecrets } = require('../dist-electron/intelligence/shared/logger.js');
const { validateSendMessagePayload } = require('../dist-electron/intelligence/security/ipc-guards.js');

function makeMultiProviderConfig() {
  const cfg = loadProviderConfig();
  cfg.providers.openai.enabled = true;
  cfg.providers.claude.enabled = true;
  cfg.providers.gemini.enabled = true;
  cfg.geminiSearchEnabled = true;
  return cfg;
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'berlin-test-'));
}

function createMockAdapter(id, handler) {
  const calls = [];
  return {
    id,
    displayName: id,
    defaultModel: `${id}-default`,
    fastModel: `${id}-fast`,
    supportsWebSearch: id === 'gemini' || id === 'openai',
    supportsMultimodal: true,
    supportsTools: true,
    calls,
    isConfigured: () => true,
    async generate(request) {
      calls.push(request);
      if (handler) return handler(request, calls.length);
      return {
        provider: id,
        model: request.model ?? `${id}-default`,
        text: `Reply from ${id}`,
        toolCalls: [],
        citations: id === 'gemini' && request.useWebSearch
          ? [{ title: 'Example News Source', url: 'https://example.com/news' }]
          : [],
        searchQueries: id === 'gemini' && request.useWebSearch ? ['latest updates'] : [],
        usage: { inputTokens: 20, outputTokens: 12, totalTokens: 32 },
        finishReason: 'stop',
        latencyMs: 5,
        usedWebSearch: Boolean(id === 'gemini' && request.useWebSearch)
      };
    }
  };
}

test('routing policy classifies general, explanation, coding/debugging/architecture, news/research, and multimodal', async () => {
  const classifier = new TaskClassifier({ enableLlmClassifier: true });

  let llmClassifierCalls = 0;
  const mockLlmClassify = async () => {
    llmClassifierCalls += 1;
    return { category: 'research', complexity: 'medium', needsFreshData: true, reason: 'tiebreaker' };
  };

  const general = await classifier.classify({ prompt: 'Hey BERLIN, how are you?', llmClassify: mockLlmClassify });
  assert.equal(general.category, 'general');
  assert.equal(llmClassifierCalls, 0);

  const javaExplain = await classifier.classify({ prompt: 'Explain in simple terms what a Java interface is', llmClassify: mockLlmClassify });
  assert.equal(javaExplain.category, 'explanation');

  const debug = await classifier.classify({
    prompt: 'Debug this TypeError: Cannot read properties of undefined\n```ts\nconst x = obj.a.b;\n```',
    llmClassify: mockLlmClassify
  });
  assert.equal(debug.category, 'debugging');
  assert.equal(debug.complexity, 'high');

  const arch = await classifier.classify({
    prompt: 'Design a scalable microservices architecture with event-driven data model trade-offs',
    llmClassify: mockLlmClassify
  });
  assert.equal(arch.category, 'architecture');

  const news = await classifier.classify({
    prompt: 'What is the latest breaking AI news today?',
    llmClassify: mockLlmClassify
  });
  assert.equal(news.category, 'current_news');
  assert.equal(news.needsFreshData, true);

  const multimodal = await classifier.classify({
    prompt: 'What is in this screenshot?',
    attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }],
    llmClassify: mockLlmClassify
  });
  assert.equal(multimodal.category, 'multimodal');
  assert.equal(multimodal.isMultimodal, true);

  // Ambiguous long prompt without clear signal triggers LLM tiebreaker.
  const ambiguous = await classifier.classify({
    prompt: 'I have been thinking quite a lot about my options lately and wondering whether to move forward with the second path instead of waiting until autumn when conditions might shift unexpectedly for everyone involved.',
    llmClassify: mockLlmClassify
  });
  assert.equal(ambiguous.source, 'llm_classifier');
  assert.equal(ambiguous.category, 'research');
  assert.equal(llmClassifierCalls, 1);
});

test('manual overrides parse single-turn, sticky, and auto-reset commands', () => {
  const once = detectManualOverride('BERLIN, use Claude for this: review this design');
  assert.equal(once.override?.provider, 'claude');
  assert.equal(once.override?.scope, 'once');
  assert.equal(once.cleanedPrompt, 'review this design');

  const sticky = detectManualOverride('Switch to Gemini');
  assert.equal(sticky.override?.provider, 'gemini');
  assert.equal(sticky.override?.scope, 'sticky');
  assert.equal(sticky.cleanedPrompt, '');

  const reset = detectManualOverride('BERLIN, switch back to auto');
  assert.equal(reset.clearStickyOverride, true);
});

test('cross-LLM continuity, memory persistence, sticky override persistence, and summaries preserve originals', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'berlin.sqlite');

  const openai = createMockAdapter('openai');
  const claude = createMockAdapter('claude');
  const gemini = createMockAdapter('gemini');

  const core = new BerlinCore({
    dataDir: dir,
    dbPath,
    config: makeMultiProviderConfig(),
    adapters: [openai, claude, gemini]
  });

  try {
    // Turn 1 -> OpenAI (saves personal/project memories too)
    const r1 = await core.handleMessage({
      text: 'My name is Dilip. I am building B.E.R.L.I.N. in TypeScript. Explain in simple terms what a Java NullPointerException is.'
    });
    assert.equal(r1.provider, 'openai');
    assert.ok(r1.memoriesExtracted >= 2);

    // Turn 2 -> Claude (complex debugging) must receive Turn 1 from OpenAI + Dilip memory!
    const r2 = await core.handleMessage({
      text: 'Debug this Java NullPointerException stack trace:\n```java\nuser.getProfile().getName();\n```'
    });
    assert.equal(r2.provider, 'claude');
    assert.equal(claude.calls.length, 1);
    const claudeReq = claude.calls[0];
    assert.match(claudeReq.systemPrompt, /Dilip/);
    assert.ok(
      claudeReq.messages.some((m) => m.role === 'user' && m.content.includes('NullPointerException')),
      'Claude should receive prior user message from OpenAI turn'
    );
    assert.ok(
      claudeReq.messages.some((m) => m.role === 'assistant' && m.content.includes('Reply from openai')),
      'Claude should receive OpenAI assistant reply for continuity'
    );

    // Turn 3 -> Gemini (current news) must use Google Search grounding + receive Claude turn!
    const r3 = await core.handleMessage({
      text: 'What are the latest Java LTS release updates this week?'
    });
    assert.equal(r3.provider, 'gemini');
    assert.equal(gemini.calls[0].useWebSearch, true);
    assert.equal(r3.citations.length, 1);
    assert.ok(
      gemini.calls[0].messages.some((m) => m.role === 'assistant' && m.content.includes('Reply from claude')),
      'Gemini should receive Claude assistant reply for continuity'
    );

    // Turn 4 -> OpenAI (general follow-up) receives Gemini turn too!
    const r4 = await core.handleMessage({
      text: 'Thanks, briefly summarize what we should do next.'
    });
    assert.equal(r4.provider, 'openai');
    assert.ok(
      openai.calls[1].messages.some((m) => m.role === 'assistant' && m.content.includes('Reply from gemini')),
      'OpenAI should receive Gemini assistant reply for continuity'
    );

    // Ensure secret-like memories are NEVER persisted.
    const secretSaved = core.memoryExtractor.extractAndPersist({
      userText: 'Remember my api_key=sk-1234567890abcdefghijklmnop'
    });
    assert.equal(secretSaved.length, 0);

    // Single-turn override works without changing sticky state.
    const rOnce = await core.handleMessage({
      text: 'BERLIN, use Claude for this: write a short greeting'
    });
    assert.equal(rOnce.provider, 'claude');
    assert.equal(core.router.getStickyOverride(), null);

    // Sticky override switches without burning an API call.
    const geminiCallsBefore = gemini.calls.length;
    const rSticky = await core.handleMessage({ text: 'Switch to Gemini' });
    assert.equal(rSticky.provider, 'gemini');
    assert.equal(gemini.calls.length, geminiCallsBefore);
    assert.equal(core.router.getStickyOverride(), 'gemini');

    // Rolling summary never deletes original messages.
    const conv = core.conversations.getOrCreateActiveConversation();
    const totalBefore = core.conversations.getMessageCount(conv.id);
    for (let i = 0; i < 12; i++) {
      core.conversations.appendMessage({
        conversationId: conv.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Archival continuity turn number ${i} discussing modular Electron IPC architecture.`
      });
    }
    const summary = await core.summarizer.maybeSummarize(conv.id);
    assert.ok(summary, 'Rolling summary should be generated after threshold');
    assert.equal(core.conversations.getMessageCount(conv.id), totalBefore + 12);

    core.close();

    // Reopen database from disk to verify full persistence across restarts!
    const reopened = new BerlinCore({
      dataDir: dir,
      dbPath,
      config: makeMultiProviderConfig(),
      adapters: [createMockAdapter('openai'), createMockAdapter('claude'), createMockAdapter('gemini')]
    });
    try {
      assert.equal(reopened.router.getStickyOverride(), 'gemini');
      assert.ok(reopened.listMemories().some((m) => m.content.includes('Dilip')));
      assert.equal(reopened.conversations.getMessageCount(conv.id), totalBefore + 12);
      const resetReply = await reopened.handleMessage({ text: 'Switch back to auto' });
      assert.equal(reopened.router.getStickyOverride(), null);
      assert.match(resetReply.text, /Automatic model routing/i);
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('router retries transient errors and falls back cleanly while redacting secrets', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'berlin-fallback.sqlite');
  const config = makeMultiProviderConfig();
  config.providers.claude.maxRetries = 1;
  config.providers.claude.retryBaseDelayMs = 10;

  let claudeAttempts = 0;
  const claude = createMockAdapter('claude', async () => {
    claudeAttempts += 1;
    throw new ProviderAdapterError({
      provider: 'claude',
      code: 'rate_limit',
      message: 'Rate limited using key sk-ant-secret1234567890abcdef',
      statusCode: 429,
      retryable: true
    });
  });
  const openai = createMockAdapter('openai');
  const gemini = createMockAdapter('gemini');

  const core = new BerlinCore({
    dataDir: dir,
    dbPath,
    config,
    adapters: [openai, claude, gemini]
  });

  try {
    const reply = await core.handleMessage({
      text: 'Refactor this TypeScript module architecture:\n```ts\nexport class Foo {}\n```'
    });
    assert.equal(claudeAttempts, 2, 'Claude should retry once before failing over');
    assert.equal(reply.provider, 'openai', 'Should fall back to OpenAI');
    assert.equal(reply.fallbackUsed, true);
    assert.equal(reply.attempts.length, 3);

    const events = core.database.db.prepare('SELECT message FROM provider_events').all();
    for (const row of events) {
      if (row.message) {
        assert.ok(!row.message.includes('sk-ant-secret1234567890abcdef'), 'API key leaked into logs!');
      }
    }
  } finally {
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('secret redaction and IPC input validation enforce security boundaries', () => {
  const redacted = redactSecrets(
    'openai=sk-1234567890abcdef anthropic=sk-ant-abcdef1234567890 gemini=AIzaSyDummyKeyValue1234567890 Bearer eyJhbGciOiJIUzI1NiJ9.abcdef'
  );
  assert.ok(!redacted.includes('sk-1234567890abcdef'));
  assert.ok(!redacted.includes('sk-ant-abcdef1234567890'));
  assert.ok(!redacted.includes('AIzaSyDummyKeyValue1234567890'));
  assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiJ9'));

  const valid = validateSendMessagePayload({ text: '  hello  ', overrideProvider: 'claude', overrideScope: 'once' });
  assert.equal(valid.text, 'hello');
  assert.equal(valid.overrideProvider, 'claude');

  assert.throws(() => validateSendMessagePayload({ text: '   ' }));
  assert.throws(() => validateSendMessagePayload({ text: 'hi', overrideProvider: 'evil-provider' }));
  assert.throws(() => validateSendMessagePayload({ text: 'x'.repeat(40_000) }));
});

test('failure modes (invalid key, network, rate limit, invalid model, timeout) handle gracefully without losing history', async () => {
  const scenarios = [
    {
      name: 'invalid API key',
      code: 'auth',
      status: 401,
      message: 'Incorrect API key provided: sk-ant-should-redact-123456',
      retryable: false,
      expectedPrimaryAttempts: 1
    },
    {
      name: 'network failure',
      code: 'network',
      status: undefined,
      message: 'fetch failed: ECONNRESET',
      retryable: true,
      expectedPrimaryAttempts: 2
    },
    {
      name: 'rate limit',
      code: 'rate_limit',
      status: 429,
      message: 'Rate limit exceeded',
      retryable: true,
      expectedPrimaryAttempts: 2
    },
    {
      name: 'invalid model ID',
      code: 'model_not_found',
      status: 404,
      message: 'The model nonexistent-model-xyz does not exist',
      retryable: false,
      expectedPrimaryAttempts: 1
    },
    {
      name: 'provider timeout',
      code: 'timeout',
      status: 408,
      message: 'Request timed out',
      retryable: true,
      expectedPrimaryAttempts: 2
    }
  ];

  for (const s of scenarios) {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'berlin-err.sqlite');
    const config = makeMultiProviderConfig();
    config.providers.claude.maxRetries = 1;
    config.providers.claude.retryBaseDelayMs = 5;

    let claudeAttempts = 0;
    const claude = createMockAdapter('claude', async () => {
      claudeAttempts += 1;
      throw new ProviderAdapterError({
        provider: 'claude',
        code: s.code,
        message: s.message,
        statusCode: s.status,
        retryable: s.retryable
      });
    });
    const core = new BerlinCore({
      dataDir: dir,
      dbPath,
      config,
      adapters: [createMockAdapter('openai'), claude, createMockAdapter('gemini')]
    });

    try {
      const reply = await core.handleMessage({
        text: `Debug this Java error for scenario ${s.name}:\n\`\`\`java\nint x = 1 / 0;\n\`\`\``
      });
      assert.equal(claudeAttempts, s.expectedPrimaryAttempts, `${s.name}: unexpected retry count`);
      assert.equal(reply.provider, 'openai', `${s.name}: should fall back to OpenAI`);
      assert.equal(reply.fallbackUsed, true);
      const msgs = core.getConversationMessages(reply.conversationId);
      assert.equal(msgs.length, 2, `${s.name}: user and fallback assistant messages must be preserved`);

      const events = core.database.db.prepare('SELECT message FROM provider_events').all();
      for (const row of events) {
        if (row.message) {
          assert.ok(!row.message.includes('sk-ant-should-redact-123456'), 'Secret leaked into provider_events');
        }
      }
    } finally {
      core.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Verify user message is preserved even when ALL providers fail.
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'berlin-all-fail.sqlite');
  const config = makeMultiProviderConfig();
  for (const p of ['openai', 'claude', 'gemini']) {
    config.providers[p].maxRetries = 0;
  }
  const failAll = (id) =>
    createMockAdapter(id, async () => {
      throw new ProviderAdapterError({
        provider: id,
        code: 'network',
        message: `${id} unreachable`,
        retryable: true
      });
    });

  const core = new BerlinCore({
    dataDir: dir,
    dbPath,
    config,
    adapters: [failAll('openai'), failAll('claude'), failAll('gemini')]
  });
  try {
    await assert.rejects(() => core.handleMessage({ text: 'Hello when offline' }));
    const conv = core.conversations.getOrCreateActiveConversation();
    const msgs = core.getConversationMessages(conv.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[0].content, 'Hello when offline');
  } finally {
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async EmbeddingProvider wrapper works cleanly with zero extra dependencies', async () => {
  const { LocalHashEmbeddingProvider, wrapSyncEmbeddingProvider } = require('../dist-electron/intelligence/memory/retrieval.js');
  const syncProvider = new LocalHashEmbeddingProvider();
  const asyncProvider = wrapSyncEmbeddingProvider(syncProvider);
  assert.equal(asyncProvider.isLocal, true);
  assert.equal(await asyncProvider.healthCheck(), true);
  const v1 = await asyncProvider.embed('Java NullPointerException debugging');
  const vBatch = await asyncProvider.embedBatch(['Java NullPointerException debugging', 'weather today']);
  assert.equal(v1.length, syncProvider.dimensions);
  assert.equal(vBatch.length, 2);
});

test('Gemini-only default config blocks OpenAI and Claude completely, including errors and overrides', async () => {
  const defaultCfg = loadProviderConfig();
  assert.equal(defaultCfg.providers.openai.enabled, false);
  assert.equal(defaultCfg.providers.claude.enabled, false);
  assert.equal(defaultCfg.providers.gemini.enabled, true);

  const dir = makeTempDir();
  const dbPath = path.join(dir, 'gemini-only.sqlite');
  const openai = createMockAdapter('openai');
  const claude = createMockAdapter('claude');
  const gemini = createMockAdapter('gemini');

  const core = new BerlinCore({
    dataDir: dir,
    dbPath,
    config: defaultCfg,
    adapters: [openai, claude, gemini]
  });

  try {
    assert.deepEqual(core.router.getConfiguredProviders(), ['gemini']);

    const r1 = await core.handleMessage({ text: 'Hello BERLIN!' });
    const r2 = await core.handleMessage({ text: 'Write a Java LRU cache class.' });
    const r3 = await core.handleMessage({ text: 'BERLIN, use Claude for this: debug my code' });
    const r4 = await core.handleMessage({ text: 'Switch to OpenAI' });

    assert.equal(r1.provider, 'gemini');
    assert.equal(r2.provider, 'gemini');
    assert.equal(r3.provider, 'gemini');
    assert.equal(r4.provider, 'gemini');
    assert.equal(openai.calls.length, 0, 'OpenAI must receive 0 calls');
    assert.equal(claude.calls.length, 0, 'Claude must receive 0 calls');
    assert.equal(core.router.getStickyOverride(), null);
  } finally {
    core.close();
  }

  // Verify Gemini failure does NOT fall back to disabled OpenAI/Claude.
  const failCfg = loadProviderConfig();
  failCfg.providers.gemini.maxRetries = 0;
  const openai2 = createMockAdapter('openai');
  const claude2 = createMockAdapter('claude');
  const failingGemini = createMockAdapter('gemini', async () => {
    throw new ProviderAdapterError({
      provider: 'gemini',
      code: 'server',
      message: 'Gemini temporarily unavailable',
      statusCode: 503,
      retryable: true
    });
  });

  const coreFail = new BerlinCore({
    dataDir: dir,
    dbPath,
    config: failCfg,
    adapters: [openai2, claude2, failingGemini]
  });

  try {
    await assert.rejects(() => coreFail.handleMessage({ text: 'Testing failure isolation' }));
    assert.equal(openai2.calls.length, 0, 'Disabled OpenAI must never be called on Gemini failure');
    assert.equal(claude2.calls.length, 0, 'Disabled Claude must never be called on Gemini failure');
    const conv = coreFail.conversations.getOrCreateActiveConversation();
    const msgs = coreFail.getConversationMessages(conv.id);
    assert.ok(msgs.some((m) => m.content === 'Testing failure isolation'), 'History must be preserved');
  } finally {
    coreFail.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('voice pipeline validates audio, transcribes via Gemini only, handles silence, and formats TTS output', async () => {
  const { validateAudioPayload } = require('../dist-electron/intelligence/voice/stt.service.js');
  const { prepareTextForSpeech } = require('../dist-electron/intelligence/voice/tts.service.js');

  assert.throws(() => validateAudioPayload({ dataBase64: 'short', mimeType: 'audio/webm' }));
  assert.throws(() => validateAudioPayload({ dataBase64: 'A'.repeat(1000), mimeType: 'video/mp4' }));
  const valid = validateAudioPayload({ dataBase64: 'A'.repeat(1024), mimeType: 'audio/webm;codecs=opus' });
  assert.equal(valid.mimeType, 'audio/webm');

  const spoken = prepareTextForSpeech('Here is the fix:\n```java\nint x = 1;\n```\nCheck [docs](https://example.com) for details.');
  assert.ok(!spoken.includes('https://'));
  assert.ok(!spoken.includes('int x = 1'));
  assert.match(spoken, /code snippet omitted/i);

  const dir = makeTempDir();
  const dbPath = path.join(dir, 'voice.sqlite');
  let callNum = 0;
  const gemini = createMockAdapter('gemini', async (req) => {
    callNum += 1;
    // STT request carries audio attachment
    if (req.messages[0]?.attachments?.[0]?.kind === 'audio') {
      return {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        text: callNum === 1 ? 'What is TypeScript?' : '[SILENCE]',
        toolCalls: [],
        citations: [],
        searchQueries: [],
        usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
        finishReason: 'stop',
        latencyMs: 12,
        usedWebSearch: false
      };
    }
    return {
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      text: '**TypeScript** is JavaScript with static types.',
      toolCalls: [],
      citations: [],
      searchQueries: [],
      usage: { inputTokens: 25, outputTokens: 10, totalTokens: 35 },
      finishReason: 'stop',
      latencyMs: 15,
      usedWebSearch: false
    };
  });
  const openai = createMockAdapter('openai');
  const claude = createMockAdapter('claude');

  const core = new BerlinCore({
    dataDir: dir,
    dbPath,
    config: loadProviderConfig(),
    adapters: [openai, claude, gemini]
  });

  try {
    const res = await core.handleVoiceAudio({ dataBase64: 'A'.repeat(1024), mimeType: 'audio/webm' });
    assert.equal(res.empty, false);
    assert.equal(res.transcript, 'What is TypeScript?');
    assert.equal(res.reply?.provider, 'gemini');
    assert.equal(res.spokenText, 'TypeScript is JavaScript with static types.');
    assert.equal(openai.calls.length, 0);
    assert.equal(claude.calls.length, 0);

    const silentRes = await core.handleVoiceAudio({ dataBase64: 'A'.repeat(1024), mimeType: 'audio/webm' });
    assert.equal(silentRes.empty, true);
    assert.equal(silentRes.reply, null);
  } finally {
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GeminiSttProvider retries transient 503 errors and falls back to alternate Gemini model', async () => {
  const { GeminiSttProvider } = require('../dist-electron/intelligence/voice/stt.service.js');
  const seenModels = [];
  const mockGemini = {
    id: 'gemini',
    displayName: 'Gemini',
    defaultModel: 'gemini-4-hydrogen',
    fastModel: 'gemini-3.5-flash-lite',
    supportsWebSearch: false,
    supportsMultimodal: true,
    supportsTools: true,
    isConfigured: () => true,
    async generate(req) {
      seenModels.push(req.model);
      if (seenModels.length <= 2) {
        throw new ProviderAdapterError({
          provider: 'gemini',
          code: 'server',
          message: '503 high demand',
          statusCode: 503,
          retryable: true
        });
      }
      return {
        provider: 'gemini',
        model: req.model,
        text: 'Hello BERLIN',
        toolCalls: [],
        citations: [],
        searchQueries: [],
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        finishReason: 'stop',
        latencyMs: 10,
        usedWebSearch: false
      };
    }
  };

  const stt = new GeminiSttProvider(mockGemini);
  const res = await stt.transcribe({ dataBase64: 'A'.repeat(1024), mimeType: 'audio/webm' });
  assert.equal(res.text, 'Hello BERLIN');
  assert.deepEqual(seenModels, ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen']);
});
