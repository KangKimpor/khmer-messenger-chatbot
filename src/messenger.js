import crypto from 'node:crypto';

const MESSENGER_TEXT_LIMIT = 1900; // Meta limit is 2000 UTF-16 code units; keep safe margin.
const graphemeSegmenter = new Intl.Segmenter('km', { granularity: 'grapheme' });
const HEX_64_RE = /^[0-9a-f]{64}$/i;

/**
 * Verifies Meta's X-Hub-Signature-256 header against the raw request body Buffer.
 * Always fails closed when appSecret or signatureHeader is missing.
 */
export function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;

  const providedHex = signatureHeader.slice('sha256='.length).trim();
  if (!HEX_64_RE.test(providedHex)) return false;

  const expectedBuf = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  const providedBuf = Buffer.from(providedHex, 'hex');
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Splits long text into chunks safe for Facebook Messenger Send API without
 * breaking lines, Khmer grapheme clusters, or UTF-16 surrogate pairs.
 */
export function splitMessageForMessenger(text, maxLen = MESSENGER_TEXT_LIMIT) {
  const cleaned = (text || '').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLen) return [cleaned];

  const chunks = [];
  let remaining = cleaned;

  while (remaining.length > maxLen) {
    // Prefer splitting on paragraph, newline, Khmer khan/period, or space.
    let splitAt = -1;
    const window = remaining.slice(0, maxLen);

    for (const sep of ['\n\n', '\n', '។', '. ', ' ']) {
      const idx = window.lastIndexOf(sep);
      if (idx > Math.floor(maxLen * 0.4)) {
        splitAt = idx + sep.length;
        break;
      }
    }

    if (splitAt === -1) {
      // Split on grapheme cluster boundaries so Khmer base consonants stay attached
      // to their subscripts/combining marks and emoji ZWJ sequences remain intact.
      let len = 0;
      for (const { segment } of graphemeSegmenter.segment(remaining)) {
        if (len + segment.length > maxLen) break;
        len += segment.length;
      }
      splitAt = len > 0 ? len : maxLen;
    }

    const part = remaining.slice(0, splitAt).trim();
    if (part) chunks.push(part);
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

async function callSendApi({
  pageAccessToken,
  graphVersion = 'v22.0',
  body,
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  if (!pageAccessToken) {
    throw new Error('META_PAGE_ACCESS_TOKEN is not configured');
  }

  const url = `https://graph.facebook.com/${encodeURIComponent(graphVersion)}/me/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pageAccessToken}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Meta Send API HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    return res.json().catch(() => ({}));
  } finally {
    clearTimeout(timer);
  }
}

export async function sendSenderAction({
  recipientId,
  action,
  pageAccessToken,
  graphVersion = 'v22.0',
  fetchImpl = fetch,
  timeoutMs = 5000,
}) {
  return callSendApi({
    pageAccessToken,
    graphVersion,
    fetchImpl,
    timeoutMs,
    body: {
      recipient: { id: recipientId },
      sender_action: action,
    },
  });
}

export async function sendTextMessage({
  recipientId,
  text,
  pageAccessToken,
  graphVersion = 'v22.0',
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  const chunks = splitMessageForMessenger(text);
  const results = [];
  for (const chunk of chunks) {
    const res = await callSendApi({
      pageAccessToken,
      graphVersion,
      fetchImpl,
      timeoutMs,
      body: {
        recipient: { id: recipientId },
        messaging_type: 'RESPONSE',
        message: { text: chunk },
      },
    });
    results.push(res);
  }
  return results;
}
