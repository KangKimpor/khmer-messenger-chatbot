import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSystemPromptLoader, loadConfig, loadEnvFile } from './config.js';
import { buildUserParts, generateKhmerReply } from './gemini.js';
import { handleMessagingEvent } from './handler.js';
import { detectAudioMimeType, detectImageMimeType } from './media.js';
import { verifyMetaSignature } from './messenger.js';
import { renderPlaygroundHtml } from './playground.js';
import { SenderQueue } from './queue.js';
import { ConversationStore } from './store.js';

const EVENT_RECEIVED_BUF = Buffer.from('EVENT_RECEIVED', 'utf8');
const FORBIDDEN_BUF = Buffer.from('Forbidden', 'utf8');
const NOT_FOUND_BUF = Buffer.from('Not Found', 'utf8');
const INVALID_SIG_BUF = Buffer.from('Invalid signature', 'utf8');
const INVALID_JSON_BUF = Buffer.from('Invalid JSON', 'utf8');
const NOT_PAGE_BUF = Buffer.from('Not a page event', 'utf8');
const PAYLOAD_TOO_LARGE_BUF = Buffer.from('Payload too large', 'utf8');
const SERVICE_UNAVAILABLE_BUF = Buffer.from('Service Unavailable', 'utf8');
const ROOT_JSON_BUF = Buffer.from(
  JSON.stringify({
    service: 'khmer-messenger-chatbot',
    status: 'running',
    webhook: '/webhook',
    health: '/health',
  }),
  'utf8'
);

function readRawBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number.parseInt(req.headers['content-length'] || '', 10);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      const err = new Error('Request body too large');
      err.code = 'BODY_TOO_LARGE';
      reject(err);
      return;
    }

    const chunks = [];
    let total = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      total += chunk.length;
      if (total > maxBytes) {
        rejected = true;
        const err = new Error('Request body too large');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      if (chunks.length === 0) return resolve(Buffer.alloc(0));
      if (chunks.length === 1) return resolve(chunks[0]);
      resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

function sendBuffer(res, statusCode, buf, contentType, extraHeaders = null) {
  const headers = {
    'Content-Type': contentType,
    'Content-Length': buf.length,
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(statusCode, headers);
  res.end(buf);
}

function sendJson(res, statusCode, payload, extraHeaders = null) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  sendBuffer(res, statusCode, buf, 'application/json; charset=utf-8', extraHeaders);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8', extraHeaders = null) {
  sendBuffer(res, statusCode, Buffer.from(text, 'utf8'), contentType, extraHeaders);
}

function raceWithTimeout(promise, ms) {
  if (ms <= 0) {
    promise.catch(() => {});
    return Promise.resolve({ timedOut: true, error: null });
  }
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    // Keep the deadline timer referenced so shutdown still resolves and logs
    // cleanly even after server.close() drops the last listener handle.
    timer = setTimeout(() => resolve({ timedOut: true, error: null }), ms);
  });
  return Promise.race([
    promise.then(
      () => ({ timedOut: false, error: null }),
      (error) => ({ timedOut: false, error })
    ),
    timeoutPromise,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function createAppServer(config, deps = {}) {
  const store = deps.store || new ConversationStore({
    filePath: config.dataFile,
    maxTurns: config.maxHistoryTurns,
    maxUsers: config.maxUsers ?? 1000,
  });
  const dispatcher = deps.dispatcher || new SenderQueue({
    maxConcurrency: config.maxConcurrentEvents ?? 16,
    maxQueuePerSender: config.maxQueuePerSender ?? 20,
    maxTotalPending: config.maxPendingEvents ?? 500,
  });
  const getSystemPrompt = deps.getSystemPrompt || createSystemPromptLoader(config.systemPromptFile);
  const playgroundHtmlBuf = config.enablePlayground
    ? Buffer.from(renderPlaygroundHtml(), 'utf8')
    : null;

  const healthJsonBuf = Buffer.from(
    JSON.stringify({
      status: 'ok',
      model: config.geminiModel,
      geminiConfigured: Boolean(config.geminiApiKey),
      messengerConfigured: Boolean(config.metaPageAccessToken && config.metaVerifyToken),
    }),
    'utf8'
  );

  let shuttingDown = false;
  let shutdownPromise = null;
  let inFlightAdmissions = 0;
  let admissionWaiters = [];

  const notifyAdmissionsIfIdle = () => {
    if (inFlightAdmissions === 0 && admissionWaiters.length > 0) {
      const waiters = admissionWaiters;
      admissionWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  const waitForAdmissions = () => {
    if (inFlightAdmissions === 0) return Promise.resolve();
    return new Promise((resolve) => {
      admissionWaiters.push(resolve);
    });
  };

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

    // Health check (for Render / Koyeb / uptime monitors)
    if (req.method === 'GET' && pathname === '/health') {
      return sendBuffer(res, 200, healthJsonBuf, 'application/json; charset=utf-8');
    }

    // Meta Webhook Verification Handshake
    if (req.method === 'GET' && pathname === '/webhook') {
      const searchParams = new URLSearchParams(qIdx === -1 ? '' : rawUrl.slice(qIdx + 1));
      const mode = searchParams.get('hub.mode');
      const token = searchParams.get('hub.verify_token');
      const challenge = searchParams.get('hub.challenge');

      if (!config.metaVerifyToken) {
        return sendText(res, 500, 'META_VERIFY_TOKEN is not configured');
      }
      if (mode === 'subscribe' && token === config.metaVerifyToken && challenge !== null) {
        console.log('[webhook] Meta verification succeeded');
        return sendText(res, 200, challenge);
      }
      return sendBuffer(res, 403, FORBIDDEN_BUF, 'text/plain; charset=utf-8');
    }

    // Meta Incoming Webhook Events
    if (req.method === 'POST' && pathname === '/webhook') {
      if (shuttingDown) {
        return sendBuffer(res, 503, SERVICE_UNAVAILABLE_BUF, 'text/plain; charset=utf-8', {
          'Retry-After': '5',
          Connection: 'close',
        });
      }

      inFlightAdmissions++;
      try {
        let rawBody;
        try {
          rawBody = await readRawBody(req, 5 * 1024 * 1024);
        } catch {
          return sendBuffer(res, 413, PAYLOAD_TOO_LARGE_BUF, 'text/plain; charset=utf-8', {
            Connection: 'close',
          });
        }

        if (shuttingDown) {
          return sendBuffer(res, 503, SERVICE_UNAVAILABLE_BUF, 'text/plain; charset=utf-8', {
            'Retry-After': '5',
            Connection: 'close',
          });
        }

        if (config.strictSignature) {
          const sig = req.headers['x-hub-signature-256'];
          if (!verifyMetaSignature(rawBody, sig, config.metaAppSecret)) {
            console.warn('[webhook] Rejected invalid X-Hub-Signature-256');
            return sendBuffer(res, 403, INVALID_SIG_BUF, 'text/plain; charset=utf-8');
          }
        }

        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return sendBuffer(res, 400, INVALID_JSON_BUF, 'text/plain; charset=utf-8');
        }

        if (payload?.object !== 'page') {
          return sendBuffer(res, 404, NOT_PAGE_BUF, 'text/plain; charset=utf-8');
        }

        const actionable = [];
        const entries = Array.isArray(payload.entry) ? payload.entry : [];
        for (const entry of entries) {
          const messagingEvents = Array.isArray(entry.messaging) ? entry.messaging : [];
          for (const event of messagingEvents) {
            const senderId = event?.sender?.id;
            if (!senderId || event?.message?.is_echo) continue;
            actionable.push({ senderId, event });
          }
        }

        // Apply atomic admission control BEFORE acknowledging 200 EVENT_RECEIVED so
        // Meta retries saturated deliveries instead of silently dropping messages.
        if (actionable.length > 0 && !dispatcher.canAcceptBatch(actionable.map((a) => a.senderId))) {
          console.warn(
            `[webhook] Queue saturated (pending=${dispatcher.pendingCount}, active=${dispatcher.activeCount}); returning 503 for Meta retry`
          );
          return sendBuffer(res, 503, SERVICE_UNAVAILABLE_BUF, 'text/plain; charset=utf-8', {
            'Retry-After': '5',
          });
        }

        // Enqueue synchronously before sending 200 so slots are reserved atomically.
        for (const { senderId, event } of actionable) {
          dispatcher
            .enqueue(senderId, async () => {
              const systemPrompt = await getSystemPrompt();
              return handleMessagingEvent({ event, config, systemPrompt, store, deps });
            })
            .catch((err) => {
              console.error('[webhook] Unhandled event error:', err);
            });
        }

        // Immediately acknowledge receipt so Meta does not retry.
        sendBuffer(res, 200, EVENT_RECEIVED_BUF, 'text/plain; charset=utf-8');
        return;
      } finally {
        inFlightAdmissions--;
        notifyAdmissionsIfIdle();
      }
    }

    // Optional Browser Test Playground
    if (config.enablePlayground && req.method === 'GET' && pathname === '/') {
      return sendBuffer(res, 200, playgroundHtmlBuf, 'text/html; charset=utf-8');
    }

    if (config.enablePlayground && req.method === 'POST' && pathname === '/api/test-chat') {
      if (shuttingDown) {
        return sendJson(res, 503, { error: 'Server is shutting down' }, { Connection: 'close' });
      }

      let taskPromise;
      let isReset = false;

      inFlightAdmissions++;
      try {
        let rawBody;
        try {
          rawBody = await readRawBody(req, 25 * 1024 * 1024);
        } catch {
          return sendJson(res, 413, { error: 'File too large (max ~15MB)' }, { Connection: 'close' });
        }

        if (shuttingDown) {
          return sendJson(res, 503, { error: 'Server is shutting down' }, { Connection: 'close' });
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
          isReset = true;
          taskPromise = dispatcher.enqueue(senderId, () => {
            store.clear(senderId);
            return { reply: 'បានសម្អាតប្រវត្តិសន្ទនារួចរាល់!' };
          });
        } else {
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

          taskPromise = dispatcher.enqueue(senderId, async () => {
            const systemPrompt = await getSystemPrompt();
            const history = store.getHistory(senderId);
            const userParts = buildUserParts({ text, mediaItems });
            const generateFn = deps.generateKhmerReply || generateKhmerReply;
            const generated = await generateFn({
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
            store.appendTurn(senderId, summary, generated.text);
            return generated;
          });
        }
      } finally {
        inFlightAdmissions--;
        notifyAdmissionsIfIdle();
      }

      try {
        const result = await taskPromise;
        if (isReset) {
          return sendJson(res, 200, result);
        }
        return sendJson(res, 200, { reply: result.text, model: result.model });
      } catch (err) {
        return sendJson(res, err.status || 500, { error: err.message });
      }
    }

    // Default root info when playground is disabled
    if (req.method === 'GET' && pathname === '/') {
      return sendBuffer(res, 200, ROOT_JSON_BUF, 'application/json; charset=utf-8');
    }

    return sendBuffer(res, 404, NOT_FOUND_BUF, 'text/plain; charset=utf-8');
  });

  // Tune HTTP keep-alive timeouts for reverse proxies (Render / Cloudflare).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.store = store;
  server.dispatcher = dispatcher;

  /**
   * Stops accepting new work (returning 503 so Meta retries), waits for in-flight
   * HTTP admissions to finish enqueueing, drains queued/active events, and flushes
   * conversation state to disk — all strictly bounded by `drainTimeoutMs`.
   */
  server.gracefulShutdown = ({ drainTimeoutMs = 30_000, flushTimeoutMs = 5_000 } = {}) => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;

    shutdownPromise = (async () => {
      const totalDeadline = Date.now() + drainTimeoutMs;
      const flushReserve = Math.min(flushTimeoutMs, Math.floor(drainTimeoutMs / 5));
      const drainDeadline = totalDeadline - flushReserve;

      const closePromise = new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
      server.closeIdleConnections?.();

      let timedOut = false;
      const admissionsRes = await raceWithTimeout(
        waitForAdmissions(),
        Math.max(0, drainDeadline - Date.now())
      );
      if (admissionsRes.timedOut) {
        timedOut = true;
      } else {
        const drainRes = await raceWithTimeout(
          dispatcher.drain(),
          Math.max(0, drainDeadline - Date.now())
        );
        if (drainRes.timedOut) {
          timedOut = true;
        }
      }

      if (timedOut) {
        console.warn(
          `[server] Shutdown drain timed out after ${drainTimeoutMs}ms ` +
            `(inFlightAdmissions=${inFlightAdmissions}, active=${dispatcher.activeCount}, ` +
            `pending=${dispatcher.pendingCount}); unfinished work will be dropped.`
        );
      }

      let flushError = null;
      const flushRemainingMs = Math.max(0, totalDeadline - Date.now());
      const flushRes = await raceWithTimeout(store.flush(), flushRemainingMs);
      if (flushRes.timedOut) {
        timedOut = true;
        flushError = new Error(`Shutdown store flush timed out after ${flushRemainingMs}ms`);
        console.error('[server] Error during shutdown flush:', flushError.message);
      } else if (flushRes.error) {
        flushError = flushRes.error;
        console.error('[server] Error during shutdown flush:', flushError.message);
      }

      server.closeIdleConnections?.();
      await raceWithTimeout(closePromise, Math.min(1000, Math.max(50, totalDeadline - Date.now())));

      return {
        timedOut,
        flushError,
        remainingAdmissions: inFlightAdmissions,
        remainingActive: dispatcher.activeCount,
        remainingPending: dispatcher.pendingCount,
      };
    })();

    return shutdownPromise;
  };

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

  const handleSignal = async (signal) => {
    console.log(`[server] Received ${signal}, shutting down gracefully...`);
    const outcome = await server.gracefulShutdown({ drainTimeoutMs: 30_000 });
    process.exit(outcome.timedOut || outcome.flushError ? 1 : 0);
  };

  process.on('SIGTERM', () => void handleSignal('SIGTERM'));
  process.on('SIGINT', () => void handleSignal('SIGINT'));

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
