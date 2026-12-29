import { attemptId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../../../store/src/rate-limiter.js';
import { type PairedDevice, claimOf } from './cloud/support/harness';
import { closeHosts, connect, openHost, pair, send, submit } from './embedded-support';

/**
 * `RateLimiter.buckets` is a private implementation detail (TS `private` is
 * compile-time-only) — reaching into it directly is the only way to observe
 * idle-eviction sweeps from outside. Used only by the constructor-validation
 * and idle-eviction tests below, which drive `RateLimiter` in isolation.
 */
function bucketsMap(limiter: RateLimiter): Map<string, { tokens: number; lastRefillMs: number }> {
  return (limiter as unknown as { buckets: Map<string, { tokens: number; lastRefillMs: number }> }).buckets;
}

/** A claim of work that the Host does not know: it costs one token, and changes nothing. */
const flood = (device: PairedDevice) => claimOf(device, 'no-such-task');

afterEach(async () => {
  await closeHosts();
  vi.useRealTimers();
});

describe('the rate limit of a device', () => {
  /** The faked clock stands still, so only the test gives tokens back. */
  async function open(rateLimit: { messagesPerSecond: number; burst: number }) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const episodes: unknown[] = [];
    const host = await openHost({ rateLimit, onRateLimited: (installation, at) => { episodes.push({ installation, at }); } });
    const statuses = async (device: PairedDevice, count: number) => {
      const answers = [];
      for (let i = 0; i < count; i += 1) answers.push((await send(host, device, flood(device))).status);
      return answers;
    };
    return { host, episodes, statuses, pass: (ms: number) => vi.setSystemTime(Date.now() + ms) };
  }

  it('never stops a device that stays below the rate', async () => {
    const { host, statuses, pass } = await open({ messagesPerSecond: 1_000, burst: 2 });
    const device = await pair(host);
    for (let i = 0; i < 25; i += 1) {
      expect(await statuses(device, 1)).toEqual([200]);
      pass(1);
    }
    expect((await host.stats()).rateLimited).toBe(0);
  });

  it('answers 429 and does nothing, until there are tokens again', async () => {
    const { host, pass } = await open({ messagesPerSecond: 5, burst: 2 });
    const device = await connect(host);
    const task = await submit(host, device, 'limited');
    const phase = async () => (await host.runs.attempt(host.tenant, attemptId(task)))?.phase.phase;
    const started = createEnvelope('task.started', {}, { taskId: task });
    expect((await send(host, device, claimOf(device, task))).status).toBe(200);
    const refused = await send(host, device, started);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toHaveProperty('error');
    expect(await phase()).toBe('claimed');
    pass(200);
    expect((await send(host, device, started)).status).toBe(200);
    expect(await phase()).toBe('running');
  });

  it('counts every message of a batch, also when a batch is larger than the burst', async () => {
    const { host, pass } = await open({ messagesPerSecond: 5, burst: 3 });
    const device = await pair(host);
    const batch = Array.from({ length: 6 }, () => flood(device));
    expect((await send(host, device, ...batch)).status).toBe(200);
    // The device owes three tokens now.
    pass(600);
    expect((await send(host, device, ...batch)).status).toBe(429);
    pass(200);
    expect((await send(host, device, ...batch)).status).toBe(200);
  });

  it('is of one device only', async () => {
    const { host, statuses } = await open({ messagesPerSecond: 5, burst: 3 });
    const [loud, quiet] = [await pair(host), await pair(host)];
    expect(await statuses(loud, 5)).toEqual([200, 200, 200, 429, 429]);
    expect(await statuses(quiet, 3)).toEqual([200, 200, 200]);
  });

  it('is told once when a device exceeds it, and again after the device was below it', async () => {
    const { host, episodes, statuses, pass } = await open({ messagesPerSecond: 5, burst: 3 });
    const device = await pair(host);
    const first = { installation: device.deviceId, at: new Date().toISOString() };
    expect(await statuses(device, 10)).toEqual([200, 200, 200, 429, 429, 429, 429, 429, 429, 429]);
    expect((await host.stats()).rateLimited).toBe(7);
    expect(episodes).toEqual([first]);
    pass(200);
    expect(await statuses(device, 3)).toEqual([200, 429, 429]);
    expect((await host.stats()).rateLimited).toBe(9);
    expect(episodes).toEqual([first, { installation: device.deviceId, at: new Date().toISOString() }]);
  });
});

it('the counters of a Host are not in what its caller got', async () => {
  const host = await openHost();
  const device = await pair(host);
  await send(host, device, flood(device));
  const stats = await host.stats();
  expect(stats.refused.task_not_found_for_device).toBe(1);
  (stats.refused as Record<string, number>).task_not_found_for_device = 99;
  expect((await host.stats()).refused.task_not_found_for_device).toBe(1);
});

/**
 * Cross-model review fix (P2, rate-limiter.ts:40): construction previously
 * accepted any `messagesPerSecond`/`burst` value unchecked — `NaN` poisons
 * every subsequent token computation, `0`/negative values either divide by
 * zero or make the bucket permanently empty, and `Infinity` makes the limit
 * never actually engage. All of these are a silently broken/disabled
 * limiter rather than a loud failure, so construction now validates
 * fail-fast instead.
 */
describe('RateLimiter: constructor option validation (fail-fast)', () => {
  it.each([
    ['messagesPerSecond', 'NaN', { messagesPerSecond: NaN }],
    ['messagesPerSecond', 'zero', { messagesPerSecond: 0 }],
    ['messagesPerSecond', 'negative', { messagesPerSecond: -5 }],
    ['messagesPerSecond', 'Infinity', { messagesPerSecond: Infinity }],
    ['burst', 'NaN', { burst: NaN }],
    ['burst', 'zero', { burst: 0 }],
    ['burst', 'negative', { burst: -5 }],
    ['burst', 'Infinity', { burst: Infinity }],
    // Finding R5 (cross-model re-review — F10 residual): 0 < burst < 1 used
    // to pass this validation cleanly, then silently construct a limiter
    // that rejects EVERY message forever for every key (see
    // rate-limiter.ts's own module doc comment: consume()'s debit check
    // can never succeed once the bucket's own ceiling is below 1 token).
    ['burst', '0.5 (between 0 and 1 — silently rejects everything forever, not just "too strict")', { burst: 0.5 }],
    ['burst', 'just under 1 (0.999...)', { burst: 0.999 }],
    ['maxTrackedDevices', 'NaN', { maxTrackedDevices: NaN }],
    ['maxTrackedDevices', 'zero', { maxTrackedDevices: 0 }],
    ['maxTrackedDevices', 'negative', { maxTrackedDevices: -5 }],
    ['maxTrackedDevices', 'Infinity', { maxTrackedDevices: Infinity }],
  ] as const)('throws a TypeError at construction when %s is %s', (_field, _label, opts) => {
    expect(() => new RateLimiter(opts)).toThrow(TypeError);
  });

  it('accepts valid finite positive options — including the all-defaults case and burst exactly at its new minimum (1) — without throwing', () => {
    expect(() => new RateLimiter()).not.toThrow();
    expect(() => new RateLimiter({ messagesPerSecond: 50, burst: 100 })).not.toThrow();
    expect(() => new RateLimiter({ messagesPerSecond: 0.5, burst: 1 })).not.toThrow();
    expect(() => new RateLimiter({ messagesPerSecond: 50, burst: 100, maxTrackedDevices: 5 })).not.toThrow();
  });

  it('finding R5: a burst of exactly 1 actually lets messages through (proving >= 1 is the correct boundary, not merely "no longer throws")', () => {
    const limiter = new RateLimiter({ messagesPerSecond: 1, burst: 1 });
    expect(limiter.consume('device-burst-one', 1)).toBe(true);
    expect(limiter.consume('device-burst-one', 1)).toBe(false); // exactly 1 token, no more until refill
  });
});

/**
 * Cross-model review fix (P2, rate-limiter.ts:40): `buckets` previously held
 * one permanent entry per historical device key for the life of the
 * process — a device that connected once and never again was never cleaned
 * up. These tests drive `RateLimiter` directly (bypassing `ConnectionHub`/
 * the server) with fake timers for full determinism over the internal sweep
 * cadence (`EVICTION_SWEEP_EVERY_N_CALLS` = 1000 calls to `consume()`,
 * across all keys), mirroring the "coalesces" tests above's own "drive it
 * directly" style.
 */
describe('RateLimiter: idle bucket eviction bounds memory', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('evicts idle buckets during a periodic sweep, keeping the map bounded instead of accumulating every historical key forever', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    // messagesPerSecond=100, burst=10 => idle-to-full threshold = 100ms: any
    // bucket untouched for >=100ms is guaranteed already refilled to burst
    // (even from 0 tokens), so evicting it is behaviorally invisible — see
    // rate-limiter.ts's own doc comment on `idleEvictionThresholdMs`.
    const limiter = new RateLimiter({ messagesPerSecond: 100, burst: 10 });

    // Wave 1: exactly one sweep cycle's worth (1000) of distinct keys, all
    // created at the same instant t0 -> nothing is idle yet, so the sweep
    // that fires on the wave's last call finds nothing to evict.
    for (let i = 0; i < 1000; i++) {
      limiter.consume(`device-wave1-${i}`, 1);
    }
    expect(bucketsMap(limiter).size).toBe(1000);

    // Move well past the idle threshold, then add a second full wave of
    // 1000 distinct keys. The sweep firing on THIS wave's last call now
    // finds every wave-1 entry idle (1000ms elapsed >> 100ms threshold) and
    // drops them, while wave-2's own entries (just created at t1) survive.
    const t1 = t0 + 1000;
    vi.setSystemTime(t1);
    for (let i = 0; i < 1000; i++) {
      limiter.consume(`device-wave2-${i}`, 1);
    }

    // Bounded to wave 2 alone (1000 entries), not the full historical 2000
    // — wave 1's stale entries were swept away, proving this doesn't just
    // grow forever as distinct keys accumulate over the process lifetime.
    const remaining = bucketsMap(limiter);
    expect(remaining.size).toBe(1000);
    for (let i = 0; i < 1000; i++) {
      expect(remaining.has(`device-wave1-${i}`)).toBe(false);
      expect(remaining.has(`device-wave2-${i}`)).toBe(true);
    }
  });

  it("an evicted key's next consume() succeeds with a full fresh burst, exactly as if it were a never-before-seen key", () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    const limiter = new RateLimiter({ messagesPerSecond: 100, burst: 3 }); // 0 -> full in 30ms
    const key = 'device-evicted';

    // Exhaust this key's burst completely (calls #1-4 of this instance).
    expect(limiter.consume(key, 1)).toBe(true);
    expect(limiter.consume(key, 1)).toBe(true);
    expect(limiter.consume(key, 1)).toBe(true);
    expect(limiter.consume(key, 1)).toBe(false); // over budget — 0 tokens left

    // Go idle long enough to be trivially full again, then drive the call
    // count the rest of the way to the next sweep boundary (1000 total)
    // with other keys so the periodic sweep actually runs and evicts `key`.
    vi.setSystemTime(t0 + 1000);
    for (let i = 0; i < 999; i++) {
      limiter.consume(`device-filler-${i}`, 1);
    }
    expect(bucketsMap(limiter).has(key)).toBe(false); // confirms the sweep evicted it

    // The next consume() for the evicted key must behave EXACTLY like a
    // fresh full bucket (burst=3) — not remember it was just exhausted, and
    // not come back only partially refilled either.
    expect(limiter.consume(key, 1)).toBe(true);
    expect(limiter.consume(key, 1)).toBe(true);
    expect(limiter.consume(key, 1)).toBe(true);
    expect(limiter.consume(key, 1)).toBe(false); // exactly burst=3 tokens, no more
  });

  it('a batch larger than the burst is admitted while a token remains, and the sweep keeps its debt until repaid', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    const limiter = new RateLimiter({ messagesPerSecond: 100, burst: 3 });
    const key = 'device-overdrawn';
    expect(limiter.consume(key, 256)).toBe(true); // 3 tokens, 256 charged: 253 owed
    expect(limiter.consume(key, 1)).toBe(false);
    expect(limiter.retryAfterMs(key)).toBe(2_540);

    // Idle far past the 30ms a non-negative bucket needs to refill, but short
    // of repaying the debt: the sweep must not forgive it.
    vi.setSystemTime(t0 + 1_000);
    for (let i = 0; i < 998; i++) limiter.consume(`device-filler-${i}`, 1);
    expect(bucketsMap(limiter).has(key)).toBe(true);
    expect(limiter.consume(key, 1)).toBe(false);

    vi.setSystemTime(t0 + 2_540);
    expect(limiter.consume(key, 1)).toBe(true);
  });
});

/**
 * Finding R5 (cross-model re-review — F10 residual): the idle sweep above
 * only ever reclaims a bucket once it's gone quiet for
 * `idleEvictionThresholdMs` — a flood of many thousands of genuinely
 * DISTINCT, ACTIVELY-touched keys (arriving faster than any of them ever
 * goes idle) would defeat it and grow `buckets` without bound. A small
 * `maxTrackedDevices` (mirroring the idle-eviction tests' own convention of
 * driving `RateLimiter` directly, bypassing `ConnectionHub`/the server) is
 * used throughout so these tests don't need to actually insert real-world
 * (10,000-default) volumes of keys to exercise the cap.
 */
describe('RateLimiter: hard cap on tracked devices (finding R5)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never lets buckets.size exceed maxTrackedDevices, even under a flood of distinct keys that never go idle', () => {
    const limiter = new RateLimiter({ messagesPerSecond: 100, burst: 10, maxTrackedDevices: 50 });

    for (let i = 0; i < 500; i++) {
      limiter.consume(`device-${i}`, 1);
      expect(bucketsMap(limiter).size).toBeLessThanOrEqual(50); // true after EVERY single insert, not just at the end
    }
    expect(bucketsMap(limiter).size).toBe(50);
  });

  it('evicts the LEAST-RECENTLY-refilled key first once at capacity', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    const limiter = new RateLimiter({ messagesPerSecond: 100, burst: 10, maxTrackedDevices: 3 });
    limiter.consume('oldest', 1); // touched at t0
    vi.setSystemTime(t0 + 10);
    limiter.consume('middle', 1); // touched at t0+10
    vi.setSystemTime(t0 + 20);
    limiter.consume('newest', 1); // touched at t0+20
    expect(bucketsMap(limiter).size).toBe(3);

    // A 4th distinct key forces an eviction — must drop "oldest" specifically.
    vi.setSystemTime(t0 + 30);
    limiter.consume('fourth', 1);

    const remaining = bucketsMap(limiter);
    expect(remaining.size).toBe(3);
    expect(remaining.has('oldest')).toBe(false);
    expect(remaining.has('middle')).toBe(true);
    expect(remaining.has('newest')).toBe(true);
    expect(remaining.has('fourth')).toBe(true);
  });

  it("an evicted-at-capacity key's next consume() behaves as fresh — exactly like a never-before-seen key, same as the idle-eviction case above", () => {
    const limiter = new RateLimiter({ messagesPerSecond: 100, burst: 3, maxTrackedDevices: 2 });

    // Exhaust "victim"'s entire burst before it gets evicted.
    expect(limiter.consume('victim', 1)).toBe(true);
    expect(limiter.consume('victim', 1)).toBe(true);
    expect(limiter.consume('victim', 1)).toBe(true);
    expect(limiter.consume('victim', 1)).toBe(false); // 0 tokens left

    limiter.consume('other', 1); // fills the cap (maxTrackedDevices=2: victim + other)
    limiter.consume('forces-eviction', 1); // 3rd distinct key -> evicts the least-recently-refilled entry (victim, untouched since its own exhausting calls)
    expect(bucketsMap(limiter).has('victim')).toBe(false);

    // "victim" reappearing must get a FULL fresh burst — not remember it
    // was just exhausted moments ago.
    expect(limiter.consume('victim', 1)).toBe(true);
    expect(limiter.consume('victim', 1)).toBe(true);
    expect(limiter.consume('victim', 1)).toBe(true);
    expect(limiter.consume('victim', 1)).toBe(false); // exactly burst=3 tokens again, no more
  });

  it('the idle sweep and the hard cap compose correctly: idle keys are swept first, so a slow-but-steady stream of distinct keys never needlessly hits the cap-eviction path', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    // idle-to-full threshold = (10/100)*1000 = 100ms.
    const limiter = new RateLimiter({ messagesPerSecond: 100, burst: 10, maxTrackedDevices: 1000 });

    for (let i = 0; i < 1000; i++) {
      limiter.consume(`wave1-${i}`, 1);
    }
    expect(bucketsMap(limiter).size).toBe(1000); // at the cap, but via genuinely distinct active keys, not eviction yet

    // Move well past the idle threshold so wave 1 is now stale, then send a
    // second wave — the periodic idle sweep (not the hard-cap eviction)
    // should reclaim wave 1's entries, leaving room for wave 2 without ever
    // exceeding the cap.
    vi.setSystemTime(t0 + 1000);
    for (let i = 0; i < 1000; i++) {
      limiter.consume(`wave2-${i}`, 1);
      expect(bucketsMap(limiter).size).toBeLessThanOrEqual(1000);
    }

    const remaining = bucketsMap(limiter);
    expect(remaining.size).toBe(1000);
    for (let i = 0; i < 1000; i++) {
      expect(remaining.has(`wave1-${i}`)).toBe(false);
      expect(remaining.has(`wave2-${i}`)).toBe(true);
    }
  });
});
