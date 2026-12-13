/**
 * Bounded-memory token-bucket rate limiters for the dedicated mobile remote listener
 * (ADR-0079 D3, #3091). Mirrors `packages/server/src/rate-limiter.ts`'s bounded-bucket
 * design while enforcing pre-crypto / pre-store admission ceilings across pairing,
 * listener-wide handshake starts, per-claimed-phoneId handshakes, and authenticated frames.
 */

export interface TokenBucketConfig {
  /** Sustained token refill rate per second. Must be a finite number > 0. */
  readonly messagesPerSecond: number;
  /** Maximum token capacity. Must be a finite number >= 1. */
  readonly burst: number;
  /** Hard cap on tracked keys to keep memory bounded under Sybil floods. Must be a finite number >= 1. */
  readonly maxTrackedKeys: number;
}

export type RateLimitCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterMs: number; readonly retryAfterSeconds: number };

const EVICTION_SWEEP_EVERY_N_CALLS = 1000;

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

export class TokenBucketRateLimiter {
  readonly #messagesPerSecond: number;
  readonly #burst: number;
  readonly #maxTrackedKeys: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();
  #callsSinceSweep = 0;

  constructor(config: TokenBucketConfig, now: () => number = Date.now) {
    if (!Number.isFinite(config.messagesPerSecond) || config.messagesPerSecond <= 0) {
      throw new TypeError(`TokenBucketRateLimiter: messagesPerSecond must be > 0, got ${config.messagesPerSecond}`);
    }
    if (!Number.isFinite(config.burst) || config.burst < 1) {
      throw new TypeError(`TokenBucketRateLimiter: burst must be >= 1, got ${config.burst}`);
    }
    if (!Number.isFinite(config.maxTrackedKeys) || config.maxTrackedKeys < 1) {
      throw new TypeError(`TokenBucketRateLimiter: maxTrackedKeys must be >= 1, got ${config.maxTrackedKeys}`);
    }
    this.#messagesPerSecond = config.messagesPerSecond;
    this.#burst = config.burst;
    this.#maxTrackedKeys = config.maxTrackedKeys;
    this.#now = now;
  }

  consume(key: string, cost = 1): RateLimitCheckResult {
    if (!Number.isFinite(cost) || cost <= 0) {
      throw new TypeError(`TokenBucketRateLimiter: cost must be > 0, got ${cost}`);
    }
    const now = this.#now();
    this.#evictIdleBucketsIfDue(now);

    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      this.#evictOldestIfAtCapacity();
      bucket = { tokens: this.#burst, lastRefillMs: now };
      this.#buckets.set(key, bucket);
    } else {
      const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
      if (elapsedMs > 0) {
        bucket.tokens = Math.min(this.#burst, bucket.tokens + (elapsedMs / 1000) * this.#messagesPerSecond);
        bucket.lastRefillMs = now;
      }
    }

    if (bucket.tokens < 1) {
      const retryAfterMs = Math.max(1, Math.ceil(((1 - bucket.tokens) / this.#messagesPerSecond) * 1000));
      return {
        allowed: false,
        retryAfterMs,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    bucket.tokens -= cost;
    return { allowed: true };
  }

  /** Current number of tracked buckets (exposed for bounded-cardinality tests). */
  get trackedCount(): number {
    return this.#buckets.size;
  }

  #evictIdleBucketsIfDue(now: number): void {
    this.#callsSinceSweep++;
    if (this.#callsSinceSweep < EVICTION_SWEEP_EVERY_N_CALLS) return;
    this.#callsSinceSweep = 0;
    for (const [key, bucket] of this.#buckets) {
      const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
      if (bucket.tokens + (elapsedMs / 1000) * this.#messagesPerSecond >= this.#burst) {
        this.#buckets.delete(key);
      }
    }
  }

  #evictOldestIfAtCapacity(): void {
    if (this.#buckets.size < this.#maxTrackedKeys) return;
    let oldestKey: string | undefined;
    let oldestLastRefillMs = Infinity;
    for (const [key, bucket] of this.#buckets) {
      if (bucket.lastRefillMs < oldestLastRefillMs) {
        oldestLastRefillMs = bucket.lastRefillMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) this.#buckets.delete(oldestKey);
  }
}

export interface MobileAdmissionLimiterOptions {
  readonly now?: () => number;
  readonly pairing?: Partial<Pick<TokenBucketConfig, 'messagesPerSecond' | 'burst'>>;
  readonly handshakeListener?: Partial<Pick<TokenBucketConfig, 'messagesPerSecond' | 'burst'>>;
  readonly handshakeByPhone?: Partial<TokenBucketConfig>;
  readonly authenticatedFrames?: Partial<TokenBucketConfig>;
}

const DEFAULT_PAIRING_LIMIT: TokenBucketConfig = {
  messagesPerSecond: 0.5,
  burst: 5,
  maxTrackedKeys: 1,
};

const DEFAULT_HANDSHAKE_LISTENER_LIMIT: TokenBucketConfig = {
  messagesPerSecond: 10,
  burst: 30,
  maxTrackedKeys: 1,
};

const DEFAULT_HANDSHAKE_BY_PHONE_LIMIT: TokenBucketConfig = {
  messagesPerSecond: 1,
  burst: 5,
  maxTrackedKeys: 1024,
};

const DEFAULT_AUTHENTICATED_FRAMES_LIMIT: TokenBucketConfig = {
  messagesPerSecond: 60,
  burst: 120,
  maxTrackedKeys: 1024,
};

const LISTENER_BUCKET_KEY = 'listener';

/** Mandatory admission and frame rate limiters; cannot be disabled. */
export class MobileAdmissionLimiters {
  readonly #pairing: TokenBucketRateLimiter;
  readonly #handshakeListener: TokenBucketRateLimiter;
  readonly #handshakeByPhone: TokenBucketRateLimiter;
  readonly #authenticatedFrames: TokenBucketRateLimiter;

  constructor(options: MobileAdmissionLimiterOptions = {}) {
    const now = options.now ?? Date.now;
    this.#pairing = new TokenBucketRateLimiter({
      messagesPerSecond: options.pairing?.messagesPerSecond ?? DEFAULT_PAIRING_LIMIT.messagesPerSecond,
      burst: options.pairing?.burst ?? DEFAULT_PAIRING_LIMIT.burst,
      maxTrackedKeys: 1,
    }, now);
    this.#handshakeListener = new TokenBucketRateLimiter({
      messagesPerSecond: options.handshakeListener?.messagesPerSecond ?? DEFAULT_HANDSHAKE_LISTENER_LIMIT.messagesPerSecond,
      burst: options.handshakeListener?.burst ?? DEFAULT_HANDSHAKE_LISTENER_LIMIT.burst,
      maxTrackedKeys: 1,
    }, now);
    this.#handshakeByPhone = new TokenBucketRateLimiter({
      messagesPerSecond: options.handshakeByPhone?.messagesPerSecond ?? DEFAULT_HANDSHAKE_BY_PHONE_LIMIT.messagesPerSecond,
      burst: options.handshakeByPhone?.burst ?? DEFAULT_HANDSHAKE_BY_PHONE_LIMIT.burst,
      maxTrackedKeys: options.handshakeByPhone?.maxTrackedKeys ?? DEFAULT_HANDSHAKE_BY_PHONE_LIMIT.maxTrackedKeys,
    }, now);
    this.#authenticatedFrames = new TokenBucketRateLimiter({
      messagesPerSecond: options.authenticatedFrames?.messagesPerSecond ?? DEFAULT_AUTHENTICATED_FRAMES_LIMIT.messagesPerSecond,
      burst: options.authenticatedFrames?.burst ?? DEFAULT_AUTHENTICATED_FRAMES_LIMIT.burst,
      maxTrackedKeys: options.authenticatedFrames?.maxTrackedKeys ?? DEFAULT_AUTHENTICATED_FRAMES_LIMIT.maxTrackedKeys,
    }, now);
  }

  consumePairingAttempt(): RateLimitCheckResult {
    return this.#pairing.consume(LISTENER_BUCKET_KEY, 1);
  }

  consumeHandshakeUpgrade(): RateLimitCheckResult {
    return this.#handshakeListener.consume(LISTENER_BUCKET_KEY, 1);
  }

  consumeHandshakePhone(claimedPhoneId: string): RateLimitCheckResult {
    return this.#handshakeByPhone.consume(claimedPhoneId, 1);
  }

  consumeAuthenticatedFrame(phoneId: string): RateLimitCheckResult {
    return this.#authenticatedFrames.consume(phoneId, 1);
  }

  get trackedHandshakePhones(): number {
    return this.#handshakeByPhone.trackedCount;
  }
}
