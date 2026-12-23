const SUPPORTED_AUDIO_MIMES = new Set([
  'audio/wav',
  'audio/mp3',
  'audio/aiff',
  'audio/aac',
  'audio/ogg',
  'audio/flac',
  'audio/mpeg',
  'audio/m4a',
  'audio/l16',
  'audio/opus',
  'audio/webm',
]);

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/gif',
]);

function matchesBytes(buf, offset, b0, b1, b2, b3) {
  return buf[offset] === b0 && buf[offset + 1] === b1 && buf[offset + 2] === b2 && buf[offset + 3] === b3;
}

/**
 * Normalizes audio MIME types returned by Meta Messenger CDN (which frequently
 * labels voice notes as `video/mp4`, `audio/mp4`, or `audio/x-m4a`) into MIME
 * types accepted by Gemini inlineData.
 */
export function detectAudioMimeType(contentType = '', url = '', buffer = null) {
  const cleanHeader = contentType.split(';')[0].trim().toLowerCase();

  if (buffer && buffer.length >= 12) {
    // RIFF....WAVE
    if (matchesBytes(buffer, 0, 0x52, 0x49, 0x46, 0x46) && matchesBytes(buffer, 8, 0x57, 0x41, 0x56, 0x45)) {
      return 'audio/wav';
    }
    // OggS
    if (matchesBytes(buffer, 0, 0x4f, 0x67, 0x67, 0x53)) {
      return 'audio/ogg';
    }
    // fLaC
    if (matchesBytes(buffer, 0, 0x66, 0x4c, 0x61, 0x43)) {
      return 'audio/flac';
    }
    // MP4 / M4A container ("ftyp" at offset 4)
    if (matchesBytes(buffer, 4, 0x66, 0x74, 0x79, 0x70)) {
      return 'audio/m4a';
    }
    // WebM / Matroska EBML header
    if (matchesBytes(buffer, 0, 0x1a, 0x45, 0xdf, 0xa3)) {
      return 'audio/webm';
    }
    // MP3 ID3 tag or frame sync
    const isId3 = buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33;
    if (isId3 || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x16) !== 0x10)) {
      // Distinguish ADTS AAC (layer bits == 00) from MP3
      if (!isId3 && buffer[0] === 0xff && (buffer[1] & 0x06) === 0x00) {
        return 'audio/aac';
      }
      return 'audio/mp3';
    }
  }

  if (SUPPORTED_AUDIO_MIMES.has(cleanHeader)) {
    return cleanHeader;
  }

  if (
    cleanHeader === 'audio/mp4' ||
    cleanHeader === 'video/mp4' ||
    cleanHeader === 'audio/x-m4a' ||
    cleanHeader === 'audio/mp4a-latm'
  ) {
    return 'audio/m4a';
  }
  if (cleanHeader === 'audio/x-wav' || cleanHeader === 'audio/wave') {
    return 'audio/wav';
  }
  if (cleanHeader === 'audio/x-aac') {
    return 'audio/aac';
  }
  if (cleanHeader === 'video/webm') {
    return 'audio/webm';
  }

  const lowerUrl = url.split('?')[0].toLowerCase();
  if (lowerUrl.endsWith('.ogg') || lowerUrl.endsWith('.oga')) return 'audio/ogg';
  if (lowerUrl.endsWith('.wav')) return 'audio/wav';
  if (lowerUrl.endsWith('.mp3')) return 'audio/mp3';
  if (lowerUrl.endsWith('.aac')) return 'audio/aac';
  if (lowerUrl.endsWith('.webm')) return 'audio/webm';
  if (lowerUrl.endsWith('.flac')) return 'audio/flac';
  if (lowerUrl.endsWith('.m4a') || lowerUrl.endsWith('.mp4')) return 'audio/m4a';

  return 'audio/m4a';
}

export function detectImageMimeType(contentType = '', url = '', buffer = null) {
  const cleanHeader = contentType.split(';')[0].trim().toLowerCase();

  if (buffer && buffer.length >= 12) {
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (matchesBytes(buffer, 0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
    if (matchesBytes(buffer, 0, 0x52, 0x49, 0x46, 0x46) && matchesBytes(buffer, 8, 0x57, 0x45, 0x42, 0x50)) {
      return 'image/webp';
    }
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif';
  }

  if (SUPPORTED_IMAGE_MIMES.has(cleanHeader)) return cleanHeader;
  if (cleanHeader === 'image/jpg') return 'image/jpeg';

  const lowerUrl = url.split('?')[0].toLowerCase();
  if (lowerUrl.endsWith('.png')) return 'image/png';
  if (lowerUrl.endsWith('.webp')) return 'image/webp';
  if (lowerUrl.endsWith('.gif')) return 'image/gif';
  if (lowerUrl.endsWith('.heic')) return 'image/heic';
  return 'image/jpeg';
}

const DEFAULT_ALLOWED_MEDIA_HOSTS = [
  'fbsbx.com',
  'fbcdn.net',
  'facebook.com',
  'messenger.com',
];

function isHostAllowed(hostname, allowedHosts) {
  const host = hostname.toLowerCase();
  return allowedHosts.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function validateMediaUrl(url, { allowHttp = false, allowedHosts = DEFAULT_ALLOWED_MEDIA_HOSTS } = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('Invalid media URL');
  }
  if (parsedUrl.protocol !== 'https:' && !(allowHttp && parsedUrl.protocol === 'http:')) {
    throw new Error('Unsupported media URL protocol');
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0 && !isHostAllowed(parsedUrl.hostname, allowedHosts)) {
    throw new Error(`Untrusted media host: ${parsedUrl.hostname}`);
  }
  return parsedUrl;
}

function toBuffer(chunks, total) {
  if (chunks.length === 0) return Buffer.alloc(0);
  if (chunks.length === 1) {
    const only = chunks[0];
    if (Buffer.isBuffer(only)) return only;
    // Avoid pinning a large shared backing ArrayBuffer for a tiny slice.
    if (only.buffer.byteLength <= only.byteLength * 2) {
      return Buffer.from(only.buffer, only.byteOffset, only.byteLength);
    }
  }
  return Buffer.concat(chunks, total);
}

/**
 * Downloads a remote media attachment from trusted Meta CDN hosts into memory,
 * enforcing HTTPS, redirect host validation, per-item & aggregate byte limits,
 * connection reuse (body cancellation on error/redirect), and timeouts.
 */
export async function downloadMedia(
  url,
  {
    kind = 'audio',
    maxBytes = 12 * 1024 * 1024,
    byteBudget = null,
    signal = null,
    timeoutMs = 20000,
    maxRedirects = 3,
    allowHttp = false,
    allowedHosts = DEFAULT_ALLOWED_MEDIA_HOSTS,
    fetchImpl = fetch,
  } = {}
) {
  let currentUrl = validateMediaUrl(url, { allowHttp, allowedHosts }).href;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let addedDeclared = 0;
  let addedUsed = 0;

  try {
    let response;
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      response = await fetchImpl(currentUrl, { signal: requestSignal, redirect: 'manual' });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel?.().catch(() => {});
        if (!location) {
          throw new Error(`Redirect missing location header for ${kind}`);
        }
        if (redirects === maxRedirects) {
          throw new Error(`Too many redirects downloading ${kind}`);
        }
        const nextUrl = new URL(location, currentUrl).href;
        currentUrl = validateMediaUrl(nextUrl, { allowHttp, allowedHosts }).href;
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      await response?.body?.cancel?.().catch(() => {});
      throw new Error(`Failed to download ${kind}: HTTP ${response?.status ?? 'unknown'}`);
    }

    const declaredLen = Number.parseInt(response.headers.get('content-length') || '0', 10);
    if (declaredLen > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`${kind} attachment exceeds size limit (${declaredLen} > ${maxBytes} bytes)`);
    }
    if (byteBudget && declaredLen > 0) {
      byteBudget.declared = (byteBudget.declared || 0) + declaredLen;
      addedDeclared = declaredLen;
      if (byteBudget.declared > byteBudget.limit) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`${kind} attachment exceeds size limit (${byteBudget.declared} > ${byteBudget.limit} bytes)`);
      }
    }

    const chunks = [];
    let total = 0;

    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const chunkLen = value.byteLength;
          total += chunkLen;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`${kind} attachment exceeds size limit (>${maxBytes} bytes)`);
          }
          if (byteBudget) {
            byteBudget.used += chunkLen;
            addedUsed += chunkLen;
            if (byteBudget.used > byteBudget.limit) {
              await reader.cancel().catch(() => {});
              throw new Error(`${kind} attachment exceeds size limit (>${byteBudget.limit} bytes)`);
            }
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock?.();
      }
    } else {
      const arr = await response.arrayBuffer();
      total = arr.byteLength;
      if (total > maxBytes) {
        throw new Error(`${kind} attachment exceeds size limit (${total} > ${maxBytes} bytes)`);
      }
      if (byteBudget) {
        byteBudget.used += total;
        addedUsed += total;
        if (byteBudget.used > byteBudget.limit) {
          throw new Error(`${kind} attachment exceeds size limit (${byteBudget.used} > ${byteBudget.limit} bytes)`);
        }
      }
      chunks.push(Buffer.from(arr));
    }

    const buffer = toBuffer(chunks, total);
    const contentType = response.headers.get('content-type') || '';
    const mimeType =
      kind === 'image'
        ? detectImageMimeType(contentType, url, buffer)
        : detectAudioMimeType(contentType, url, buffer);

    return { buffer, mimeType, bytes: buffer.length };
  } catch (err) {
    if (byteBudget) {
      byteBudget.declared = Math.max(0, (byteBudget.declared || 0) - addedDeclared);
      byteBudget.used = Math.max(0, byteBudget.used - addedUsed);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
