/**
 * A deterministic clock for the conformance suite and other tests.
 *
 * TTL behavior (presence expiry, activity expiry, reservation expiry) is part
 * of the contract, and asserting it against a wall clock means either sleeping
 * or accepting flakes. A composition under test injects one of these and moves
 * time explicitly.
 */
import type { MutableClock } from './stores.js';

/** Fixed start instant, so golden-ish assertions in the suite read the same on every run. */
const CLOCK_EPOCH = '2026-01-01T00:00:00.000Z';

export function createMutableClock(start: Date = new Date(CLOCK_EPOCH)): MutableClock {
  let current = start.getTime();
  return {
    now(): Date {
      return new Date(current);
    },
    advance(ms: number): void {
      current += ms;
    },
    set(instant: Date): void {
      current = instant.getTime();
    },
  };
}
