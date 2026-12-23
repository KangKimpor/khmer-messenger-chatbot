import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { buildUserParts, extractGeminiText, generateKhmerReply } from '../src/gemini.js';
import { handleMessagingEvent } from '../src/handler.js';
import { detectAudioMimeType, detectImageMimeType, downloadMedia } from '../src/media.js';
import { splitMessageForMessenger, verifyMetaSignature } from '../src/messenger.js';
import { createAppServer } from '../src/server.js';
import { ConversationStore } from '../src/store.js';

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
  assert.equal(devCfg.strictSignature, false);

  const prodCfg = loadConfig({ NODE_ENV: 'production' });
  assert.equal(prodCfg.strictSignature, true);

  const prodOverrideCfg = loadConfig({ NODE_ENV: 'production', STRICT_SIGNATURE: 'false' });
  assert.equal(prodOverrideCfg.strictSignature, true);
});

test('downloadMedia blocks non-HTTPS, untrusted hosts, and unsafe redirects', async () => {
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
});

test('verifyMetaSignature validates HMAC-SHA256 and fails closed without secret', () => {
  const secret = 'my_app_secret';
  const body = Buffer.from('{"object":"page"}', 'utf8');
  const validSig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

  assert.equal(verifyMetaSignature(body, validSig, secret), true);
  assert.equal(verifyMetaSignature(body, 'sha256=deadbeef', secret), false);
  assert.equal(verifyMetaSignature(body, undefined, secret), false);
  assert.equal(verifyMetaSignature(body, validSig, ''), false);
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

test('generateKhmerReply falls back to secondary model on 404 and sends inline audio', async () => {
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
});

test('ConversationStore persists history, trims turns, and deduplicates mids', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khmer-bot-'));
  const filePath = path.join(tmpDir, 'conv.json');

  try {
    const store = new ConversationStore({ filePath, maxTurns: 2 });
    assert.equal(store.markIfNew('mid.1'), true);
    assert.equal(store.markIfNew('mid.1'), false);

    store.appendTurn('u1', 'q1', 'a1');
    store.appendTurn('u1', 'q2', 'a2');
    store.appendTurn('u1', 'q3', 'a3');

    const reloaded = new ConversationStore({ filePath, maxTurns: 2 });
    assert.deepEqual(reloaded.getHistory('u1'), [
      { role: 'user', text: 'q2' },
      { role: 'model', text: 'a2' },
      { role: 'user', text: 'q3' },
      { role: 'model', text: 'a3' },
    ]);

    reloaded.clear('u1');
    assert.deepEqual(reloaded.getHistory('u1'), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handleMessagingEvent handles Khmer voice note, echoes, duplicates, and Khmer reset', async () => {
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
  const seenMaxBytes = [];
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
      downloadMedia: async (_url, { maxBytes }) => {
        seenMaxBytes.push(maxBytes);
        return { buffer: Buffer.alloc(6), mimeType: 'image/jpeg', bytes: 6 };
      },
    },
  });
  assert.equal(aggRes.handled, true);
  assert.equal(aggRes.error, 'media_too_large');
  assert.deepEqual(seenMaxBytes, [10, 4]);
});

test('HTTP server verifies webhook, enforces signature, and serves local test chat', async () => {
  const sent = [];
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
    generateKhmerReply: async () => ({ text: 'សួស្តីបង! ឆ្លើយតបបានជោគជ័យ។', model: 'mock' }),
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
      entry: [{ messaging: [{ sender: { id: 'u9' }, message: { mid: 'm9', text: 'សួស្តី' } }] }],
    });
    const badPost = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=bad' },
      body: rawBody,
    });
    assert.equal(badPost.status, 403);

    // Webhook POST accepts valid signature and replies asynchronously
    const validSig = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(rawBody).digest('hex');
    const okPost = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': validSig },
      body: rawBody,
    });
    assert.equal(okPost.status, 200);
    assert.equal(await okPost.text(), 'EVENT_RECEIVED');

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent.length, 1);
    assert.equal(sent[0], 'សួស្តីបង! ឆ្លើយតបបានជោគជ័យ។');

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
    assert.equal(chatData.reply, 'សួស្តីបង! ឆ្លើយតបបានជោគជ័យ។');

    const badMediaRes = await fetch(`${baseUrl}/api/test-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderId: 'pg-user',
        media: { kind: 'video', mimeType: 'video/mp4', data: Buffer.from('x').toString('base64') },
      }),
    });
    assert.equal(badMediaRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
