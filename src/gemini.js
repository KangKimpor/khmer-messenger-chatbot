const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_MODEL_404_TTL_MS = 5 * 60 * 1000;
const defaultUnavailableModels = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clearModelAvailabilityCache() {
  defaultUnavailableModels.clear();
}

function buildModelsList(primary, fallback, unavailableModels, now) {
  const all = [];
  if (primary) all.push(primary);
  if (fallback && fallback !== primary) all.push(fallback);
  if (!unavailableModels || all.length <= 1) return all;

  const available = [];
  for (const name of all) {
    const expiresAt = unavailableModels.get(name);
    if (expiresAt !== undefined) {
      if (expiresAt > now) continue;
      unavailableModels.delete(name);
    }
    available.push(name);
  }
  return available.length > 0 ? available : all;
}

function computeRetryDelayMs(res, attempt, baseDelayMs) {
  const retryAfter = res?.headers?.get?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(3000, Math.round(seconds * 1000));
    }
  }
  const jitter = Math.floor(Math.random() * 150);
  return Math.min(3000, baseDelayMs * attempt + jitter);
}

/**
 * Extracts visible text reply from a Gemini generateContent JSON response.
 */
export function extractGeminiText(data) {
  const candidates = data?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return '';
  const parts = candidates[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';

  let result = '';
  for (const p of parts) {
    if (typeof p?.text === 'string' && !p.thought) {
      result += p.text;
    }
  }
  return result.trim();
}

/**
 * Calls Google Gemini REST API (`generateContent`) on the free tier.
 * Supports Khmer text, inline Khmer voice audio, and images in one unified call.
 */
export async function generateKhmerReply({
  apiKey,
  model = 'gemini-3.8-flash',
  fallbackModel = 'gemini-3.6-flash',
  systemPrompt,
  history = [],
  userParts = [],
  temperature = 0.7,
  maxOutputTokens = 1024,
  fetchImpl = fetch,
  timeoutMs = 30000,
  retryBaseDelayMs = 600,
  model404TtlMs = DEFAULT_MODEL_404_TTL_MS,
  unavailableModels = fetchImpl === fetch ? defaultUnavailableModels : null,
}) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  if (!Array.isArray(userParts) || userParts.length === 0) {
    throw new Error('No input parts provided to Gemini');
  }

  // Ensure history strictly alternates user/model turns and ends with model
  // so the appended current user message satisfies Gemini's turn ordering rule.
  const normalizedHistory = [];
  for (const turn of history) {
    const role = turn.role === 'model' ? 'model' : 'user';
    const text = typeof turn.text === 'string' ? turn.text : '';
    if (!text) continue;
    if (normalizedHistory.length === 0 && role !== 'user') continue;
    const prev = normalizedHistory[normalizedHistory.length - 1];
    if (prev && prev.role === role) {
      prev.parts[0].text += `\n${text}`;
      continue;
    }
    normalizedHistory.push({ role, parts: [{ text }] });
  }
  while (normalizedHistory.length > 0 && normalizedHistory[normalizedHistory.length - 1].role === 'user') {
    normalizedHistory.pop();
  }

  const contents = [
    ...normalizedHistory,
    {
      role: 'user',
      parts: userParts,
    },
  ];

  // Serialize the potentially multi-MB multimodal payload once across retries/fallbacks.
  const serializedPayload = JSON.stringify({
    system_instruction: {
      parts: [{ text: systemPrompt }],
    },
    contents,
    generationConfig: {
      temperature,
      maxOutputTokens,
    },
  });

  const now = Date.now();
  const models = buildModelsList(model, fallbackModel, unavailableModels, now);
  let lastError = null;

  for (const candidateModel of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      candidateModel
    )}:generateContent`;

    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: serializedPayload,
          signal: controller.signal,
        });

        if (res.ok) {
          const data = await res.json();
          const text = extractGeminiText(data);
          if (!text) {
            const blockReason = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason;
            throw new Error(`Gemini returned empty response (${blockReason || 'unknown'})`);
          }
          return { text, model: candidateModel };
        }

        const errText = await res.text().catch(() => '');
        const err = new Error(`Gemini API ${candidateModel} HTTP ${res.status}: ${errText.slice(0, 300)}`);
        err.status = res.status;
        lastError = err;

        // If model not found (404), cache unavailability and immediately try fallback model.
        if (res.status === 404) {
          if (unavailableModels && model404TtlMs > 0) {
            unavailableModels.set(candidateModel, Date.now() + model404TtlMs);
          }
          break;
        }
        // Retry once on transient 429 / 5xx before moving to fallback model.
        if (RETRYABLE_STATUSES.has(res.status) && attempt < maxAttempts) {
          await sleep(computeRetryDelayMs(res, attempt, retryBaseDelayMs));
          continue;
        }
        break;
      } catch (err) {
        lastError = err;
        if (err.name === 'AbortError' && attempt < maxAttempts) {
          await sleep(Math.min(1000, retryBaseDelayMs));
          continue;
        }
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  throw lastError || new Error('Gemini request failed');
}

/**
 * Helper to build multimodal Gemini user parts for Khmer text, audio, and images.
 */
export function buildUserParts({ text = '', mediaItems = [] }) {
  const parts = [];
  let hasAudio = false;
  let hasImage = false;
  for (const m of mediaItems) {
    if (m.kind === 'audio') hasAudio = true;
    else if (m.kind === 'image') hasImage = true;
  }

  const trimmed = text ? text.trim() : '';
  if (trimmed) {
    parts.push({ text: trimmed });
  } else if (hasAudio && hasImage) {
    parts.push({
      text: 'អតិថិជនបានផ្ញើសារជាសំឡេង និងរូបភាព។ សូមស្តាប់សំឡេង និងពិនិត្យរូបភាព រួចឆ្លើយតបជាភាសាខ្មែរគួរសម និងច្បាស់លាស់។',
    });
  } else if (hasAudio) {
    parts.push({
      text: 'អតិថិជនបានផ្ញើសារជាសំឡេងជាភាសាខ្មែរ។ សូមស្តាប់សំឡេងនេះឱ្យយល់ ហើយឆ្លើយតបជាអក្សរខ្មែរដោយផ្ទាល់ គួរសម និងងាយយល់។',
    });
  } else if (hasImage) {
    parts.push({
      text: 'អតិថិជនបានផ្ញើរូបភាពនេះ។ សូមពិនិត្យមើល ហើយឆ្លើយតបជាភាសាខ្មែរគួរសម។',
    });
  }

  for (const item of mediaItems) {
    parts.push({
      inlineData: {
        mimeType: item.mimeType,
        data: item.buffer.toString('base64'),
      },
    });
  }

  return parts;
}
