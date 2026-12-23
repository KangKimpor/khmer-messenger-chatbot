import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight zero-dependency conversation memory & webhook deduplication store.
 * Persists recent turns per Facebook PSID in a local JSON file.
 */
export class ConversationStore {
  constructor({ filePath = null, maxTurns = 10, maxSeenIds = 1000 } = {}) {
    this.filePath = filePath;
    this.maxTurns = maxTurns;
    this.maxSeenIds = maxSeenIds;
    this.conversations = new Map();
    this.seenMessageIds = [];
    this.seenSet = new Set();

    if (this.filePath) {
      this._load();
    }
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [id, turns] of Object.entries(parsed)) {
          if (Array.isArray(turns)) {
            this.conversations.set(id, turns.slice(-(this.maxTurns * 2)));
          }
        }
      }
    } catch {
      // Start fresh if the file is unreadable or corrupt.
      this.conversations = new Map();
    }
  }

  _save() {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const obj = Object.fromEntries(this.conversations.entries());
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      console.error('[store] Failed to save conversations:', err.message);
    }
  }

  /**
   * Returns true if this message ID was already processed, otherwise marks it seen.
   */
  markIfNew(messageId) {
    if (!messageId) return true;
    if (this.seenSet.has(messageId)) return false;

    this.seenSet.add(messageId);
    this.seenMessageIds.push(messageId);
    if (this.seenMessageIds.length > this.maxSeenIds) {
      const oldest = this.seenMessageIds.shift();
      this.seenSet.delete(oldest);
    }
    return true;
  }

  getHistory(senderId) {
    if (this.maxTurns <= 0) return [];
    const list = this.conversations.get(senderId);
    return Array.isArray(list) ? list.slice(-(this.maxTurns * 2)) : [];
  }

  appendTurn(senderId, userText, modelText) {
    if (this.maxTurns <= 0) return;
    const list = this.conversations.get(senderId) || [];
    list.push({ role: 'user', text: userText });
    list.push({ role: 'model', text: modelText });
    const trimmed = list.slice(-(this.maxTurns * 2));
    this.conversations.set(senderId, trimmed);
    this._save();
  }

  clear(senderId) {
    this.conversations.delete(senderId);
    this._save();
  }
}
