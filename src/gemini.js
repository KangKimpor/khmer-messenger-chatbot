const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildModelsList(primary, fallback) {
  const models = [];
  if (primary) models.push(primary);
  if (fallback && fallback !== primary) models.push(fallback);
  return models;
}

/**
 * Extracts visible text reply from a Gemini generateContent JSON response.
 */
export function extractGeminiText(data) {
  const candidates = data?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return '';
  const parts = candidates[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';

  return parts
    .filter((p) => typeof p?.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('')
    .trim();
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

  const payload = {
    system_instruction: {
      parts: [{ text: systemPrompt }],
    },
    contents,
    generationConfig: {
      temperature,
      maxOutputTokens,
    },
  };

  const models = buildModelsList(model, fallbackModel);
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
          body: JSON.stringify(payload),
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

        // If model not found (404), immediately try fallback model.
        if (res.status === 404) {
          break;
        }
        // Retry once on transient 429 / 5xx before moving to fallback model.
        if (RETRYABLE_STATUSES.has(res.status) && attempt < maxAttempts) {
          await sleep(1200 * attempt);
          continue;
        }
        break;
      } catch (err) {
        lastError = err;
        if (err.name === 'AbortError' && attempt < maxAttempts) {
          await sleep(800);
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
  const hasAudio = mediaItems.some((m) => m.kind === 'audio');
  const hasImage = mediaItems.some((m) => m.kind === 'image');

  if (text && text.trim()) {
    parts.push({ text: text.trim() });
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
