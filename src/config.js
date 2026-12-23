import fs from 'node:fs';
import path from 'node:path';

/**
 * Tiny zero-dependency .env file loader.
 * Does not override environment variables that are already set.
 */
export function loadEnvFile(filePath = '.env') {
  const absPath = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(absPath)) return;

  const content = fs.readFileSync(absPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!key || key in process.env) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

export function loadConfig(env = process.env) {
  const port = Number.parseInt(env.PORT || '3000', 10);
  const maxHistoryTurns = Number.parseInt(env.MAX_HISTORY_TURNS || '10', 10);
  const maxMediaBytes = Number.parseInt(env.MAX_MEDIA_BYTES || String(12 * 1024 * 1024), 10);
  const metaAppSecret = (env.META_APP_SECRET || '').trim();
  const isProduction = env.NODE_ENV === 'production';
  const strictSignature =
    isProduction ||
    env.STRICT_SIGNATURE === 'true' ||
    (env.STRICT_SIGNATURE !== 'false' && Boolean(metaAppSecret));

  return {
    port: Number.isFinite(port) && port > 0 ? port : 3000,
    isProduction,
    geminiApiKey: (env.GEMINI_API_KEY || '').trim(),
    geminiModel: (env.GEMINI_MODEL || 'gemini-3.8-flash').trim(),
    geminiFallbackModel: (env.GEMINI_FALLBACK_MODEL || 'gemini-3.6-flash').trim(),
    metaVerifyToken: (env.META_VERIFY_TOKEN || '').trim(),
    metaPageAccessToken: (env.META_PAGE_ACCESS_TOKEN || '').trim(),
    metaAppSecret,
    strictSignature,
    metaGraphVersion: (env.META_GRAPH_VERSION || 'v22.0').trim(),
    maxHistoryTurns: Number.isFinite(maxHistoryTurns) && maxHistoryTurns >= 0 ? maxHistoryTurns : 10,
    maxMediaBytes: Number.isFinite(maxMediaBytes) && maxMediaBytes > 0 ? maxMediaBytes : 12 * 1024 * 1024,
    dataFile: path.resolve(process.cwd(), env.DATA_FILE || 'data/conversations.json'),
    systemPromptFile: path.resolve(process.cwd(), env.SYSTEM_PROMPT_FILE || 'config/system-prompt.txt'),
    enablePlayground: env.ENABLE_PLAYGROUND === 'true',
  };
}

const DEFAULT_SYSTEM_PROMPT = `អ្នកគឺជាជំនួយការឆាតប៊ត (Chatbot) ប្រចាំ Facebook Page ដែលមានភាពរួសរាយរាក់ទាក់ គួរសម និងឆ្លើយតបជាភាសាខ្មែរធម្មជាតិ។
ប្រសិនបើអតិថិជនផ្ញើសារជាសំឡេង សូមស្តាប់ឱ្យយល់ ហើយឆ្លើយតបជាអក្សរខ្មែរដោយផ្ទាល់។`;

export function loadSystemPrompt(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8').trim();
    return text || DEFAULT_SYSTEM_PROMPT;
  } catch {
    return DEFAULT_SYSTEM_PROMPT;
  }
}
