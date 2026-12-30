import { XpError } from './xp-errors.js';

export class XpCommandQueue {
  constructor({ maxPending = 10, waitMs = 30000, noticeMs = 10000 } = {}) {
    this.maxPending = maxPending;
    this.waitMs = waitMs;
    this.noticeMs = noticeMs;
    this.pending = [];
    this.active = false;
    this.closed = false;
  }

  acquire({ onWait, onWaitError } = {}) {
    if (this.closed) return Promise.reject(new XpError('COMMAND_QUEUE_CLOSED'));
    if (!this.active) {
      this.active = true;
      return Promise.resolve(this.lease());
    }
    if (this.pending.length >= this.maxPending)
      return Promise.reject(new XpError('COMMAND_QUEUE_FULL'));
    const entry = {
      notice: Promise.resolve(),
      deadline: Date.now() + this.waitMs,
    };
    const ready = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    entry.timer = setTimeout(() => {
      this.pending.splice(this.pending.indexOf(entry), 1);
      this.clear(entry);
      entry.reject(new XpError('COMMAND_QUEUE_TIMEOUT'));
    }, this.waitMs);
    if (onWait)
      entry.noticeTimer = setTimeout(() => {
        entry.notice = Promise.resolve()
          .then(onWait)
          .catch((error) => {
            if (onWaitError) onWaitError(error);
            else console.warn('Queued command notice failed.', error);
          });
      }, this.noticeMs);
    this.pending.push(entry);
    return ready.then(
      async (release) => {
        try {
          await entry.notice;
          if (Date.now() >= entry.deadline)
            throw new XpError('COMMAND_QUEUE_TIMEOUT');
          return release;
        } catch (error) {
          release();
          throw error;
        }
      },
      async (error) => {
        await entry.notice;
        throw error;
      },
    );
  }

  clear(entry) {
    clearTimeout(entry.timer);
    clearTimeout(entry.noticeTimer);
  }

  lease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.pending.shift();
      if (next) {
        this.clear(next);
        next.resolve(this.lease());
      } else this.active = false;
    };
  }

  cancelPending() {
    for (const entry of this.pending.splice(0)) {
      this.clear(entry);
      entry.reject(new XpError('COMMAND_QUEUE_CLOSED'));
    }
  }

  close() {
    this.closed = true;
    this.cancelPending();
  }
}
