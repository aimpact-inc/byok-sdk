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
import type { BlobObservation, CloudStores, E2eeMemberStore } from '@byok-sdk/store';
import type { BlobDeclaration } from '@byok-sdk/store/internal';
import { type TenantId, contentHash } from '@byok-sdk/kernel';
import type {
  CoreStores,
  DeviceAssertionReplayAuthority,
  MailboxMessage,
  MailboxStore,
  PresenceStore,
  StorageReservation,
} from '@byok-sdk/store';
import type { ConformanceHostOptions } from './host';
import { runCloudPortInventoryConformance } from './port-inventory';
import { runPairingConformance } from './pairing';
import { runNonceConformance } from './nonces';
import { runDedupConformance } from './dedup';
import { runTaskAttemptConformance } from './task-attempts';
import { runTaskCancellationConformance } from './task-cancellations';
import { runReceiptConformance } from './receipts';
import { runSteerRefusalConformance } from './steer-refusals';
import { runProofReceiptConformance } from './proof-receipts';
import { runBlobConformance } from './blobs';
import { runCloudTenantIsolationConformance } from './tenant-isolation';
import { runDeviceRetirementConformance } from './device-retirement';
import { runHeadApprovalConformance } from './head-approval';
import { runTaskArchiveConformance } from './task-archive';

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
  'approvals',
  'agentMessageDraft',
  'devices',
  'pairingCodes',
  'pairing',
  'nonces',
  'dedup',
  'tasks',
  'cancellations',
  'receipts',
  'steerRefusals',
  'egress',
  'proofReceipts',
  'blobs',
  'rateLimiter',
  'taskArchive',
] as const;

export type CloudConformancePortName = (typeof CLOUD_CONFORMANCE_PORTS)[number];

/** The port bundle a composition under test supplies. */
export type CloudConformanceStores = Pick<CloudStores, CloudConformancePortName>;

/** One live composition under test. Same shape as `CoreCompositionHandle`. */
export interface CloudCompositionHandle {
  readonly stores: CloudConformanceStores;
  /** The Host options of the same composition. */
  host(): ConformanceHostOptions | Promise<ConformanceHostOptions>;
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
   * Acks the device's first page of pending mailbox rows, then runs one
   * tenant-wide retention pass that deletes up to 500 acked rows, and returns
   * that pass's tenant-wide `removed` count. Suites call it on a tenant whose
   * only rows belong to the one device. Same reason as `landBlobBytes`: the
   * mailbox is not a certified port, yet what a cancellation does after its
   * delivery row is gone is contract behavior (#1116).
   */
  retireCancellationDelivery(tenant: TenantId, deviceId: string): Promise<number>;
  /**
   * The composition's own core mailbox, narrowed to what device retirement and
   * task abandonment are observed through: their pending rows, the quota those
   * rows hold, and the dead-letter floor. Same reason as
   * `retireCancellationDelivery` — the mailbox is not a certified port here,
   * yet what retirement does to it is contract behavior (#1119). Build it with
   * {@link conformanceMailbox}.
   */
  readonly mailbox: CloudConformanceMailbox;
  /**
   * Makes every mailbox expiry (a `pending` row becoming `expired`) fail until
   * the returned restore runs, the way a storage fault mid-retirement would.
   * Retirement must then change nothing: registration, attempts and rows stay
   * as they were (#1119). Absent where the store owns its file exclusively and
   * nothing can reach inside its one retirement transaction (SQLite).
   */
  failMailboxExpiry?(): Promise<() => Promise<void>>;
  /**
   * The composition's `CloudStores.e2eeMember`, which its directory retires
   * (#2267). Absent where the composition has no E2EE member store (SQLite).
   */
  readonly e2eeMember?: E2eeMemberStore;
  /**
   * Holds the next mailbox expiry until the returned release runs, so a case
   * can act while a retirement is in flight. A composition whose retirement is
   * one transaction serialized with every other write (SQLite) cannot be held
   * mid-way and returns a release that does nothing (#1119).
   */
  holdMailboxExpiry(): Promise<() => Promise<void>>;
  /**
   * Holds the next mailbox append after its caller's checks and before it
   * reaches the device's stream, until the returned release runs, so a case
   * can retire the device while a writer is in flight (#1160). Absent where
   * every write is one transaction serialized with every other (SQLite):
   * there an append either commits before a retirement or runs after it.
   */
  holdMailboxAppend?(): Promise<() => Promise<void>>;
  /** Optional teardown for compositions holding connections. */
  dispose?(): void | Promise<void>;
}

/** {@link CloudCompositionHandle.retireCancellationDelivery} through the real ack and retention path; unacked rows are left alone. */
export async function ackAndCollectMailbox(
  mailbox: MailboxStore,
  tenant: TenantId,
  deviceId: string,
): Promise<number> {
  const { ackedSeq } = await mailbox.readCursor(tenant, deviceId);
  const { nextSeq } = await mailbox.readAfter(tenant, { deviceId, afterSeq: ackedSeq });
  await mailbox.recordDelivery(tenant, { deviceId, deliveredSeq: nextSeq });
  await mailbox.advanceCursor(tenant, { deviceId, ackedSeq: nextSeq });
  const farFuture = '2999-01-01T00:00:00.000Z';
  const collected = await mailbox.collectExpired(tenant, {
    now: farFuture,
    limit: 500,
    ackedBefore: farFuture,
    expireUnackedBefore: '1970-01-01T00:00:00.000Z',
    reapDeadLettersBefore: '1970-01-01T00:00:00.000Z',
  });
  return collected.removed;
}

/** See {@link CloudCompositionHandle.mailbox}. */
export interface CloudConformanceMailbox {
  /** Issues the tenant an entitlement whose only constraint the cases rely on is `mailboxLimitBytes`. */
  limit(tenant: TenantId, mailboxLimitBytes: bigint): Promise<void>;
  /** A `limited` append of `body`, exactly as an offer would be admitted. */
  append(tenant: TenantId, input: { readonly deviceId: string; readonly messageId: string; readonly body: string }): Promise<MailboxMessage>;
  /** Delivers and acks every row the device has, as its daemon's next poll does. */
  ack(tenant: TenantId, deviceId: string): Promise<void>;
  /** Every retained `pending` row of the device, its `recoverableFrom`, and the tenant's mailbox usage. */
  inspect(tenant: TenantId, deviceId: string): Promise<{
    readonly pending: readonly MailboxMessage[];
    readonly recoverableFrom: number;
    readonly usageBytes: bigint;
  }>;
}

/** {@link CloudCompositionHandle.mailbox} over a composition's core mailbox and quota ports. */
export function conformanceMailbox(core: Pick<CoreStores, 'mailbox' | 'quota'>): CloudConformanceMailbox {
  const versions = new Map<TenantId, bigint>();
  return {
    async limit(tenant, mailboxLimitBytes) {
      const version = (versions.get(tenant) ?? 0n) + 1n;
      versions.set(tenant, version);
      await core.quota.writeEntitlement(tenant, {
        version,
        hardLimitBytes: 1_000_000n,
        maxObjectBytes: 100_000n,
        maxInlineBytes: 1_000n,
        mailboxLimitBytes,
        retentionPolicyId: 'default',
      });
    },
    append(tenant, input) {
      const byteSize = BigInt(new TextEncoder().encode(input.body).length);
      return core.mailbox.append(tenant, {
        deviceId: input.deviceId,
        messageId: input.messageId,
        admission: 'limited',
        materialize: () => ({ body: input.body, bodyHash: contentHash(`sha256:${'c'.repeat(64)}`), byteSize }),
      });
    },
    async ack(tenant, deviceId) {
      const { ackedSeq } = await core.mailbox.readCursor(tenant, deviceId);
      let deliveredSeq = ackedSeq;
      for (let afterSeq = ackedSeq, more = true; more;) {
        const page = await core.mailbox.readAfter(tenant, { deviceId, afterSeq });
        deliveredSeq = page.nextSeq;
        afterSeq = page.nextSeq;
        more = page.hasMore;
      }
      await core.mailbox.recordDelivery(tenant, { deviceId, deliveredSeq });
      await core.mailbox.advanceCursor(tenant, { deviceId, ackedSeq: deliveredSeq });
    },
    async inspect(tenant, deviceId) {
      const pending: MailboxMessage[] = [];
      let recoverableFrom = 1;
      for (let afterSeq = 0, more = true; more;) {
        const page = await core.mailbox.readAfter(tenant, { deviceId, afterSeq });
        pending.push(...page.messages);
        recoverableFrom = page.recoverableFrom;
        afterSeq = page.nextSeq;
        more = page.hasMore;
      }
      return { pending, recoverableFrom, usageBytes: (await core.mailbox.readUsage(tenant)).bytes };
    },
  };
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
    runDedupConformance(factory);
    runTaskAttemptConformance(factory);
    runTaskCancellationConformance(factory);
    runReceiptConformance(factory);
    runSteerRefusalConformance(factory);
    runProofReceiptConformance(factory);
    runBlobConformance(factory);
    runCloudTenantIsolationConformance(factory);
    runDeviceRetirementConformance(factory);
    runHeadApprovalConformance(factory);
    runCloudRetentionConformance(name, factory);
    runTaskArchiveConformance(factory);
  });
}
