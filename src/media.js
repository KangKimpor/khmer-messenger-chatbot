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

/**
 * Normalizes audio MIME types returned by Meta Messenger CDN (which frequently
 * labels voice notes as `video/mp4`, `audio/mp4`, or `audio/x-m4a`) into MIME
 * types accepted by Gemini inlineData.
 */
export function detectAudioMimeType(contentType = '', url = '', buffer = null) {
  const cleanHeader = contentType.split(';')[0].trim().toLowerCase();

  if (buffer && buffer.length >= 12) {
    // RIFF....WAVE
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE') {
      return 'audio/wav';
    }
    // OggS
    if (buffer.subarray(0, 4).toString('ascii') === 'OggS') {
      return 'audio/ogg';
    }
    // fLaC
    if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') {
      return 'audio/flac';
    }
    // MP4 / M4A container ("ftyp" at offset 4)
    if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
      return 'audio/m4a';
    }
    // WebM / Matroska EBML header
    if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
      return 'audio/webm';
    }
    // MP3 ID3 tag or frame sync
    if (
      buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x16) !== 0x10)
    ) {
      // Distinguish ADTS AAC (layer bits == 00) from MP3
      if (buffer[0] === 0xff && (buffer[1] & 0x06) === 0x00 && buffer.subarray(0, 3).toString('ascii') !== 'ID3') {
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
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
      return 'image/webp';
    }
    if (buffer.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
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

/**
 * Downloads a remote media attachment from Messenger CDN into memory,
 * enforcing a max byte size and timeout.
 */
export async function downloadMedia(url, { kind = 'audio', maxBytes = 15 * 1024 * 1024, timeoutMs = 20000 } = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('Invalid media URL');
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error('Unsupported media URL protocol');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!response.ok) {
      throw new Error(`Failed to download ${kind}: HTTP ${response.status}`);
    }

    const declaredLen = Number.parseInt(response.headers.get('content-length') || '0', 10);
    if (declaredLen > maxBytes) {
      throw new Error(`${kind} attachment exceeds size limit (${declaredLen} > ${maxBytes} bytes)`);
    }

    const chunks = [];
    let total = 0;

    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`${kind} attachment exceeds size limit (>${maxBytes} bytes)`);
        }
        chunks.push(Buffer.from(value));
      }
    } else {
      const arr = await response.arrayBuffer();
      if (arr.byteLength > maxBytes) {
        throw new Error(`${kind} attachment exceeds size limit (${arr.byteLength} > ${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(arr));
    }

    const buffer = Buffer.concat(chunks);
    const contentType = response.headers.get('content-type') || '';
    const mimeType =
      kind === 'image'
        ? detectImageMimeType(contentType, url, buffer)
        : detectAudioMimeType(contentType, url, buffer);

    return { buffer, mimeType, bytes: buffer.length };
  } finally {
    clearTimeout(timer);
  }
}
