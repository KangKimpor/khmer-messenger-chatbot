import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight zero-dependency conversation memory & webhook deduplication store.
 *
 * Performance characteristics:
 * - O(1) message ID deduplication using a Set + fixed-size ring buffer (zero
 *   iterator allocations and zero O(N) Array.shift copies).
 * - O(1) LRU eviction for bounded active-user memory (`maxUsers`).
 * - Non-blocking, coalesced, atomic async disk persistence with compact JSON,
 *   plus explicit `flush()` / `flushSync()` for graceful shutdown.
 */
export class ConversationStore {
  constructor({
    filePath = null,
    maxTurns = 10,
    maxSeenIds = 1000,
    maxUsers = 1000,
    flushDelayMs = 150,
  } = {}) {
    this.filePath = filePath;
    this.maxTurns = maxTurns;
    this.maxSeenIds = maxSeenIds;
    this.maxUsers = maxUsers;
    this.flushDelayMs = Math.max(0, flushDelayMs);

    this.conversations = new Map();
    this.seenSet = new Set();
    this.seenRing = maxSeenIds > 0 ? new Array(maxSeenIds) : [];
    this.seenCursor = 0;

    this._dirReady = false;
    this._dirty = false;
    this._flushTimer = null;
    this._writePromise = null;
    this._writeSeq = 0;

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
        const entries = Object.entries(parsed);
        const startIdx = this.maxUsers > 0 && entries.length > this.maxUsers
          ? entries.length - this.maxUsers
          : 0;
        for (let i = startIdx; i < entries.length; i++) {
          const [id, turns] = entries[i];
          if (Array.isArray(turns)) {
            this.conversations.set(id, turns.slice(-(this.maxTurns * 2)));
          }
        }
      }
      this._dirReady = true;
    } catch {
      // Start fresh if the file is unreadable or corrupt.
      this.conversations = new Map();
    }
  }

  _touch(senderId, list) {
    this.conversations.delete(senderId);
    this.conversations.set(senderId, list);
    while (this.maxUsers > 0 && this.conversations.size > this.maxUsers) {
      const oldestUser = this.conversations.keys().next().value;
      this.conversations.delete(oldestUser);
    }
  }

  _scheduleSave() {
    if (!this.filePath) return;
    this._dirty = true;

    if (this.flushDelayMs === 0) {
      void this._startFlush();
      return;
    }

    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      void this._startFlush();
    }, this.flushDelayMs);
    this._flushTimer.unref?.();
  }

  _startFlush() {
    if (!this.filePath || !this._dirty) {
      return this._writePromise || Promise.resolve({ ok: true });
    }
    if (this._writePromise) {
      return this._writePromise;
    }

    this._writePromise = (async () => {
      let tmpPath = null;
      try {
        if (!this._dirReady) {
          await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
          this._dirReady = true;
        }
        while (this._dirty) {
          this._dirty = false;
          const serialized = JSON.stringify(Object.fromEntries(this.conversations.entries()));
          tmpPath = `${this.filePath}.${process.pid}.${++this._writeSeq}.tmp`;
          await fs.promises.writeFile(tmpPath, serialized, 'utf8');
          await fs.promises.rename(tmpPath, this.filePath);
          tmpPath = null;
        }
        return { ok: true };
      } catch (err) {
        this._dirty = true;
        if (tmpPath) {
          await fs.promises.unlink(tmpPath).catch(() => {});
        }
        console.error('[store] Failed to save conversations:', err.message);
        return { ok: false, error: err };
      } finally {
        this._writePromise = null;
      }
    })();

    return this._writePromise;
  }

  /**
   * Immediately flushes any pending asynchronous writes to disk.
   * Rejects cleanly on persistent disk errors instead of retrying forever.
   */
  async flush() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    while (this._dirty || this._writePromise) {
      const result = this._writePromise
        ? await this._writePromise
        : await this._startFlush();
      if (result && !result.ok) {
        throw result.error;
      }
    }
  }

  /**
   * Synchronous flush fallback for emergency process shutdown.
   */
  flushSync() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (!this.filePath || !this._dirty) return;
    let tmpPath = null;
    try {
      if (!this._dirReady) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        this._dirReady = true;
      }
      this._dirty = false;
      const serialized = JSON.stringify(Object.fromEntries(this.conversations.entries()));
      tmpPath = `${this.filePath}.${process.pid}.sync.${++this._writeSeq}.tmp`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
      tmpPath = null;
    } catch (err) {
      this._dirty = true;
      if (tmpPath) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      console.error('[store] Failed to synchronously save conversations:', err.message);
    }
  }

  /**
   * Returns true if this message ID is new (and marks it seen), or false if
   * it was already processed.
   */
  markIfNew(messageId) {
    if (!messageId || this.maxSeenIds <= 0) return true;
    if (this.seenSet.has(messageId)) return false;

    const evicted = this.seenRing[this.seenCursor];
    if (evicted !== undefined) {
      this.seenSet.delete(evicted);
    }
    this.seenRing[this.seenCursor] = messageId;
    this.seenCursor = (this.seenCursor + 1) % this.maxSeenIds;
    this.seenSet.add(messageId);
    return true;
  }

  getHistory(senderId) {
    if (this.maxTurns <= 0) return [];
    const list = this.conversations.get(senderId);
    if (!Array.isArray(list)) return [];
    if (this.maxUsers > 0) {
      this._touch(senderId, list);
    }
    return list.slice(-(this.maxTurns * 2));
  }

  appendTurn(senderId, userText, modelText) {
    if (this.maxTurns <= 0) return;
    const list = this.conversations.get(senderId) || [];
    list.push({ role: 'user', text: userText });
    list.push({ role: 'model', text: modelText });
    const trimmed = list.length > this.maxTurns * 2 ? list.slice(-(this.maxTurns * 2)) : list;
    this._touch(senderId, trimmed);
    this._scheduleSave();
  }

  clear(senderId) {
    if (!this.conversations.delete(senderId)) return;
    this._scheduleSave();
  }
}
