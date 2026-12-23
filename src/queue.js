/**
 * Fair per-sender serial queue with both per-sender and global pending bounds,
 * plus a global active concurrency cap.
 *
 * - Events for the same sender run strictly in FIFO order (preserving history
 *   consistency and reply ordering).
 * - Events for different senders run concurrently up to `maxConcurrency`, using
 *   round-robin scheduling so one active user cannot starve others.
 * - `canAcceptBatch(senderIds)` enables atomic admission control BEFORE a
 *   webhook returns `200 EVENT_RECEIVED` to Meta.
 * - Idle sender entries are evicted immediately when their queue drains.
 */
export class SenderQueue {
  constructor({
    maxConcurrency = 16,
    maxQueuePerSender = 20,
    maxTotalPending = 500,
  } = {}) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
    this.maxQueuePerSender = Math.max(1, maxQueuePerSender);
    this.maxTotalPending = Math.max(1, maxTotalPending);
    this.activeCount = 0;
    this.totalPending = 0;
    this.senderStates = new Map(); // senderId -> { tasks: Array, running: boolean, queued: boolean }
    this.readySenders = [];
    this.drainWaiters = [];
  }

  _queueFullError(message) {
    const err = new Error(message);
    err.status = 503;
    err.code = 'QUEUE_FULL';
    return err;
  }

  /**
   * Atomically checks whether an entire webhook batch of sender IDs can be
   * admitted without exceeding either the global pending cap or any single
   * sender's queue limit.
   */
  canAcceptBatch(senderIds) {
    if (!Array.isArray(senderIds) || senderIds.length === 0) return true;
    if (this.totalPending + senderIds.length > this.maxTotalPending) {
      return false;
    }

    const perSenderIncoming = new Map();
    for (const rawId of senderIds) {
      const key = String(rawId || '__anonymous__');
      const incoming = (perSenderIncoming.get(key) || 0) + 1;
      perSenderIncoming.set(key, incoming);
      const existing = this.senderStates.get(key)?.tasks.length || 0;
      if (existing + incoming > this.maxQueuePerSender) {
        return false;
      }
    }
    return true;
  }

  enqueue(senderId, taskFn) {
    const key = String(senderId || '__anonymous__');
    if (this.totalPending >= this.maxTotalPending) {
      return Promise.reject(
        this._queueFullError(`Global pending queue limit (${this.maxTotalPending}) exceeded`)
      );
    }

    let state = this.senderStates.get(key);
    if (state && state.tasks.length >= this.maxQueuePerSender) {
      return Promise.reject(
        this._queueFullError(`Sender queue limit (${this.maxQueuePerSender}) exceeded`)
      );
    }

    if (!state) {
      state = { tasks: [], running: false, queued: false };
      this.senderStates.set(key, state);
    }

    return new Promise((resolve, reject) => {
      state.tasks.push({ taskFn, resolve, reject });
      this.totalPending++;
      if (!state.running && !state.queued) {
        state.queued = true;
        this.readySenders.push(key);
      }
      this._pump();
    });
  }

  _pump() {
    while (this.activeCount < this.maxConcurrency && this.readySenders.length > 0) {
      const key = this.readySenders.shift();
      const state = this.senderStates.get(key);
      if (!state) continue;
      state.queued = false;

      const item = state.tasks.shift();
      if (!item) {
        if (!state.running) this.senderStates.delete(key);
        continue;
      }

      this.totalPending--;
      state.running = true;
      this.activeCount++;

      Promise.resolve()
        .then(() => item.taskFn())
        .then(item.resolve, item.reject)
        .finally(() => {
          this.activeCount--;
          state.running = false;

          if (state.tasks.length > 0) {
            if (!state.queued) {
              state.queued = true;
              this.readySenders.push(key);
            }
          } else {
            this.senderStates.delete(key);
          }

          this._pump();
          this._notifyDrainIfIdle();
        });
    }
  }

  _notifyDrainIfIdle() {
    if (this.activeCount === 0 && this.senderStates.size === 0 && this.drainWaiters.length > 0) {
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  get pendingCount() {
    return this.totalPending;
  }

  drain() {
    if (this.activeCount === 0 && this.senderStates.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }
}
