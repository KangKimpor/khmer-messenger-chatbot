import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadEnvFile, loadSystemPrompt } from './config.js';
import { buildUserParts, generateKhmerReply } from './gemini.js';
import { handleMessagingEvent } from './handler.js';
import { detectAudioMimeType, detectImageMimeType } from './media.js';
import { verifyMetaSignature } from './messenger.js';
import { renderPlaygroundHtml } from './playground.js';
import { ConversationStore } from './store.js';

function readRawBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

export function createAppServer(config, deps = {}) {
  const store = deps.store || new ConversationStore({
    filePath: config.dataFile,
    maxTurns: config.maxHistoryTurns,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // Health check (for Render / Koyeb / uptime monitors)
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        status: 'ok',
        model: config.geminiModel,
        geminiConfigured: Boolean(config.geminiApiKey),
        messengerConfigured: Boolean(config.metaPageAccessToken && config.metaVerifyToken),
      });
    }

    // Meta Webhook Verification Handshake
    if (req.method === 'GET' && pathname === '/webhook') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');

      if (!config.metaVerifyToken) {
        return sendText(res, 500, 'META_VERIFY_TOKEN is not configured');
      }
      if (mode === 'subscribe' && token === config.metaVerifyToken && challenge !== null) {
        console.log('[webhook] Meta verification succeeded');
        return sendText(res, 200, challenge);
      }
      return sendText(res, 403, 'Forbidden');
    }

    // Meta Incoming Webhook Events
    if (req.method === 'POST' && pathname === '/webhook') {
      let rawBody;
      try {
        rawBody = await readRawBody(req, 5 * 1024 * 1024);
      } catch {
        return sendText(res, 413, 'Payload too large');
      }

      if (config.strictSignature) {
        const sig = req.headers['x-hub-signature-256'];
        if (!verifyMetaSignature(rawBody, sig, config.metaAppSecret)) {
          console.warn('[webhook] Rejected invalid X-Hub-Signature-256');
          return sendText(res, 403, 'Invalid signature');
        }
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return sendText(res, 400, 'Invalid JSON');
      }

      if (payload?.object !== 'page') {
        return sendText(res, 404, 'Not a page event');
      }

      // Immediately acknowledge receipt so Meta does not retry.
      sendText(res, 200, 'EVENT_RECEIVED');

      const systemPrompt = loadSystemPrompt(config.systemPromptFile);
      const entries = Array.isArray(payload.entry) ? payload.entry : [];

      for (const entry of entries) {
        const messagingEvents = Array.isArray(entry.messaging) ? entry.messaging : [];
        for (const event of messagingEvents) {
          Promise.resolve(
            handleMessagingEvent({ event, config, systemPrompt, store, deps })
          ).catch((err) => {
            console.error('[webhook] Unhandled event error:', err);
          });
        }
      }
      return;
    }

    // Optional Browser Test Playground
    if (config.enablePlayground && req.method === 'GET' && pathname === '/') {
      return sendText(res, 200, renderPlaygroundHtml(), 'text/html; charset=utf-8');
    }

    if (config.enablePlayground && req.method === 'POST' && pathname === '/api/test-chat') {
      let rawBody;
      try {
        rawBody = await readRawBody(req, 25 * 1024 * 1024);
      } catch {
        return sendJson(res, 413, { error: 'File too large (max ~15MB)' });
      }

      let body;
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body' });
      }

      const senderId = String(body.senderId || 'local-playground-user');
      const text = String(body.text || '').trim();

      if (text.toLowerCase() === '/reset') {
        store.clear(senderId);
        return sendJson(res, 200, { reply: 'បានសម្អាតប្រវត្តិសន្ទនារួចរាល់!' });
      }

      const mediaItems = [];
      if (body.media?.data && body.media?.kind) {
        if (body.media.kind !== 'audio' && body.media.kind !== 'image') {
          return sendJson(res, 400, { error: 'Unsupported media kind (use audio or image)' });
        }
        const buffer = Buffer.from(body.media.data, 'base64');
        if (buffer.length > config.maxMediaBytes) {
          return sendJson(res, 413, { error: 'Media exceeds MAX_MEDIA_BYTES limit' });
        }
        const mimeType =
          body.media.kind === 'image'
            ? detectImageMimeType(body.media.mimeType || '', '', buffer)
            : detectAudioMimeType(body.media.mimeType || '', '', buffer);
        mediaItems.push({ kind: body.media.kind, mimeType, buffer });
      }

      if (!text && mediaItems.length === 0) {
        return sendJson(res, 400, { error: 'Please provide text or media' });
      }

      try {
        const systemPrompt = loadSystemPrompt(config.systemPromptFile);
        const history = store.getHistory(senderId);
        const userParts = buildUserParts({ text, mediaItems });
        const generateFn = deps.generateKhmerReply || generateKhmerReply;
        const result = await generateFn({
          apiKey: config.geminiApiKey,
          model: config.geminiModel,
          fallbackModel: config.geminiFallbackModel,
          systemPrompt,
          history,
          userParts,
        });

        const summary = mediaItems.length
          ? `[${mediaItems[0].kind === 'audio' ? 'Voice message' : 'Image'}] ${text}`.trim()
          : text;
        store.appendTurn(senderId, summary, result.text);
        return sendJson(res, 200, { reply: result.text, model: result.model });
      } catch (err) {
        return sendJson(res, err.status || 500, { error: err.message });
      }
    }

    // Default root info when playground is disabled
    if (req.method === 'GET' && pathname === '/') {
      return sendJson(res, 200, {
        service: 'khmer-messenger-chatbot',
        status: 'running',
        webhook: '/webhook',
        health: '/health',
      });
    }

    return sendText(res, 404, 'Not Found');
  });

  return server;
}

// Start server directly when run as entrypoint (`node src/server.js`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadEnvFile('.env');
  const config = loadConfig(process.env);
  if (config.isProduction && config.strictSignature && !config.metaAppSecret) {
    console.error('[fatal] META_APP_SECRET is required in production when webhook signature verification is enabled.');
    process.exit(1);
  }
  const server = createAppServer(config);

  server.listen(config.port, () => {
    console.log(`Khmer Messenger Chatbot listening on http://localhost:${config.port}`);
    console.log(`  - Webhook URL : http://localhost:${config.port}/webhook`);
    console.log(`  - Health check: http://localhost:${config.port}/health`);
    console.log(`  - Playground  : ${config.enablePlayground ? `http://localhost:${config.port}/` : 'disabled'}`);
    console.log(`  - Gemini model: ${config.geminiModel} (fallback: ${config.geminiFallbackModel || 'none'})`);
    if (!config.geminiApiKey) {
      console.warn('  [warn] GEMINI_API_KEY is missing. Copy .env.example to .env and add your free key.');
    }
    if (!config.metaPageAccessToken || !config.metaVerifyToken) {
      console.warn('  [warn] Meta credentials missing. You can still test in the local playground!');
    }
    if (!config.metaAppSecret) {
      console.warn('  [warn] META_APP_SECRET is missing — webhook signature verification is DISABLED (local dev only).');
    }
    if (config.isProduction && config.enablePlayground) {
      console.warn('  [warn] ENABLE_PLAYGROUND=true in production exposes /api/test-chat publicly.');
    }
  });
}
