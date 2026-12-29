import { runCloudRetentionConformance } from './retention';
/**
 * The composition-parameterized cloud-local conformance harness.
 *
 * The whole point of this file is the signature: `runCloudConformance(name,
 * factory)`. Assertions are fixed and live here; a composition supplies a
 * factory and nothing else. The Postgres composition passes this suite
 * *unmodified* — if any assertion needed a composition-specific branch, that
 * would be evidence the port contract is wrong, not the test. Stop and
 * escalate; do not write the branch.
 *
 * Time is injected rather than slept on: `advanceTime` is part of the factory
 * contract because TTL expiry (nonces, pairing codes) is contract behavior, and
 * asserting it against a wall clock is either slow or flaky. A durable
 * composition therefore has to bind its own injected clock into the expiry
 * predicate rather than reaching for the database's `now()`.
 */
import { describe } from 'vitest';
import type { TenantId } from '@byok-sdk/kernel';
import type {
  BlobObservation,
  CloudStores,
  DeviceAssertionReplayAuthority,
  E2eeMemberStore,
  PresenceStore,
  StorageReservation,
} from '@byok-sdk/store';
import type { BlobDeclaration } from '@byok-sdk/store/internal';
import { runCloudPortInventoryConformance } from './port-inventory';
import { runPairingConformance } from './pairing';
import { runNonceConformance } from './nonces';
import { runReceiptConformance } from './receipts';
import { runProofReceiptConformance } from './proof-receipts';
import { runBlobConformance } from './blobs';
import { runCloudTenantIsolationConformance } from './tenant-isolation';
import { runDeviceRetirementConformance } from './device-retirement';

/**
 * The cloud-local ports this suite certifies.
 *
 * This is the SUITE's scope, identical for every composition — not a
 * per-composition exemption, which is the distinction that matters. Every
 * composition must supply every port named here; none may supply a subset.
 *
 * `blobs` joined in S4A-c, once the port narrowed to
 * `{ createUpload, getDownloadUrl }` and the byte-proxy trio left for
 * `BlobContentProxy` (docs/researches/s4a-dataplane-design.md §6). Certifying
 * the old five-method shape would have frozen a contract already scheduled to
 * change, and certifying a subset of it for one composition would have been
 * the silent downgrade this suite exists to prevent. Narrowed, it is something
 * every composition can honestly implement — so every composition owes it, and
 * the assertions in `blobs.ts` are the ones that mean the same thing whether
 * the bytes live in a SQLite file or in an object store nobody here can reach.
 *
 * `rateLimiter` IS here, and no composition backs it with a table (§5): a
 * per-request write would cost more than the flood it refuses. Method presence
 * is all this suite asserts of it — budgets are composition policy (allow-all
 * in the bare SQLite composition, token buckets in the embedded server and the
 * Postgres data plane), each tested where it is composed.
 */
export const CLOUD_CONFORMANCE_PORTS = [
  'agentMessageDraft',
  'devices',
  'pairingCodes',
  'pairing',
  'nonces',
  'receipts',
  'proofReceipts',
  'blobs',
  'rateLimiter',
] as const;

export type CloudConformancePortName = (typeof CLOUD_CONFORMANCE_PORTS)[number];

/** The port bundle a composition under test supplies. */
export type CloudConformanceStores = Pick<CloudStores, CloudConformancePortName>;

/** One live composition under test. Same shape as `CoreCompositionHandle`. */
export interface CloudCompositionHandle {
  readonly stores: CloudConformanceStores;
  /** This composition's core presence authority, sharing its storage and clock. */
  readonly presence: PresenceStore;
  /**
   * The assertion replay ledger this composition's Host exchange consumes
   * against. Device retirement must leave its entries to expiry (#2264), and
   * only a case that drives the directory and the ledger together can show it.
   */
  readonly replay: DeviceAssertionReplayAuthority;
  /**
   * The composition's current instant as an ISO string. Exposed so assertions
   * about absolute deadlines (a pairing code's `expiresAt`) can be written
   * relative to the composition's own clock instead of a hardcoded date that
   * would silently pin the suite to one implementation.
   */
  now(): string;
  /** Moves the composition's clock forward. Must affect every TTL the stores observe. */
  advanceTime(ms: number): void | Promise<void>;
  /**
   * Redeems a grant: puts the declared bytes wherever it addresses, and leaves
   * the store in whatever state it calls "the object is here".
   *
   * Part of the factory contract for the same reason `advanceTime` is. What an
   * object store does AFTER an object exists is contract behavior — a committed
   * object is the only thing a truth record may reference — but no composition
   * can be driven there through {@link CloudConformanceStores} alone: the blob
   * port mints grants and never carries a byte, which is precisely the fact
   * that narrowed it. So the composition supplies the byte path, and the
   * assertions stay composition-blind.
   *
   * @throws if the bytes did not land. A silent failure here would turn every
   * committed-state assertion into a vacuous one.
   */
  landBlobBytes(input: {
    readonly grant: { readonly blobId: string; readonly uploadUrl: string };
    readonly declaration: BlobDeclaration;
    readonly reservation: StorageReservation;
    readonly bytes: Uint8Array;
  }): Promise<void>;
  /** Drives the manifest authority after the shared observation assertion. */
  commitBlob(
    tenant: TenantId,
    reservation: StorageReservation,
    observation: BlobObservation,
  ): Promise<void>;
  /**
   * Makes the deletion of a presence hint fail until the returned restore runs,
   * as a storage fault in the middle of a retirement would. The retirement must
   * then change nothing. Absent where the store owns its file and nothing can
   * reach inside its one transaction (SQLite).
   */
  failPresenceDeletion?(): Promise<() => Promise<void>>;
  /**
   * The composition's `CloudStores.e2eeMember`, which its directory retires
   * (#2267). Absent where the composition has no E2EE member store (SQLite).
   */
  readonly e2eeMember?: E2eeMemberStore;
  /** Optional teardown for compositions holding connections. */
  dispose?(): void | Promise<void>;
}

/**
 * How the suite obtains a composition. `create` is called once per test, so
 * every assertion starts from empty state and no test can depend on another's
 * writes.
 */
export interface CloudCompositionFactory {
  create(): CloudCompositionHandle | Promise<CloudCompositionHandle>;
}

/** Runs a test body against a fresh composition and disposes it afterwards. */
export async function withCloudComposition(
  factory: CloudCompositionFactory,
  body: (handle: CloudCompositionHandle) => Promise<void>,
): Promise<void> {
  const handle = await factory.create();
  try {
    await body(handle);
  } finally {
    await handle.dispose?.();
  }
}

/**
 * The complete cloud-local conformance suite.
 *
 * @param name Composition label, used only for test output.
 * @param factory Supplies a fresh composition per test.
 */
export function runCloudConformance(name: string, factory: CloudCompositionFactory): void {
  describe(`cloud conformance [${name}]`, () => {
    runCloudPortInventoryConformance(factory);
    runPairingConformance(factory);
    runNonceConformance(factory);
    runReceiptConformance(factory);
    runProofReceiptConformance(factory);
    runBlobConformance(factory);
    runCloudTenantIsolationConformance(factory);
    runDeviceRetirementConformance(factory);
    runCloudRetentionConformance(name, factory);
  });
}
