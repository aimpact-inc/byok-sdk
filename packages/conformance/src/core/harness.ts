/**
 * What every composition of `CoreStores` must do. A composition gives a factory and nothing else: an assertion that needs
 * to know which composition it runs against shows a fault in the contract of the store.
 *
 * Time is injected rather than slept on: `advanceTime` is part of the factory
 * contract because TTL expiry (presence, activity, reservations) is contract
 * behavior, and asserting it against a wall clock is either slow or flaky.
 */
import { describe } from 'vitest';
import type { CoreStores } from '@byok-sdk/store';
import { runBoardConformance } from './board';
import { runTruthConformance } from './truth';
import { runPresenceConformance } from './presence';
import { runObjectConformance } from './objects';
import { runQuotaConformance } from './quota';
import { runTenantIsolationConformance } from './tenant-isolation';
import { runCoreRetentionConformance } from './retention';
import { runTimestampConformance } from './timestamps';
import { runPortInventoryConformance } from './port-inventory';

/** One live composition under test. */
export interface CoreCompositionHandle {
  readonly stores: CoreStores;
  /**
   * The composition's current instant as an ISO string. Exposed so assertions
   * about absolute deadlines (a downgrade grace, a retention cutoff) can be
   * written relative to the composition's own clock instead of a hardcoded date
   * that would silently pin the suite to one implementation.
   */
  now(): string;
  /** Moves the composition's clock by a signed delta (negative simulates rollback). Must affect every TTL the stores observe. */
  advanceTime(ms: number): void | Promise<void>;
  /** Optional teardown for compositions holding connections. */
  dispose?(): void | Promise<void>;
}

/**
 * How the suite obtains a composition. `create` is called once per test, so
 * every assertion starts from empty state and no test can depend on another's
 * writes.
 */
export interface CoreCompositionFactory {
  create(): CoreCompositionHandle | Promise<CoreCompositionHandle>;
}

/** Runs a test body against a fresh composition and disposes it afterwards. */
export async function withComposition(
  factory: CoreCompositionFactory,
  body: (handle: CoreCompositionHandle) => Promise<void>,
): Promise<void> {
  const handle = await factory.create();
  try {
    await body(handle);
  } finally {
    await handle.dispose?.();
  }
}

/**
 * The complete core conformance suite.
 *
 * @param name Composition label, used only for test output.
 * @param factory Supplies a fresh composition per test.
 */
export function runCoreConformance(name: string, factory: CoreCompositionFactory): void {
  describe(`core conformance [${name}]`, () => {
    runPortInventoryConformance(factory);
    runBoardConformance(factory);
    runTruthConformance(factory);
    runPresenceConformance(factory);
    runObjectConformance(factory);
    runQuotaConformance(factory);
    runTimestampConformance(factory);
    runTenantIsolationConformance(factory);
    runCoreRetentionConformance(name, factory);
  });
}
