interface Bucket {
  count: number;
  resetAt: number;
}

export class BoundedRateLimiter {
  private readonly store = new Map<string, Bucket>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly maxEntries: number;

  constructor(options: { windowMs: number; maxAttempts: number; maxEntries?: number }) {
    this.windowMs = options.windowMs;
    this.maxAttempts = options.maxAttempts;
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  private pruneExpired(now: number) {
    if (this.store.size < this.maxEntries) return;
    for (const [k, v] of this.store) {
      if (v.resetAt <= now) {
        this.store.delete(k);
      }
    }
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }

  check(key: string): { blocked: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    const bucket = this.store.get(key);
    if (!bucket) return { blocked: false, retryAfterSeconds: 0 };
    if (bucket.resetAt <= now) {
      this.store.delete(key);
      return { blocked: false, retryAfterSeconds: 0 };
    }
    if (bucket.count >= this.maxAttempts) {
      return {
        blocked: true,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
      };
    }
    return { blocked: false, retryAfterSeconds: 0 };
  }

  recordFailure(key: string): void {
    const now = Date.now();
    this.pruneExpired(now);
    const existing = this.store.get(key);
    if (!existing || existing.resetAt <= now) {
      this.store.set(key, { count: 1, resetAt: now + this.windowMs });
      return;
    }
    existing.count += 1;
  }

  consume(key: string): { blocked: boolean; retryAfterSeconds: number } {
    const status = this.check(key);
    if (status.blocked) return status;
    this.recordFailure(key);
    return { blocked: false, retryAfterSeconds: 0 };
  }

  reset(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}
