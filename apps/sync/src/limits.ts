/**
 * Fixed-window counter per key: "at most `max` events per `windowMs`". Memory is bounded, because a
 * limiter that an attacker can fill with fake keys is itself a denial-of-service.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>()

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 100_000,
  ) {}

  /** Count one event for `key`. */
  hit(key: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = this.now()
    let bucket = this.buckets.get(key)
    if (bucket === undefined || now - bucket.windowStart >= this.windowMs) {
      this.makeRoom()
      bucket = { windowStart: now, count: 0 }
      this.buckets.set(key, bucket)
    }
    bucket.count += 1
    return {
      allowed: bucket.count <= this.max,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.windowStart + this.windowMs - now) / 1000)),
    }
  }

  /** Forget windows that have ended. Cheap enough to call on a timer. */
  sweep(): void {
    const now = this.now()
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.windowMs) this.buckets.delete(key)
    }
  }

  get size(): number {
    return this.buckets.size
  }

  private makeRoom(): void {
    if (this.buckets.size < this.maxKeys) return
    this.sweep()
    // Still full of live windows: evict the oldest (Map keeps insertion order).
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next()
      if (oldest.done) break
      this.buckets.delete(oldest.value)
    }
  }
}

/**
 * Token bucket: holds up to `capacity` tokens and refills `refillPerSecond`. Lets a connection send a
 * short burst (a paste, the initial sync) but not sustain a flood. A message costs one token by
 * default; to limit BYTES instead, take `cost` = the message size.
 */
export class TokenBucket {
  private tokens: number
  private last: number

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity
    this.last = now()
  }

  /** Take `cost` tokens. Returns false (and takes nothing) when there are not enough. */
  take(cost = 1): boolean {
    const now = this.now()
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.refillPerSecond)
    this.last = now
    if (this.tokens < cost) return false
    this.tokens -= cost
    return true
  }
}
