import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { performance } from 'node:perf_hooks';

import { createSystemPromptLoader, loadConfig } from '../src/config.js';
import { buildUserParts, extractGeminiText, generateKhmerReply } from '../src/gemini.js';
import { handleMessagingEvent } from '../src/handler.js';
import { detectAudioMimeType, detectImageMimeType, downloadMedia } from '../src/media.js';
import { sendSenderAction, splitMessageForMessenger, verifyMetaSignature } from '../src/messenger.js';
import { SenderQueue } from '../src/queue.js';
import { createAppServer } from '../src/server.js';
import { ConversationStore } from '../src/store.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('detectAudioMimeType normalizes Messenger video/mp4 and magic bytes', () => {
  const ftyp = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  assert.equal(detectAudioMimeType('video/mp4', 'https://cdn.fbsbx.com/voice.mp4', ftyp), 'audio/m4a');

  const ogg = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00', 'binary');
  assert.equal(detectAudioMimeType('application/octet-stream', '', ogg), 'audio/ogg');

  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(detectAudioMimeType('audio/webm;codecs=opus', '', webm), 'audio/webm');

  assert.equal(detectAudioMimeType('audio/mp4', '', null), 'audio/m4a');
  assert.equal(detectAudioMimeType('', 'https://example.com/clip.mp3', null), 'audio/mp3');
});

test('detectImageMimeType detects PNG and JPEG headers', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  assert.equal(detectImageMimeType('application/octet-stream', '', png), 'image/png');
  assert.equal(detectImageMimeType('image/jpg', '', null), 'image/jpeg');
});

test('loadConfig defaults maxMediaBytes to 12 MiB and enforces strictSignature in production', () => {
  const devCfg = loadConfig({});
  assert.equal(devCfg.maxMediaBytes, 12 * 1024 * 1024);
  assert.equal(devCfg.maxUsers, 1000);
  assert.equal(devCfg.maxConcurrentEvents, 16);
  assert.equal(devCfg.strictSignature, false);

  const prodCfg = loadConfig({ NODE_ENV: 'production' });
  assert.equal(prodCfg.strictSignature, true);

  const prodOverrideCfg = loadConfig({ NODE_ENV: 'production', STRICT_SIGNATURE: 'false' });
  assert.equal(prodOverrideCfg.strictSignature, true);
});

test('createSystemPromptLoader caches within TTL and reloads on file change', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khmer-prompt-'));
  const filePath = path.join(tmpDir, 'prompt.txt');
  try {
    fs.writeFileSync(filePath, 'Prompt V1', 'utf8');
    const loader = createSystemPromptLoader(filePath, { ttlMs: 40 });
    assert.equal(await loader(), 'Prompt V1');

    // Change file within TTL — cached value still returned without re-reading
    fs.writeFileSync(filePath, 'Prompt V2 - longer', 'utf8');
    assert.equal(await loader(), 'Prompt V1');

    // After TTL expires, stat detects change and reloads
    await delay(55);
    assert.equal(await loader(), 'Prompt V2 - longer');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('downloadMedia blocks non-HTTPS, untrusted hosts, unsafe redirects, and rolls back budget on error', async () => {
  await assert.rejects(
    () => downloadMedia('http://cdn.fbsbx.com/a.mp4'),
    /Unsupported media URL protocol/
  );
  await assert.rejects(
    () => downloadMedia('https://169.254.169.254/latest/meta-data'),
    /Untrusted media host/
  );
  await assert.rejects(
    () =>
      downloadMedia('https://cdn.fbsbx.com/voice.mp4', {
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/payload' },
          }),
      }),
    /Untrusted media host/
  );

  // Failed stream rolls back its byteBudget reservation so sibling downloads still fit
  const budget = { used: 0, declared: 0, limit: 10 };
  const failingStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(6));
      controller.error(new Error('network reset'));
    },
  });
  await assert.rejects(
    () =>
      downloadMedia('https://cdn.fbsbx.com/partial.jpg', {
        kind: 'image',
        maxBytes: 10,
        byteBudget: budget,
        fetchImpl: async () =>
          new Response(failingStream, {
            status: 200,
            headers: { 'content-type': 'image/jpeg', 'content-length': '8' },
          }),
      }),
    /network reset/
  );
  assert.equal(budget.used, 0);
  assert.equal(budget.declared, 0);
});

test('verifyMetaSignature validates HMAC-SHA256, rejects bad hex, and fails closed without secret', () => {
  const secret = 'my_app_secret';
  const body = Buffer.from('{"object":"page"}', 'utf8');
  const validSig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

  assert.equal(verifyMetaSignature(body, validSig, secret), true);
  assert.equal(verifyMetaSignature(body, 'sha256=deadbeef', secret), false);
  assert.equal(verifyMetaSignature(body, 'sha256=' + 'z'.repeat(64), secret), false);
  assert.equal(verifyMetaSignature(body, undefined, secret), false);
  assert.equal(verifyMetaSignature(body, validSig, ''), false);
});

test('sendSenderAction aborts when Meta Send API stalls past timeoutMs', async () => {
  await assert.rejects(
    () =>
      sendSenderAction({
        recipientId: 'u1',
        action: 'typing_on',
        pageAccessToken: 'tok',
        timeoutMs: 30,
        fetchImpl: (_url, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      }),
    /aborted/
  );
});

test('splitMessageForMessenger preserves Khmer grapheme clusters on hard split', () => {
  const short = 'សួស្តីបង! តើខ្ញុំអាចជួយអ្វីបានខ្លះ?';
  assert.deepEqual(splitMessageForMessenger(short, 100), [short]);

  const sentence = 'សូមអរគុណដែលបានទាក់ទងមកកាន់ហាងយើងខ្ញុំ។ ';
  const longText = sentence.repeat(12);
  const chunks = splitMessageForMessenger(longText, 120);
  assert.ok(chunks.length > 2);
  for (const c of chunks) {
    assert.ok(c.length <= 120);
  }
  assert.equal(chunks.join(' ').replace(/\s+/g, ' ').trim(), longText.replace(/\s+/g, ' ').trim());

  // Continuous Khmer word with subscript/vowel marks (no spaces or ។)
  const grapheme = 'ខ្ញុំ'; // 5 UTF-16 code units, 1 grapheme cluster
  const continuous = grapheme.repeat(10);
  const gChunks = splitMessageForMessenger(continuous, 12);
  assert.ok(gChunks.length > 1);
  // Every chunk must consist strictly of intact 'ខ្ញុំ' clusters
  for (const c of gChunks) {
    assert.equal(c.length % grapheme.length, 0);
    assert.equal(c, grapheme.repeat(c.length / grapheme.length));
  }
});

test('extractGeminiText skips thought parts and concatenates visible text', () => {
  const text = extractGeminiText({
    candidates: [
      {
        content: {
          parts: [
            { text: 'internal reasoning', thought: true },
            { text: 'សួស្តី! ' },
            { text: 'ខ្ញុំអាចជួយអ្នកបាន។' },
          ],
        },
      },
    ],
  });
  assert.equal(text, 'សួស្តី! ខ្ញុំអាចជួយអ្នកបាន។');
});

test('generateKhmerReply falls back on 404, caches 404 model, and sends inline audio', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.includes('primary-missing')) {
      return new Response('model not found', { status: 404 });
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'បាទ! ខ្ញុំស្តាប់ឮច្បាស់ហើយ។' }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const unavailableModels = new Map();
  const parts = buildUserParts({
    mediaItems: [{ kind: 'audio', mimeType: 'audio/m4a', buffer: Buffer.from('fake-audio') }],
  });
  const res = await generateKhmerReply({
    apiKey: 'test-key',
    model: 'primary-missing',
    fallbackModel: 'gemini-3.6-flash',
    systemPrompt: 'ឆ្លើយជាភាសាខ្មែរ',
    history: [
      { role: 'model', text: 'orphan model turn should be dropped' },
      { role: 'user', text: 'សួស្តី' },
      { role: 'model', text: 'បាទ សួស្តីបង!' },
      { role: 'user', text: 'trailing orphan user turn should be dropped' },
    ],
    userParts: parts,
    fetchImpl: fakeFetch,
    unavailableModels,
  });

  assert.equal(calls.length, 2);
  assert.equal(res.model, 'gemini-3.6-flash');
  assert.equal(res.text, 'បាទ! ខ្ញុំស្តាប់ឮច្បាស់ហើយ។');
  const contents = calls[1].body.contents;
  assert.equal(contents.length, 3);
  assert.equal(contents[0].role, 'user');
  assert.equal(contents[1].role, 'model');
  assert.equal(contents[2].role, 'user');
  const sentParts = contents[2].parts;
  assert.equal(sentParts[1].inlineData.mimeType, 'audio/m4a');
  assert.equal(sentParts[1].inlineData.data, Buffer.from('fake-audio').toString('base64'));

  // Second call skips cached 404 primary model directly (only 1 fetch call!)
  const res2 = await generateKhmerReply({
    apiKey: 'test-key',
    model: 'primary-missing',
    fallbackModel: 'gemini-3.6-flash',
    systemPrompt: 'ឆ្លើយជាភាសាខ្មែរ',
    userParts: [{ text: 'សួស្តី' }],
    fetchImpl: fakeFetch,
    unavailableModels,
  });
  assert.equal(calls.length, 3);
  assert.equal(res2.model, 'gemini-3.6-flash');
});

test('ConversationStore persists coalesced async history, trims turns, evicts LRU users, and deduplicates mids', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khmer-bot-'));
  const filePath = path.join(tmpDir, 'conv.json');

  try {
    const store = new ConversationStore({ filePath, maxTurns: 2, maxUsers: 2, maxSeenIds: 2, flushDelayMs: 50 });
    assert.equal(store.markIfNew('mid.1'), true);
    assert.equal(store.markIfNew('mid.1'), false);
    assert.equal(store.markIfNew('mid.2'), true);
    assert.equal(store.markIfNew('mid.3'), true);
    // mid.1 evicted by O(1) Set cap of 2
    assert.equal(store.markIfNew('mid.1'), true);

    store.appendTurn('u1', 'q1', 'a1');
    store.appendTurn('u1', 'q2', 'a2');
    store.appendTurn('u1', 'q3', 'a3');
    store.appendTurn('u2', 'hello', 'hi');
    // Touch u1 via getHistory so u2 becomes LRU, then adding u3 evicts u2
    assert.equal(store.getHistory('u1').length, 4);
    store.appendTurn('u3', 'new', 'welcome');
    assert.deepEqual(store.getHistory('u2'), []);

    await store.flush();

    const reloaded = new ConversationStore({ filePath, maxTurns: 2, maxUsers: 2 });
    assert.deepEqual(reloaded.getHistory('u1'), [
      { role: 'user', text: 'q2' },
      { role: 'model', text: 'a2' },
      { role: 'user', text: 'q3' },
      { role: 'model', text: 'a3' },
    ]);
    assert.deepEqual(reloaded.getHistory('u3'), [
      { role: 'user', text: 'new' },
      { role: 'model', text: 'welcome' },
    ]);

    reloaded.clear('u1');
    await reloaded.flush();
    assert.deepEqual(reloaded.getHistory('u1'), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SenderQueue serializes per sender, runs distinct senders concurrently, and enforces global pending cap', async () => {
  const queue = new SenderQueue({ maxConcurrency: 2, maxQueuePerSender: 2, maxTotalPending: 3 });
  const events = [];
  let inFlight = 0;
  let peakInFlight = 0;

  const run = (sender, label, ms) =>
    queue.enqueue(sender, async () => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      events.push(`start:${label}`);
      await delay(ms);
      events.push(`end:${label}`);
      inFlight--;
      return label;
    });

  const results = await Promise.all([
    run('A', 'A1', 40),
    run('A', 'A2', 15),
    run('B', 'B1', 25),
    run('C', 'C1', 15),
  ]);

  assert.deepEqual(results, ['A1', 'A2', 'B1', 'C1']);
  // Same sender A must never overlap: end:A1 before start:A2
  assert.ok(events.indexOf('end:A1') < events.indexOf('start:A2'));
  // Distinct senders run concurrently, bounded by maxConcurrency=2
  assert.equal(peakInFlight, 2);
  await queue.drain();
  assert.equal(queue.senderStates.size, 0);

  // Global pending cap bounds queued tasks across unlimited distinct senders
  const bounded = new SenderQueue({ maxConcurrency: 1, maxQueuePerSender: 5, maxTotalPending: 2 });
  let releaseFirst;
  const firstDone = bounded.enqueue('S1', () => new Promise((r) => { releaseFirst = r; }));
  const p2 = bounded.enqueue('S2', async () => 'ok2');
  const p3 = bounded.enqueue('S3', async () => 'ok3');
  assert.equal(bounded.pendingCount, 2);
  assert.equal(bounded.canAcceptBatch(['S4']), false);
  await assert.rejects(
    () => bounded.enqueue('S4', async () => 'overflow'),
    (err) => err.status === 503 && err.code === 'QUEUE_FULL'
  );
  releaseFirst('ok1');
  assert.deepEqual(await Promise.all([firstDone, p2, p3]), ['ok1', 'ok2', 'ok3']);
  await bounded.drain();
});

test('ConversationStore.flush rejects cleanly on persistent write failure instead of looping forever', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khmer-fail-'));
  // Make the target filePath a non-empty directory so atomic rename fails deterministically
  const targetDir = path.join(tmpDir, 'blocked-target');
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, 'keep.txt'), 'occupied', 'utf8');

  try {
    const store = new ConversationStore({ filePath: targetDir, maxTurns: 2, flushDelayMs: 5000 });
    store.appendTurn('u1', 'hi', 'hello');
    await assert.rejects(() => store.flush());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handleMessagingEvent overlaps indicators, downloads media in parallel, and enforces aggregate cap', async () => {
  const store = new ConversationStore({ maxTurns: 5 });
  const timeline = [];
  const sent = [];

  const config = {
    geminiApiKey: 'test',
    geminiModel: 'gemini-3.8-flash',
    geminiFallbackModel: 'gemini-3.6-flash',
    metaPageAccessToken: 'page-token',
    metaGraphVersion: 'v22.0',
    maxMediaBytes: 5 * 1024 * 1024,
  };

  const t0 = performance.now();
  const res = await handleMessagingEvent({
    event: {
      sender: { id: 'fast-user' },
      message: {
        mid: 'm-par',
        attachments: [
          { type: 'image', payload: { url: 'https://cdn.fbsbx.com/1.jpg' } },
          { type: 'image', payload: { url: 'https://cdn.fbsbx.com/2.jpg' } },
          { type: 'audio', payload: { url: 'https://cdn.fbsbx.com/3.mp4' } },
        ],
      },
    },
    config,
    systemPrompt: 'sys',
    store,
    deps: {
      sendSenderAction: async ({ action }) => {
        await delay(35);
        timeline.push(action);
      },
      downloadMedia: async (url, { kind }) => {
        await delay(40);
        return { buffer: Buffer.from(url), mimeType: kind === 'image' ? 'image/jpeg' : 'audio/m4a', bytes: url.length };
      },
      generateKhmerReply: async ({ userParts }) => {
        // Verify original attachment order is preserved (prompt + 3 attachments)
        assert.equal(userParts.length, 4);
        assert.equal(Buffer.from(userParts[1].inlineData.data, 'base64').toString(), 'https://cdn.fbsbx.com/1.jpg');
        assert.equal(Buffer.from(userParts[2].inlineData.data, 'base64').toString(), 'https://cdn.fbsbx.com/2.jpg');
        assert.equal(Buffer.from(userParts[3].inlineData.data, 'base64').toString(), 'https://cdn.fbsbx.com/3.mp4');
        await delay(50);
        return { text: 'ឆ្លើយរហ័ស!', model: 'gemini-3.8-flash' };
      },
      sendTextMessage: async ({ text }) => {
        timeline.push('send_text');
        sent.push(text);
      },
    },
  });
  const elapsed = performance.now() - t0;

  assert.equal(res.handled, true);
  assert.equal(sent[0], 'ឆ្លើយរហ័ស!');
  // Serial would be 35+35 + 40*3 + 50 = 240ms+; parallel should be ~90-150ms
  assert.ok(elapsed < 210, `Expected overlapped execution <210ms, got ${elapsed.toFixed(1)}ms`);
  // Typing indicator must always complete before final text message
  assert.deepEqual(timeline, ['mark_seen', 'typing_on', 'send_text']);
});

test('handleMessagingEvent handles Khmer voice note, echoes, duplicates, reset, and aggregate cap', async () => {
  const store = new ConversationStore({ maxTurns: 5 });
  const sent = [];
  const actions = [];

  const config = {
    geminiApiKey: 'test',
    geminiModel: 'gemini-3.8-flash',
    geminiFallbackModel: 'gemini-3.6-flash',
    metaPageAccessToken: 'page-token',
    metaGraphVersion: 'v22.0',
    maxMediaBytes: 5 * 1024 * 1024,
  };

  const deps = {
    sendSenderAction: async ({ action }) => actions.push(action),
    sendTextMessage: async ({ recipientId, text }) => sent.push({ recipientId, text }),
    downloadMedia: async () => ({ buffer: Buffer.from('khmer-voice'), mimeType: 'audio/m4a', bytes: 11 }),
    generateKhmerReply: async ({ userParts }) => {
      assert.ok(userParts.some((p) => p.inlineData?.mimeType === 'audio/m4a'));
      return { text: 'បាទ! ហាងយើងបើកម៉ោង 8 ព្រឹក ដល់ 8 ល្ងាច។', model: 'gemini-3.8-flash' };
    },
  };

  // Echo ignored
  const echoRes = await handleMessagingEvent({
    event: { sender: { id: 'page' }, message: { mid: 'm0', is_echo: true, text: 'hi' } },
    config,
    systemPrompt: 'sys',
    store,
    deps,
  });
  assert.equal(echoRes.handled, false);
  assert.equal(echoRes.reason, 'echo');

  // Voice note handled
  const voiceEvent = {
    sender: { id: 'user-1' },
    message: {
      mid: 'm1',
      attachments: [{ type: 'audio', payload: { url: 'https://cdn.fbsbx.com/voice.mp4' } }],
    },
  };
  const voiceRes = await handleMessagingEvent({ event: voiceEvent, config, systemPrompt: 'sys', store, deps });
  assert.equal(voiceRes.handled, true);
  assert.equal(sent.length, 1);
  assert.ok(actions.includes('typing_on'));
  assert.ok(store.getHistory('user-1')[0].text.includes('សំឡេង'));

  // Duplicate mid ignored
  const dupRes = await handleMessagingEvent({ event: voiceEvent, config, systemPrompt: 'sys', store, deps });
  assert.equal(dupRes.handled, false);
  assert.equal(dupRes.reason, 'duplicate');
  assert.equal(sent.length, 1);

  // Khmer reset command clears history
  const resetRes = await handleMessagingEvent({
    event: { sender: { id: 'user-1' }, message: { mid: 'm2', text: 'ចាប់ផ្តើមថ្មី' } },
    config,
    systemPrompt: 'sys',
    store,
    deps,
  });
  assert.equal(resetRes.reset, true);
  assert.deepEqual(store.getHistory('user-1'), []);

  // Failed media download replies with Khmer retry message instead of staying silent
  const failRes = await handleMessagingEvent({
    event: {
      sender: { id: 'user-2' },
      message: {
        mid: 'm3',
        attachments: [{ type: 'audio', payload: { url: 'https://cdn.fbsbx.com/expired.mp4' } }],
      },
    },
    config,
    systemPrompt: 'sys',
    store,
    deps: {
      ...deps,
      downloadMedia: async () => {
        throw new Error('Failed to download audio: HTTP 403');
      },
    },
  });
  assert.equal(failRes.handled, true);
  assert.equal(failRes.error, 'media_download_failed');
  assert.equal(sent[sent.length - 1].recipientId, 'user-2');

  // Aggregate media cap rejects multiple attachments whose combined size exceeds maxMediaBytes
  // and passes shared byteBudget + abort signal to concurrent downloads
  let sawSharedBudget = false;
  let sawAbortSignal = false;
  const aggRes = await handleMessagingEvent({
    event: {
      sender: { id: 'user-3' },
      message: {
        mid: 'm4',
        attachments: [
          { type: 'image', payload: { url: 'https://cdn.fbsbx.com/1.jpg' } },
          { type: 'image', payload: { url: 'https://cdn.fbsbx.com/2.jpg' } },
        ],
      },
    },
    config: { ...config, maxMediaBytes: 10 },
    systemPrompt: 'sys',
    store,
    deps: {
      ...deps,
      downloadMedia: async (_url, { byteBudget, signal }) => {
        if (byteBudget && byteBudget.limit === 10) sawSharedBudget = true;
        if (signal) sawAbortSignal = true;
        return { buffer: Buffer.alloc(6), mimeType: 'image/jpeg', bytes: 6 };
      },
    },
  });
  assert.equal(aggRes.handled, true);
  assert.equal(aggRes.error, 'media_too_large');
  assert.equal(sawSharedBudget, true);
  assert.equal(sawAbortSignal, true);
});

test('HTTP server verifies webhook, serializes per-sender events, enforces limits, and serves local test chat', async () => {
  const sent = [];
  const seenHistories = [];
  const store = new ConversationStore({ maxTurns: 5 });
  const config = {
    port: 0,
    geminiApiKey: 'test',
    geminiModel: 'gemini-3.8-flash',
    geminiFallbackModel: 'gemini-3.6-flash',
    metaVerifyToken: 'verify-secret',
    metaPageAccessToken: 'page-token',
    metaAppSecret: 'app-secret',
    strictSignature: true,
    metaGraphVersion: 'v22.0',
    maxHistoryTurns: 5,
    maxMediaBytes: 5 * 1024 * 1024,
    dataFile: null,
    systemPromptFile: path.resolve(process.cwd(), 'config/system-prompt.txt'),
    enablePlayground: true,
  };

  const server = createAppServer(config, {
    store,
    sendSenderAction: async () => {},
    sendTextMessage: async ({ text }) => sent.push(text),
    generateKhmerReply: async ({ history, userParts }) => {
      seenHistories.push(history.length);
      await delay(20);
      return { text: `ឆ្លើយ: ${userParts[0].text}`, model: 'mock' };
    },
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Health
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);

    // Webhook verification success & failure
    const okVerify = await fetch(`${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=verify-secret&hub.challenge=CHAL123`);
    assert.equal(okVerify.status, 200);
    assert.equal(await okVerify.text(), 'CHAL123');

    const badVerify = await fetch(`${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHAL123`);
    assert.equal(badVerify.status, 403);

    // Webhook POST rejects invalid signature
    const rawBody = JSON.stringify({
      object: 'page',
      entry: [
        {
          messaging: [
            { sender: { id: 'u9' }, message: { mid: 'm9-a', text: 'សួស្តី 1' } },
            { sender: { id: 'u9' }, message: { mid: 'm9-b', text: 'សួស្តី 2' } },
          ],
        },
      ],
    });
    const badPost = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=bad' },
      body: rawBody,
    });
    assert.equal(badPost.status, 403);

    // Webhook POST accepts valid signature and serializes both same-sender events in order
    const validSig = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(rawBody).digest('hex');
    const okPost = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': validSig },
      body: rawBody,
    });
    assert.equal(okPost.status, 200);
    assert.equal(await okPost.text(), 'EVENT_RECEIVED');

    await server.dispatcher.drain();
    assert.deepEqual(sent, ['ឆ្លើយ: សួស្តី 1', 'ឆ្លើយ: សួស្តី 2']);
    // Second message saw the first turn already saved in history!
    assert.deepEqual(seenHistories, [0, 2]);

    // Local test playground HTML + API
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('Noto Sans Khmer'));

    const chatRes = await fetch(`${baseUrl}/api/test-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderId: 'pg-user', text: 'សួស្តី' }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = await chatRes.json();
    assert.equal(chatData.reply, 'ឆ្លើយ: សួស្តី');

    const badMediaRes = await fetch(`${baseUrl}/api/test-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderId: 'pg-user',
        media: { kind: 'video', mimeType: 'video/mp4', data: Buffer.from('x').toString('base64') },
      }),
    });
    assert.equal(badMediaRes.status, 400);

    // Oversized Content-Length on /webhook is rejected early with 413
    const tooLargeRes = await new Promise((resolve, reject) => {
      import('node:http').then(({ default: http }) => {
        const req = http.request(
          `${baseUrl}/webhook`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(6 * 1024 * 1024),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        );
        req.on('error', reject);
        // Server rejects before full body is needed
        req.write('{');
      }, reject);
    });
    assert.equal(tooLargeRes, 413);
  } finally {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HTTP server applies 503 backpressure before acknowledging and drains cleanly on gracefulShutdown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khmer-shutdown-'));
  const dataFile = path.join(tmpDir, 'conv.json');
  let releaseWorker;
  let workerStarted;
  const workerStartedPromise = new Promise((r) => { workerStarted = r; });

  const config = {
    port: 0,
    geminiApiKey: 'test',
    geminiModel: 'gemini-3.8-flash',
    geminiFallbackModel: 'gemini-3.6-flash',
    metaVerifyToken: 'verify-secret',
    metaPageAccessToken: 'page-token',
    metaAppSecret: 'app-secret',
    strictSignature: true,
    metaGraphVersion: 'v22.0',
    maxHistoryTurns: 5,
    maxMediaBytes: 5 * 1024 * 1024,
    maxConcurrentEvents: 1,
    maxQueuePerSender: 1,
    maxPendingEvents: 1,
    dataFile,
    systemPromptFile: path.resolve(process.cwd(), 'config/system-prompt.txt'),
    enablePlayground: false,
  };

  const sent = [];
  const server = createAppServer(config, {
    sendSenderAction: async () => {},
    sendTextMessage: async ({ text }) => sent.push(text),
    generateKhmerReply: async ({ userParts }) => {
      workerStarted();
      await new Promise((r) => { releaseWorker = r; });
      return { text: `done:${userParts[0].text}`, model: 'mock' };
    },
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const sign = (body) =>
    'sha256=' + crypto.createHmac('sha256', 'app-secret').update(body).digest('hex');

  try {
    // 1. First webhook starts running (occupies the 1 concurrency slot)
    const body1 = JSON.stringify({
      object: 'page',
      entry: [{ messaging: [{ sender: { id: 's1' }, message: { mid: 'm1', text: 'first' } }] }],
    });
    const r1 = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body1) },
      body: body1,
    });
    assert.equal(r1.status, 200);
    await workerStartedPromise;

    // 2. Second webhook fills the 1 global pending slot
    const body2 = JSON.stringify({
      object: 'page',
      entry: [{ messaging: [{ sender: { id: 's2' }, message: { mid: 'm2', text: 'second' } }] }],
    });
    const r2 = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body2) },
      body: body2,
    });
    assert.equal(r2.status, 200);

    // 3. Third webhook is rejected with 503 BEFORE returning 200 so Meta retries
    const body3 = JSON.stringify({
      object: 'page',
      entry: [{ messaging: [{ sender: { id: 's3' }, message: { mid: 'm3', text: 'third' } }] }],
    });
    const r3 = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body3) },
      body: body3,
    });
    assert.equal(r3.status, 503);
    assert.equal(r3.headers.get('retry-after'), '5');

    // 4. Start gracefulShutdown while work is in flight; release workers so it drains & flushes cleanly
    const shutdownPromise = server.gracefulShutdown({ drainTimeoutMs: 2000 });
    releaseWorker();
    // Release second task once it enters generateKhmerReply
    await delay(20);
    releaseWorker();
    const outcome = await shutdownPromise;
    assert.equal(outcome.timedOut, false);
    assert.equal(outcome.flushError, null);
    assert.deepEqual(sent, ['done:first', 'done:second']);

    // Persisted file was flushed cleanly on shutdown
    const reloaded = new ConversationStore({ filePath: dataFile, maxTurns: 5 });
    assert.equal(reloaded.getHistory('s1').length, 2);
    assert.equal(reloaded.getHistory('s2').length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gracefulShutdown bounds a stalled store.flush() by the shutdown deadline', async () => {
  const stalledStore = {
    flush: () => new Promise(() => {}), // never resolves
  };
  const server = createAppServer(
    {
      port: 0,
      geminiApiKey: 'test',
      geminiModel: 'gemini-3.8-flash',
      metaVerifyToken: 'v',
      metaPageAccessToken: 't',
      strictSignature: false,
      maxHistoryTurns: 5,
      maxMediaBytes: 5 * 1024 * 1024,
      dataFile: null,
      systemPromptFile: path.resolve(process.cwd(), 'config/system-prompt.txt'),
      enablePlayground: false,
    },
    { store: stalledStore }
  );

  const t0 = performance.now();
  const outcome = await server.gracefulShutdown({ drainTimeoutMs: 60 });
  const elapsed = performance.now() - t0;

  assert.equal(outcome.timedOut, true);
  assert.ok(outcome.flushError instanceof Error);
  assert.match(outcome.flushError.message, /timed out/i);
  assert.ok(elapsed < 400, `Expected bounded shutdown, took ${elapsed.toFixed(1)}ms`);
});
