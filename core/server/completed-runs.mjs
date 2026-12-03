const TTL_MS = 10 * 60_000;
const MAX_RUNS = 20;
const MAX_BYTES = 64 * 1024 * 1024;

// 完成顺序也是过期顺序。只给最早到期的项目设一个定时器。
export class CompletedRuns {
  #entries = new Map();
  #bytes = 0;
  #timer = null;
  #nextExpiry = null;
  #ttlMs;
  #maxRuns;
  #maxBytes;

  constructor({ ttlMs = TTL_MS, maxRuns = MAX_RUNS, maxBytes = MAX_BYTES } = {}) {
    this.#ttlMs = ttlMs;
    this.#maxRuns = maxRuns;
    this.#maxBytes = maxBytes;
  }

  get size() { return this.#entries.size; }
  get retainedBytes() { return this.#bytes; }

  set(id, { runId, feed }) {
    const now = Date.now();
    this.#purge(now);
    this.#remove(id);
    const bytes = feed.retainedBytes;
    if (bytes <= this.#maxBytes && this.#maxRuns > 0) {
      this.#entries.set(id, { run: { runId, feed, endedAt: now }, bytes, expiresAt: now + this.#ttlMs });
      this.#bytes += bytes;
      while (this.#entries.size > this.#maxRuns || this.#bytes > this.#maxBytes) {
        this.#remove(this.#entries.keys().next().value);
      }
    }
    this.#schedule(now);
  }

  get(id) {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now()) return entry.run;
    this.delete(id);
    return undefined;
  }

  delete(id) {
    this.#remove(id);
    this.#schedule(Date.now());
  }

  #remove(id) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#bytes -= entry.bytes;
    this.#entries.delete(id);
  }

  #purge(now) {
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt > now) break;
      this.#remove(id);
    }
  }

  #schedule(now) {
    const expiry = this.#entries.values().next().value?.expiresAt ?? null;
    if (expiry === this.#nextExpiry) return;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#nextExpiry = expiry;
    if (expiry === null) return;
    this.#timer = setTimeout(() => {
      const now = Date.now();
      this.#timer = null;
      this.#nextExpiry = null;
      this.#purge(now);
      this.#schedule(now);
    }, Math.max(1, expiry - now));
    this.#timer.unref?.();
  }
}
