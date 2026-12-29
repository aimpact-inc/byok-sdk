import type { AgentMessageDraftStore } from '../agent-message-draft.js';
import type { TaskArchiveStore } from '../task-archive.js';
import type { E2eeMemberStore } from '../e2ee-member.js';
import type { CollectExpiredInput, CollectExpiredResult } from '@byok-sdk/kernel';
import { MAILBOX_STREAM_CLOSE_CAUSES } from '../mailbox.js';
/**
 * The cloud-local store ports.
 *
 * `@byok-sdk/core` owns the platform ports every composition shares (mailbox,
 * board, truth, objects, quota). These are the ones only a HOSTED device
 * surface needs — the auth plane and the task-attempt bookkeeping the device
 * routes read. S2 deliberately kept them out of core: they are hosted-surface
 * concerns, and S4A's schema work is the right moment to decide their durable
 * home. Cloud owning them keeps this slice additive and revertible.
 *
 * Two rules, same as core's (`stores.ts`):
 *
 * 1. **Async.** Every method returns a `Promise`, so a SQL or KV composition
 *    can implement the same contract a store in one process does.
 * 2. **Tenant-first.** Every method's first parameter is a required
 *    `TenantId` — with one documented lookup exception below. Pairing code
 *    consumption is a separate composition-owned enrollment operation: its
 *    bearer code resolves the tenant internally and it returns only the
 *    resulting device row.
 *
 * The lookup exception:
 *
 * - {@link DeviceDirectory.resolveByDeviceId} — `POST /byok/challenge` and
 *   `POST /byok/token` carry only a deviceId (the pinned wire contract), and
 *   the row is what tells the deployment which tenant to mint for.
 * It is not reachable through {@link TenantStores} (see `tenant-stores.ts`),
 * so a device-facing handler cannot call it.
 *
 * The byte-proxy trio that used to be a third pre-tenant exception is no
 * longer part of this bundle at all: it moved to {@link BlobContentProxy},
 * an OPTIONAL composition input rather than a {@link CloudStores} member,
 * because a composition backed by object storage physically cannot proxy
 * bytes (see the blobs section below).
 */
import type { ContentHash, InstallationId, Report, TenantId } from '@byok-sdk/kernel';
import type { Refusal } from '@byok-sdk/kernel/attempt';
import type { MailboxBody, MailboxMessage } from '../mailbox.js';
import type { PresenceStore, TenantReadiness } from '../presence.js';
import type { StorageReservation } from '../quota.js';
import type { TaskApprovalStore } from '../head-approval.js';
import type { TerminalReceiptParser } from '../attempt-report.js';

// ---------------------------------------------------------------------------
// Store-layer record shapes (plain IDs, flags, digests, and JSON data)
// ---------------------------------------------------------------------------

/** Plain Agent identity record stored on attempts, dedup ledgers, drafts, archives, and egress facts. */
export interface StoreAgentRef {
  readonly agentId: string;
  readonly profileRevision: string;
}

/** Plain executor identity snapshotted at claim time. */
export interface StoredClaimedExecutor {
  readonly id: string;
}

/** Plain runtime capability snapshot recorded on a claimed attempt or device harness. */
export interface StoredRuntimeCapabilities {
  steer?: boolean;
  images?: boolean;
  resume?: boolean;
  approvalInteractive?: boolean;
  mcpToolsets?: boolean;
  skills?: boolean;
  messageDraft?: boolean;
  toolAuthorizationAuto?: boolean;
  durableLane?: boolean;
  preparedLane?: boolean;
  isolation?: {
    userInstructions?: boolean;
    userOutputStyle?: boolean;
    userMemory?: boolean;
    userSkills?: boolean;
    userHookContext?: boolean;
    userMcpServers?: boolean;
    sessionPersistence?: boolean;
  };
}

/** Plain harness inventory record persisted from a device handshake. */
export interface StoredHarnessInfo {
  id: string;
  version?: string;
  authPresent?: boolean;
  readerResourceFolders?: boolean;
  capabilities: StoredRuntimeCapabilities & {
    selectionModes: ('device-default' | 'adapter-model' | 'subscription' | 'byok' | 'byok-profile')[];
    defaultModelModes?: ('byok' | 'adapter-model' | 'byok-profile')[];
    effort: boolean;
    serviceTier?: boolean;
    serviceTierFallback?: boolean;
    accounts?: boolean;
    byokProviderId?: string;
  };
  versionPolicy?: {
    state: 'allow' | 'block';
    minimumVersion: string;
  };
}

/** Plain JSON value stored inside a reliable Agent egress record. */
export type StoredJsonValue =
  | string
  | number
  | boolean
  | null
  | StoredJsonValue[]
  | { [key: string]: StoredJsonValue };

/** Plain reliable Agent egress payload record stored by {@link AgentEgressStore}. */
export interface StoredAgentEgressPayload {
  agentRef: { agentId: string; profileRevision: string };
  sessionRef: string;
  policyRevision: string;
  eventId: string;
  cursor: number;
  payload: StoredJsonValue;
  contentHash: string;
  byteCount: number;
}

// ---------------------------------------------------------------------------
// Device directory (S1's `DeviceRegistry`, tenant-first)
// ---------------------------------------------------------------------------

export interface DeviceRecord {
  readonly tenantId: TenantId;
  readonly productId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  /** Ed25519 public key, base64url-encoded (JWK `x` form). */
  readonly devicePublicKey: string;
  /** Proof key identity stored on the row; verifier claims never supply a default. */
  readonly proofKeyId: string;
  /** Current proof signing-key rotation generation. */
  readonly proofKeyEpoch: number;
  /**
   * Always `false`. Revocation and machine supersession DELETE the record, so
   * no implementation ever produces a `true` here; the field stays because
   * every auth path reads it and a missing row must fail exactly as a revoked
   * one used to.
   */
  readonly revoked: boolean;
  /**
   * Client-hashed physical machine identity (lowercase hex SHA-256), when the
   * pairing carried one. Absent for every device paired without it — an
   * absent value supersedes nothing, so it is never a filter that silently
   * groups unidentified machines together.
   */
  readonly machineId?: string;
  /**
   * The latest capability snapshot written by an authenticated device
   * handshake. This is deliberately separate from core presence: presence is
   * lossy/TTL-bounded and cannot authorize Agent dispatch.
   */
  readonly capabilities?: readonly string[];
  readonly harnesses?: readonly StoredHarnessInfo[];
}

/** Everything `POST /byok/pair` knows at registration time. `tenantId` is the store's first parameter; `revoked` is the store's own to set (always `false`). */
export interface DeviceRegistration {
  readonly productId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly devicePublicKey: string;
  readonly proofKeyId: string;
  readonly proofKeyEpoch: number;
  /**
   * Optional client-hashed physical machine identity from `PairRequest`. When
   * present, `register` DELETES this tenant/product's prior rows carrying the
   * same value — and the device-scoped state those rows were the only reason
   * to keep — and retires each one as {@link DeviceDirectory.revoke} does,
   * under `device_superseded`, before inserting, so one physical machine holds
   * one device row per product. It names no tenant and no product of
   * its own — both still come from the redeemed pairing code's claims — so it
   * can only ever supersede rows the caller already addressed.
   */
  readonly machineId?: string;
  /**
   * The registration fence (#2045, docs/protocol.md §6.1): the
   * `pairDeviceDigest` of the device the caller knew as current for this
   * machine, or `null` for none. Required on every registration, so no
   * caller supersedes by default. With `machineId`, `register` reads the
   * current device of (tenant, product, machineId) — at most one, after any
   * earlier registration of that machine committed — and supersedes only
   * when its digest equals this, `null` matching no current device. Otherwise
   * it answers `conflict` and changes nothing. Without `machineId` nothing is
   * superseded and the value is not read.
   */
  readonly expectedDeviceDigest: string | null;
  /** Optional authoritative wire-layer parser for stored terminal receipts during machine supersession. */
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

/**
 * The outcome of {@link DeviceDirectory.register}. `conflict` carries the
 * `pairDeviceDigest` of the machine's current device, `null` when it has none,
 * and means nothing was written or retired.
 */
export type DeviceRegistrationResult =
  | { readonly outcome: 'registered'; readonly device: DeviceRecord }
  | { readonly outcome: 'conflict'; readonly currentDeviceDigest: string | null };

/**
 * Device retirement — revocation, and the supersession of a machine's prior
 * rows on re-pairing — is ONE transaction with the registration change, and
 * every composition, a custom one included, must finalize the retired device
 * in it:
 *
 * 1. Every unfinished attempt of that device ({@link
 *    TASK_ATTEMPT_UNFINISHED_STATUSES}, matched on `deviceId` OR
 *    `ownerDeviceId`) becomes `cancelled` with `terminalCause`
 *    `device_revoked` or `device_superseded` and, when it has none,
 *    `terminalAt`. A terminal attempt is never touched; a cancellation
 *    tombstone stays as it was.
 * 2. The device's mailbox stream is closed with the same cause, and every
 *    `pending` row on it becomes `expired` (see `MailboxStore.closeStream`):
 *    the rows stop holding mailbox quota and raise the device's
 *    `recoverableFrom`, nothing is deleted, and no later append for that id
 *    commits until the id is registered again, which reopens the stream.
 * 3. The device's presence hint, challenge nonces and inbound dedup ledgers
 *    are deleted through `deleteDevice` on {@link DeviceScopedStores}, only
 *    once the registration change is durable: in the same transaction where
 *    those stores share its storage, otherwise after it commits and before
 *    the next registration change starts. A registration change that fails
 *    or rolls back deletes none of it, so a device that is still registered
 *    never loses its dedup ledger. When the call resolves, `PresenceStore`
 *    reads omit the device, `NonceStore.consumeIfValid` is `false` for every
 *    nonce issued to it before, and every earlier envelope id reads as unseen.
 *    When the composition has an E2EE member store (`CloudStores.e2eeMember`),
 *    the device's member state goes in the same step
 *    (`E2eeMemberStore.deleteDevice`).
 *
 * Neither the task history nor the mailbox rows go away: what the device did
 * and what it was sent stay readable after its grant is gone.
 *
 * Assertion-replay entries are not device-scoped state: retirement leaves
 * them until the assertion expires and `collectExpired` removes them. They are
 * a deny-list guarding authentication, so deleting one would let an assertion
 * spent before the retirement authenticate again once the same id registers
 * with the same key (#2264).
 *
 * The device-scoped stores do not check the registration on write, so a
 * write admitted just before a retirement can recreate state just after it.
 * Presence and nonces then expire by TTL; a recreated dedup entry stays until
 * the id is revoked again, which clears it (see `revoke`).
 */
/** A device that lost its access while it still has open runs to be closed. */
export interface Revocation {
  readonly tenant: TenantId;
  readonly installation: InstallationId;
  readonly cause: string;
}

/** The device id is being revoked. Finish that first, see {@link DeviceDirectory.revocations}. */
export class RevocationUnfinishedError extends Error {
  constructor(readonly revocation: Revocation) {
    super(`The revocation of device ${revocation.installation} is not finished`);
    this.name = 'RevocationUnfinishedError';
  }
}

/**
 * A device that is revoked or superseded while it has an open run, or a row of
 * `DEVICE_ROW_AREAS`, keeps its row with the cause, in the commit that ends its access. No reader finds such a row but {@link DeviceDirectory.revocations}.
 * The Host closes the runs, empties the rows and then calls {@link DeviceDirectory.forget}. Without any
 * of them the row goes at once.
 */
export interface DeviceDirectory {
  /**
   * Registers the device. With `input.machineId` set this ALSO deletes this tenant/product's prior rows carrying that same machine identity — one physical machine, one row — and retires each under `device_superseded`. In the same transaction it reopens the registered id's mailbox stream (`MailboxStore.reopenStream`), so a fresh grant for a retired id receives mail again.
   *
   * With `input.machineId`, the fence check of `expectedDeviceDigest`, the
   * supersession and the insert are one atomic section per (tenant, product,
   * machineId): two registrations of one machine never both read the same
   * current device. A mismatch answers `conflict` with no write. Without
   * `machineId` it never retires another device.
   */
  register(tenant: TenantId, input: DeviceRegistration): Promise<DeviceRegistrationResult>;
  /** The row `tenant` owns under `deviceId` — `undefined` including when the device exists under a DIFFERENT tenant. */
  get(tenant: TenantId, deviceId: string): Promise<DeviceRecord | undefined>;
  /**
   * Deletes the registration and retires the device under `device_revoked`
   * (see above). Afterwards every read answers exactly as it does for a device
   * that was never registered.
   *
   * The device-scoped state of `(tenant, deviceId)` is deleted whether or not
   * a row was removed; tasks and mailbox rows are retired only when one was.
   * So a revoke whose state cleanup failed (the call rejects) is recovered by
   * calling it again, and a repeated revoke also clears state a racing write
   * recreated. For an id this tenant does not own it changes nothing another
   * tenant can see: every device-scoped store is keyed by tenant first.
   *
   * Machine supersession has no such retry, because the caller of `register`
   * does not know the superseded ids. When a custom device-scoped store
   * rejects after the registration committed, `register` rejects; the
   * superseded id's presence and nonces then expire by TTL, and its dedup
   * entries stay until that id is revoked or its tenant is erased.
   */
  revoke(
    tenant: TenantId,
    deviceId: string,
    options?: { readonly parseTerminalReceipt?: TerminalReceiptParser },
  ): Promise<void>;
  list(tenant: TenantId): Promise<readonly DeviceRecord[]>;
  /** Set-wise tenant observation. `revokedDeviceCount` is structurally 0 — a revoked device has no row to count. */
  readiness(tenant: TenantId, presence: PresenceStore): Promise<TenantReadiness>;
  /**
   * Persist a capability snapshot obtained from an authenticated device
   * message. Implementations may return `undefined` for an unknown (including
   * revoked, which is the same absence) device; callers must fail closed in
   * that case.
   */
  recordCapabilities(
    tenant: TenantId,
    input: { readonly deviceId: string; readonly harnesses?: readonly StoredHarnessInfo[]; readonly capabilities: readonly string[] },
  ): Promise<DeviceRecord | undefined>;
  /** Every revocation that {@link forget} has not finished, in all tenants. */
  revocations(): Promise<readonly Revocation[]>;
  /** Removes a revoked device and what it was still to be told about no run, after its runs were closed. */
  forget(revocation: Revocation): Promise<void>;
  /** Pre-tenant. Two callers only: `POST /byok/challenge` and `POST /byok/token`. Never exposed through the tenant facade. */
  resolveByDeviceId(deviceId: string): Promise<DeviceRecord | undefined>;
}

// ---------------------------------------------------------------------------
// Pairing codes (S1's `PairingManager`, tenant-first mint)
// ---------------------------------------------------------------------------

/**
 * The identity a pairing code carries. Minted out-of-band by the host's own
 * auth/device-flow UI — the only party that knows which tenant a human is
 * acting for. Deliberately NOT a wire field: `PairRequest` has no tenant of
 * its own, so a device can never name the tenant it lands in.
 */
export interface PairingCodeClaims {
  readonly tenantId: TenantId;
  readonly productId: string;
}

export interface PairingCodeInfo {
  readonly code: string;
  /** Canonical ISO-8601 UTC instant. */
  readonly expiresAt: string;
}

export interface PairingCodeIssueInput {
  readonly code: string;
  readonly productId: string;
  readonly expiresAt: string;
}

export interface PairingCodeStore {
  collectExpired(tenant: TenantId, input: CollectExpiredInput): Promise<CollectExpiredResult>;
  issue(tenant: TenantId, input: PairingCodeIssueInput): Promise<PairingCodeInfo>;
}

/**
 * The pre-tenant facts a pairing request carries into enrollment. Tenant and
 * product are deliberately absent: the guarded pairing-code row is their sole
 * authority, and no caller can choose the registration scope.
 */
export interface PairingEnrollmentInput {
  readonly pairingCode: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly devicePublicKey: string;
  readonly proofKeyId: string;
  readonly proofKeyEpoch: number;
  readonly machineId?: string;
  /** The `PairRequest` fence, as {@link DeviceRegistration.expectedDeviceDigest}. Never part of the completion binding. */
  readonly expectedDeviceDigest: string | null;
  /** Optional authoritative wire-layer parser for stored terminal receipts during machine supersession. */
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

/**
 * The outcome of {@link PairingEnrollment.redeemAndRegister}: the HTTP `200`,
 * `409 pairing_superseded` and `401 pairing_code_invalid` of `POST /byok/pair`.
 */
export type PairingEnrollmentResult =
  | { readonly outcome: 'registered'; readonly device: DeviceRecord }
  | { readonly outcome: 'conflict'; readonly currentDeviceDigest: string | null }
  | { readonly outcome: 'code_invalid' };

/**
 * The only pairing-code consumption operation. Implementations atomically
 * consume a valid code, apply machine supersession/state cleanup, and register
 * the device; failures leave the code retryable. Unknown, expired, and already
 * consumed codes all answer `code_invalid`.
 *
 * Decision order (#2045):
 * 1. A code already consumed with this request's binding (every input field
 *    except `pairingCode`, `deviceId` and `expectedDeviceDigest`) replays its
 *    completion without reading the fence or writing anything: `registered`
 *    with the device it registered while that device is still registered,
 *    `code_invalid` once it is not.
 * 2. Any other unusable code answers `code_invalid`.
 * 3. The registration runs under the fence of {@link DeviceDirectory.register}
 *    in the same transaction. `conflict` consumes nothing: the code stays
 *    redeemable, and the same request with the current digest succeeds.
 */
export interface PairingEnrollment {
  redeemAndRegister(input: PairingEnrollmentInput): Promise<PairingEnrollmentResult>;
}

// ---------------------------------------------------------------------------
// Challenge nonces
// ---------------------------------------------------------------------------

/** ~5min (docs/protocol.md §6.2). */
export const NONCE_TTL_MS = 5 * 60 * 1000;

export interface NonceStore {
  collectExpired(tenant: TenantId, input: CollectExpiredInput): Promise<CollectExpiredResult>;
  issue(tenant: TenantId, deviceId: string): Promise<string>;
  /**
   * Atomically consume a nonce only when it belongs to this exact (tenant,
   * device), is unexpired, and has not already been consumed. Returns `true`
   * for the sole winner; every other case returns `false`.
   */
  consumeIfValid(tenant: TenantId, deviceId: string, nonce: string): Promise<boolean>;
  /** Deletes every nonce issued to (tenant, deviceId), used or not. Called by device retirement. */
  deleteDevice(tenant: TenantId, deviceId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Inbound envelope dedup (N3)
// ---------------------------------------------------------------------------

/** Envelope ids retained per physical or Agent-bound key. */
export const DEDUP_RING_CAPACITY = 1024;

export interface InboundDedupStore {
  /**
   * Device-physical envelope ledger (`conn.hello` and facts with no Agent
   * binding). `true` when `envelopeId` was already seen for this (tenant,
   * device); otherwise records it and returns `false`.
   */
  checkAndRecord(tenant: TenantId, deviceId: string, envelopeId: string): Promise<boolean>;
  /**
   * Agent-bound envelope ledger. The AgentRef is required: a same-device
   * second Agent must never resolve or suppress this Agent's completed fact.
   * Retention remains bounded per exact (tenant, device, AgentRef).
   */
  checkAndRecordAgent(
    tenant: TenantId,
    deviceId: string,
    agentRef: StoreAgentRef,
    envelopeId: string,
  ): Promise<boolean>;
  /**
   * Deletes the device-physical ledger and every Agent-bound ledger of
   * (tenant, deviceId), so each earlier envelope id reads as unseen. Called by
   * device retirement.
   */
  deleteDevice(tenant: TenantId, deviceId: string): Promise<void>;
}

/** The stores whose state for one device retirement deletes (see {@link DeviceDirectory}). */
export interface DeviceScopedStores {
  readonly presence: Pick<PresenceStore, 'deleteDevice'>;
  readonly nonces: Pick<NonceStore, 'deleteDevice'>;
  readonly dedup: Pick<InboundDedupStore, 'deleteDevice'>;
  /** The composition's `CloudStores.e2eeMember`, the same instance; absent when it has none. */
  readonly e2eeMember?: Pick<E2eeMemberStore, 'deleteDevice'>;
}

// ---------------------------------------------------------------------------
// Task attempts — the ownership authority the inbound gate reads (N2)
// ---------------------------------------------------------------------------

export const TASK_ATTEMPT_STATUSES = [
  'offered',
  'claimed',
  'running',
  'cancel_requested',
  'complete',
  'failed',
  'cancelled',
] as const;
export type TaskAttemptStatus = (typeof TASK_ATTEMPT_STATUSES)[number];

/** Attempts that can still be in flight, provided no host cancellation is recorded. */
export const TASK_ATTEMPT_ACTIVE_STATUSES = ['offered', 'claimed', 'running'] as const satisfies readonly TaskAttemptStatus[];

/** Every non-terminal status, `cancel_requested` included: the attempts device retirement and abandonment settle. */
export const TASK_ATTEMPT_UNFINISHED_STATUSES = [
  'offered',
  'claimed',
  'running',
  'cancel_requested',
] as const satisfies readonly TaskAttemptStatus[];

/**
 * The `terminalCause` cloud itself writes when it settles an attempt no device
 * will ever finish: `device_revoked` and `device_superseded` from device
 * retirement ({@link DeviceDirectory.revoke}, machine supersession in
 * {@link DeviceDirectory.register}), and any of the three from
 * `ByokCloud.abandonTask`. An attempt settled this way is `cancelled` and
 * carries no device terminal receipt.
 */
export const TASK_ABANDON_CAUSES = ['operator', ...MAILBOX_STREAM_CLOSE_CAUSES] as const;
export type TaskAbandonCause = (typeof TASK_ABANDON_CAUSES)[number];

export function isTaskAbandonCause(value: unknown): value is TaskAbandonCause {
  return (TASK_ABANDON_CAUSES as readonly unknown[]).includes(value);
}

/** One store aggregate; host cancellation is counted separately because it outranks status. */
export interface TaskAttemptCounts {
  /** Every status is present. Rows carrying a cancellation marker are excluded. */
  readonly byStatus: Readonly<Record<TaskAttemptStatus, number>>;
  /** Rows carrying a host cancellation marker, regardless of their status. */
  readonly cancellationRequested: number;
}

/** The durable first-message reservation and, once present, its terminal disposition. */
export interface AgentMessageAdmission {
  readonly messageId: string;
  readonly payloadBody: string;
  readonly terminalBody?: string;
}

export type TaskAttemptSettlementKind = 'installation' | 'host' | 'retired';

export interface TaskAttempt {
  readonly tenantId: TenantId;
  readonly taskId: string;
  /** The device the offer was addressed to. */
  readonly deviceId: string;
  /** Exact Agent identity sealed when the strict Agent offer was reserved. */
  readonly agentRef: { agentId: string; profileRevision: string };
  /** Set by `task.claim`, and only by the first one. Attempts are target-device bound before this field is consulted. */
  readonly ownerDeviceId?: string;
  readonly status: TaskAttemptStatus;
  /** Tagged authority that settled the attempt (`installation`, `host`, or `retired`), absent while open/cancelling. */
  readonly settlementKind?: TaskAttemptSettlementKind;
  /**
   * The executor the CLAIMING daemon reported for itself on its own
   * `task.claim` (`TaskClaimPayload.executor`), snapshotted at the
   * `offered -> claimed` transition and never written again — a redelivered or
   * losing claim leaves it exactly as the winning claim left it.
   *
   * ADR-028 forbids cloud holding EXECUTION state (a live `running`/`thinking`
   * phase, a turn, a PID, the current tool call) — quantities that keep
   * changing while an attempt runs. This is not one: it is written once, at
   * the moment ownership is decided, and is an attribution fact about the
   * attempt. Byte-for-byte the same semantics as the reference server's
   * `TaskSnapshot.claimedExecutor` (`packages/server/src/types.ts`). A
   * durable store may keep it in two columns, one of them null; it reads back
   * as this one union.
   *
   * Absent until a claim wins.
   */
  readonly claimedExecutor?: StoredClaimedExecutor;
  /**
   * The capability block the CLAIMING adapter reported for ITSELF on that same
   * `task.claim` (`TaskClaimPayload.capabilities`), snapshotted under exactly
   * the same write-once rule as {@link TaskAttempt.claimedExecutor}.
   *
   * This is the ONLY input to the steer gate (`steer-control.ts`,
   * `ByokCloud.steerTask`). The connection-level snapshot cloud keeps —
   * `DeviceRecord.capabilities`, written from `conn.hello`
   * (`inbound.ts`) — describes a device BUILD and never feeds it: a device can
   * reconnect later with a different adapter set, while a task that is already
   * running must keep being judged against what was true when it was claimed.
   * Same single-source rule the reference server pins
   * (`packages/server/src/__tests__/steer-runtime-capability-gate.test.ts`).
   *
   * Absent for a daemon that predates the field, which the gate reads as
   * "unknown" and refuses — unknown is not supported.
   */
  readonly claimedRuntimeCapabilities?: StoredRuntimeCapabilities;
  /** Runtime-reported terminal cause from the first winning terminal. */
  readonly terminalCause?: string;
  /** Durable host cancellation authority. Its presence outranks later device terminal receipts. */
  readonly cancellation?: {
    readonly requestedAt: string;
    readonly reason?: string;
  };
  /**
   * When the offer created this attempt. This and the three phase instants
   * below are written once, by the store operation that makes the transition,
   * from the same clock and in the same format as `updatedAt`, and never again.
   *
   * Like {@link TaskAttempt.claimedExecutor}, they are attribution facts, not
   * the EXECUTION state ADR-028 keeps out of cloud: each stops changing at the
   * transition that sets it. Each is absent until its transition happens, and
   * on attempts stored before the field existed, which are never backfilled.
   */
  readonly offeredAt?: string;
  /** The winning `task.claim` (`offered -> claimed`); a redelivered or losing claim leaves it as the winner left it. */
  readonly claimedAt?: string;
  /**
   * The first visible output after the claim: an Agent message draft with
   * text, or a message body.
   * `task.progress` is not output. Output before the claim is not recorded, so
   * this is never earlier than `claimedAt`.
   */
  readonly firstOutputAt?: string;
  /** The first entry into `complete`, `failed` or `cancelled`. */
  readonly terminalAt?: string;
  /**
   * Set once the archive step replaced this task's bodies with tombstones
   * (#1120). The row and the tombstoned receipts stay as its identity fence.
   */
  readonly archivedAt?: string;
  readonly updatedAt: string;
}

/**
 * One bounded page request over a tenant's task attempts.
 *
 * Keyset-paged by `taskId` ASCENDING, deliberately, and NOT chronologically: an
 * attempt carries no monotonic sequence, and `updatedAt` moves under an
 * in-flight page (a status transition would re-order rows mid-walk and let a
 * caller skip or repeat one). `taskId` is `task_<uuid>` — stable, unique per
 * tenant, and never rewritten — so it is the only column that gives a walk the
 * exactly-once property. The order is therefore arbitrary but TOTAL, which is
 * what a paged read model needs; a caller that wants recency sorts a page
 * itself.
 *
 * Adding a sequence column to get chronological order was rejected: it is a
 * migration across every composition to serve a read-model nicety, and a second
 * ordering authority to keep consistent with the row it decorates.
 */
export interface TaskAttemptListQuery {
  /** Maximum attempts in the page. Required and fail-closed: a non-positive or non-integer limit is rejected, never silently defaulted or clamped. */
  readonly limit: number;
  /**
   * The `nextCursor` from the previous page — opaque to the caller, and an
   * EXCLUSIVE lower bound on `taskId`. Absent starts at the beginning. A cursor
   * naming a task that has since been deleted still resolves: it is a bound,
   * not a lookup.
   */
  readonly cursor?: string;
  /** Only TASK_ATTEMPT_ACTIVE_STATUSES without a cancellation marker; the same keyset order applies. */
  readonly active?: true;
}

export interface TaskAttemptPage {
  readonly attempts: readonly TaskAttempt[];
  /**
   * Pass as the next request's `cursor`. ABSENT means this page is the end of
   * the walk — not "start over" — so a caller stops on absence rather than on
   * an empty page, and a page that exactly fills `limit` with nothing after it
   * still terminates.
   */
  readonly nextCursor?: string;
}

/** Committed ciphertext blob reference pinned inside an attempt commit transaction. */
export interface TaskCiphertextRefInput {
  readonly hash: ContentHash;
  readonly byteSize: bigint;
  readonly contentType: string;
  readonly refKind: string;
}

export interface TaskOfferAcceptInput {
  readonly taskId: string;
  readonly deviceId: string;
  readonly agentRef: StoreAgentRef;
  readonly messageId: string;
  /** Immutable `task-offer:<messageId>` receipt written in the same transaction. */
  readonly offerReceipt: {
    readonly key: string;
    readonly body: string;
  };
  /** Optional immutable `agent-message-offer:<deviceId>:<taskId>` receipt written in the same transaction. */
  readonly agentMessageOfferReceipt?: {
    readonly key: string;
    readonly body: string;
  };
  /** Optional committed sealed ciphertext blob pinned in the same transaction. */
  readonly ciphertextRef?: TaskCiphertextRefInput;
  readonly materialize: (seq: number) => MailboxBody | Promise<MailboxBody>;
}

export type TaskOfferAcceptResult =
  | { readonly outcome: 'accepted'; readonly attempt: TaskAttempt; readonly message: MailboxMessage }
  | {
      readonly outcome: 'conflict';
      readonly reason: 'already_exists' | 'agent_ref_mismatch';
      readonly attempt?: TaskAttempt;
    }
  | { readonly outcome: 'invalid_ciphertext' };

export interface TaskAttemptSettleInput {
  readonly taskId: string;
  readonly by: string;
  readonly executor: string | null;
  readonly report: Report;
  /** Canonical encoded terminal envelope stored under `task:<taskId>:terminal` when committing. */
  readonly terminalReceiptBody: string;
  /** Optional wire terminal reason/code persisted in `terminal_cause` on installation settlement. */
  readonly terminalCause?: string;
  /** Optional committed sealed ciphertext blob pinned atomically when a new terminal receipt commits. */
  readonly ciphertextRef?: TaskCiphertextRefInput;
  /** Optional authoritative wire-layer validator for stored terminal receipts. */
  readonly parseTerminalReceipt?: TerminalReceiptParser;
  /** Optional SHA-256 digest of `terminalReceiptBody` for redacted tombstone comparison. */
  readonly terminalBodySha256?: string;
  /** Optional SHA-256 digest of the canonical `report` for redacted tombstone comparison. */
  readonly reportSha256?: string;
}

export type TaskAttemptCommandInput =
  | {
      readonly taskId: string;
      readonly type: 'claim';
      readonly by: string;
      readonly executor: string;
      readonly capabilities?: StoredRuntimeCapabilities;
      /** Optional authoritative wire-layer validator for stored terminal receipts. */
      readonly parseTerminalReceipt?: TerminalReceiptParser;
    }
  | {
      readonly taskId: string;
      readonly type: 'start';
      readonly by: string;
      /** Optional authoritative wire-layer validator for stored terminal receipts. */
      readonly parseTerminalReceipt?: TerminalReceiptParser;
    }
  | (TaskAttemptSettleInput & { readonly type: 'settle' });

export type TaskAttemptCommandResult =
  | { readonly decision: 'commit'; readonly attempt: TaskAttempt }
  | { readonly decision: 'replay'; readonly attempt: TaskAttempt; readonly redacted?: true }
  | { readonly decision: 'refuse'; readonly refusal: Refusal; readonly attempt: TaskAttempt }
  | { readonly decision: 'corrupt_receipt'; readonly attempt: TaskAttempt }
  | { readonly decision: 'invalid_ciphertext'; readonly attempt: TaskAttempt };

export type TaskAttemptSettleResult = TaskAttemptCommandResult;

export interface TaskAttemptStore {
  /**
   * Atomically accept one strict Agent offer in a single transaction: insert the
   * attempt row, pin any sealed ciphertext reference, record the immutable offer
   * receipt (and optional Agent message binding receipt), and append the limited
   * `task.offer` mailbox row. Deterministic pre-commit refusals roll back every
   * write; transport or lost-response failures leave commit state indeterminate
   * and require authoritative `readTaskOffer` readback before retrying.
   */
  acceptOffer(
    tenant: TenantId,
    input: TaskOfferAcceptInput,
  ): Promise<TaskOfferAcceptResult>;
  /**
   * Atomically reserve one strict Agent offer. `created: false` means the task
   * id already had durable authority and no caller may append another offer.
   */
  reserveAgentOffer(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly deviceId: string;
      readonly agentRef: StoreAgentRef;
    },
  ): Promise<{ readonly attempt: TaskAttempt; readonly created: boolean }>;
  /**
   * Atomically binds one message payload to a live task before an external
   * consumer can run. `pending` is an existing exact reservation whose terminal
   * receipt has not been recorded yet; callers retry the same product consumer
   * contract so its own durable idempotency can reconcile a commit whose local
   * finalization failed. Exact pending lookup precedes the live-task gate, while
   * every new reservation remains lifecycle-gated.
   */
  reserveAgentMessage(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly deviceId: string;
      readonly messageId: string;
      readonly payloadBody: string;
    },
  ): Promise<'reserved' | 'pending' | 'rejected'>;
  /**
   * Write-once {@link TaskAttempt.firstOutputAt} for an Agent message draft,
   * written separately after the draft has landed in its own store. Sets it
   * only on an attempt of this device that is already claimed, is not yet
   * terminal and has none; any other call is a no-op. Returns the attempt as stored, or `undefined`
   * for an unknown task.
   *
   * A process that crashes between the draft write and this one leaves the
   * instant to a later output, never to an instant with no output. A message
   * body needs no call: `reserveAgentMessage` stamps it in the reservation's
   * own write.
   */
  recordFirstOutput(
    tenant: TenantId,
    input: { readonly taskId: string; readonly deviceId: string },
  ): Promise<TaskAttempt | undefined>;
  /** Discover the unique immutable message for a tenant/device/task; caller validates its frozen Agent binding. */
  readTaskAgentMessage(
    tenant: TenantId,
    input: { readonly taskId: string; readonly deviceId: string },
  ): Promise<AgentMessageAdmission | undefined>;
  /** Read only an exact reservation; conflicting task/message bindings are not observable. */
  readAgentMessage(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly deviceId: string;
      readonly messageId: string;
      readonly payloadBody: string;
    },
  ): Promise<AgentMessageAdmission | undefined>;
  /** CAS the exact reservation to one immutable terminal disposition body. */
  finalizeAgentMessage(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly deviceId: string;
      readonly messageId: string;
      readonly payloadBody: string;
      readonly terminalBody: string;
    },
  ): Promise<AgentMessageAdmission | undefined>;
  get(tenant: TenantId, taskId: string): Promise<TaskAttempt | undefined>;
  /** Batch lookup used by mailbox projection; implementations must not turn one poll into N queries. */
  getMany(tenant: TenantId, taskIds: readonly string[]): Promise<readonly TaskAttempt[]>;
  /**
   * One bounded page of this tenant's attempts, keyset-paged by `taskId` — see
   * {@link TaskAttemptListQuery} for why that key and not a timestamp.
   * Implementations must read one page in one query (`taskId > cursor ORDER BY
   * taskId LIMIT limit + 1`), never the whole tenant filtered in memory.
   */
  list(tenant: TenantId, query: TaskAttemptListQuery): Promise<TaskAttemptPage>;
  /** One aggregate over this tenant's stored rows, never an application-side page walk. */
  countByStatus(tenant: TenantId): Promise<TaskAttemptCounts>;
  /**
   * Read the current attempt and its terminal receipt inside one transaction,
   * decide the transition through `@byok-sdk/core`'s `decideAttempt`, and write
   * the resulting attempt state (and terminal receipt on `settle`) atomically.
   * Returns `undefined` when `taskId` does not exist in `tenant`.
   */
  applyCommand(
    tenant: TenantId,
    input: TaskAttemptCommandInput,
  ): Promise<TaskAttemptCommandResult | undefined>;
  /**
   * Settle an attempt in one transaction: decide through `@byok-sdk/core`'s
   * `decideAttempt`, record the winning terminal receipt, pin any new sealed
   * ciphertext reference, update the attempt row, and clear any message draft.
   * Returns `undefined` when `taskId` does not exist in `tenant`.
   */
  settleAttempt(
    tenant: TenantId,
    input: TaskAttemptSettleInput,
  ): Promise<TaskAttemptSettleResult | undefined>;
  /**
   * First claim wins the ownership; a later claim by the same device is
   * idempotent. No-op (returns `undefined`) for a task this tenant never
   * offered.
   *
   * `executor`/`capabilities` are the claiming daemon's self-report, written
   * ONLY by the claim that actually wins the ownership CAS — an idempotent
   * re-claim (and a losing one) must leave the recorded snapshot untouched,
   * including when it carries a different or absent value.
   */
  claim(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly deviceId: string;
      readonly executor: StoredClaimedExecutor;
      readonly capabilities?: StoredRuntimeCapabilities;
    },
  ): Promise<TaskAttempt | undefined>;
  /** Record a lifecycle transition. No-op (returns `undefined`) for an unknown task — same shape as the reference server's per-type handlers. */
  recordStatus(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly status: TaskAttemptStatus;
      readonly agentRef: StoreAgentRef;
      readonly terminalCause?: string;
      readonly parseTerminalReceipt?: TerminalReceiptParser;
    },
  ): Promise<TaskAttempt | undefined>;
}

export interface TaskCancellationRequest {
  readonly taskId: string;
  readonly proposedMessageId: string;
  readonly reason?: string;
  /**
   * Cancel only an attempt no device has claimed (`ownerDeviceId` absent),
   * decided under the same serialization as `TaskAttemptStore.claim`. A
   * claimed, unsettled attempt is returned unchanged and nothing is written.
   */
  readonly ifUnclaimed?: true;
  readonly materialize: (seq: number, messageId: string) => MailboxBody | Promise<MailboxBody>;
  /** Optional authoritative wire-layer validator for stored terminal receipts. */
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

export interface TaskCancellationMutation {
  readonly attempt: TaskAttempt;
  /** Absent when the task was terminal before cancellation, or once the delivery row is gone. */
  readonly message?: MailboxMessage;
  /** Present when `decideAttempt` refused the cancellation because the attempt already settled without a Host cancellation. */
  readonly refusal?: Extract<Refusal, 'AlreadySettled'>;
}

export interface TaskAbandonRequest {
  readonly taskId: string;
  readonly cause: TaskAbandonCause;
  /** Optional authoritative wire-layer validator for stored terminal receipts. */
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

/**
 * One atomic authority for Host-side task termination plus its mailbox
 * effect. Implementations must commit both halves or neither.
 */
export interface TaskCancellationStore {
  /** The cancellation tombstone plus its durable device delivery. */
  request(tenant: TenantId, input: TaskCancellationRequest): Promise<TaskCancellationMutation | undefined>;
  /**
   * Settles an attempt no device will finish, in one transaction: an
   * unfinished attempt becomes `cancelled` with `terminalCause = cause` (and
   * `terminalAt` when it has none), and every `pending` mailbox row of the
   * task — a row whose envelope's top-level `task_id` names it — on a target
   * or owner device that is no longer registered becomes `expired`. A
   * registered device keeps its rows pending, so its `recoverableFrom` never
   * passes a row it has not read. The same transition device retirement
   * applies ({@link DeviceDirectory}). A terminal attempt is
   * returned unchanged and nothing is written; a cancellation tombstone stays
   * as it was. `undefined` for a task this tenant never offered.
   */
  abandon(tenant: TenantId, input: TaskAbandonRequest): Promise<TaskAttempt | undefined>;
}

// ---------------------------------------------------------------------------
// Request receipts — the terminal idempotency seam
// ---------------------------------------------------------------------------

export interface RequestReceipt {
  readonly tenantId: TenantId;
  readonly key: string;
  /** Opaque payload the caller recorded — for terminals, the encoded envelope. */
  readonly body: string;
  readonly recordedAt: string;
}

export interface RequestReceiptStore {
  collectExpired(tenant: TenantId, input: ReceiptCollectExpiredInput): Promise<CollectExpiredResult>;
  /**
   * Record a receipt under `key`, or return the existing one untouched.
   * `created` is `false` for a replay — the FIRST terminal is the fact
   * (§12.6.4: 不覆写第一份事实), and a retry of the same terminal must not
   * overwrite it.
   */
  record(
    tenant: TenantId,
    input: { readonly key: string; readonly body: string },
  ): Promise<{ readonly receipt: RequestReceipt; readonly created: boolean }>;
  get(tenant: TenantId, key: string): Promise<RequestReceipt | undefined>;
}

// ---------------------------------------------------------------------------
// Steer refusals — the device's first answer to a steer it did not deliver
// ---------------------------------------------------------------------------

/**
 * A device's `task.steer_refused` for one steer (wire v7, #2009), as the
 * cloud recorded it. `reason` is the reported token, possibly one this
 * version does not know (`readSteerRefusalReason`).
 */
export interface SteerRefusalRecord {
  readonly taskId: string;
  /** Envelope id of the refused `task.steer`. */
  readonly steerMessageId: string;
  readonly reason: string;
  readonly deviceId: string;
  readonly recordedAt: string;
  /** Per task, gapless from 1 in commit order: the feed resumes by it. */
  readonly revision: number;
}

/**
 * The one authority for steer refusals. First write wins on
 * (tenant, taskId, steerMessageId): a replay, with any reason, returns the
 * recorded refusal unchanged and `created: false`. A new refusal takes the
 * next revision of its task under the same per-task serialization as its
 * insert, so a committed revision never overtakes an uncommitted lower one.
 */
export interface TaskSteerRefusalStore {
  record(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly steerMessageId: string;
      readonly reason: string;
      readonly deviceId: string;
    },
  ): Promise<{ readonly refusal: SteerRefusalRecord; readonly created: boolean }>;
  get(tenant: TenantId, taskId: string, steerMessageId: string): Promise<SteerRefusalRecord | undefined>;
  /** The task's refusals with `revision > afterRevision`, ascending, at most `limit`. */
  list(
    tenant: TenantId,
    query: { readonly taskId: string; readonly afterRevision: number; readonly limit: number },
  ): Promise<readonly SteerRefusalRecord[]>;
}

// ---------------------------------------------------------------------------
// Reliable Agent egress — durable event and acknowledgement receipt fact
// ---------------------------------------------------------------------------

export interface AgentEgressRecord {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  readonly payload: StoredAgentEgressPayload;
  /** Stable cloud-generated receipt identity echoed on every exact replay. */
  readonly receiptId: string;
  readonly recordedAt: string;
}

export interface AgentEgressStore {
  /** First event-id write wins; callers reject mismatches rather than updating. */
  record(
    tenant: TenantId,
    input: Omit<AgentEgressRecord, 'tenantId' | 'recordedAt'>,
  ): Promise<{ readonly record: AgentEgressRecord; readonly created: boolean }>;
  /** Exact reliable fact lookup; device plus event id alone is ambiguous. */
  get(
    tenant: TenantId,
    deviceId: string,
    agentRef: StoreAgentRef,
    eventId: string,
  ): Promise<AgentEgressRecord | undefined>;
}

// ---------------------------------------------------------------------------
// Device-proof request receipts — request-bound replay authority (S6)
// ---------------------------------------------------------------------------

export interface ProofRequestReceipt {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  readonly requestId: string;
  readonly operation: string;
  readonly resource: string;
  readonly bodySha256: string;
  readonly bodySize: bigint;
  readonly responseStatus: number;
  readonly responseBody: string;
  readonly recordedAt: string;
}

export type ProofRequestReceiptInput = Omit<
  ProofRequestReceipt,
  'tenantId' | 'recordedAt'
>;

/**
 * First-result-wins replay store. The application layer compares every stored
 * binding before returning an exact replay; a reused request id with any
 * different binding is a conflict, never a second write.
 */
export interface ProofRequestReceiptStore {
  record(
    tenant: TenantId,
    input: ProofRequestReceiptInput,
  ): Promise<{ readonly receipt: ProofRequestReceipt; readonly created: boolean }>;
  get(
    tenant: TenantId,
    deviceId: string,
    requestId: string,
  ): Promise<ProofRequestReceipt | undefined>;
}

// ---------------------------------------------------------------------------
// Blobs (§7)
// ---------------------------------------------------------------------------

export interface BlobDeclaration {
  readonly size: number;
  readonly contentType: string;
  /** Canonical `sha256:<64 lowercase hex>` — the schema rejected anything else before this store sees it. */
  readonly contentHash: string;
}

/** What object-store metadata can actually observe at finalize (ADR-024). */
export interface BlobObservation {
  readonly observedByteSize: bigint;
  readonly observedContentType?: string;
}

export type BlobWriteResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface BlobContent {
  readonly data: Uint8Array;
  readonly contentType?: string;
}

/**
 * How a byte-proxying read can fail while the blob itself is known to exist.
 *
 * The split is about WHERE the failure landed relative to the upstream
 * response, because that is the only part a proxy can observe and the only
 * part an operator can act on: `blob_upstream_unavailable` means nothing came
 * back at all (the upstream was unreachable/refused before its response
 * started), so a retry may succeed unchanged; `blob_upstream_stream_interrupted`
 * means the response HAD started and died mid-transfer, so whatever the caller
 * already has is a truncated prefix, not a short blob.
 *
 * Both are 502 on the wire (see `BLOB_READ_ERROR_HTTP_STATUS` in
 * `handlers/blobs.ts`) — the CODE carries the distinction, not the status.
 */
export const BLOB_READ_ERROR_CODES = ['blob_upstream_unavailable', 'blob_upstream_stream_interrupted'] as const;

export type BlobReadErrorCode = (typeof BLOB_READ_ERROR_CODES)[number];

/**
 * The result of {@link BlobContentProxy.readContent}, in the same union idiom
 * as {@link BlobWriteResult}. Note what is NOT in here: not-found stays
 * `undefined` at the method's return type, so "no such blob" keeps its
 * existing 404 meaning and never has to be spelled as a failure code.
 */
export type BlobReadResult =
  | { readonly ok: true; readonly content: BlobContent }
  | { readonly ok: false; readonly code: BlobReadErrorCode };

/**
 * The capability-minting half of blobs: what EVERY composition can honestly
 * provide, whoever holds the bytes.
 *
 * Both methods are tenant-first, and both are reachable through {@link
 * TenantStores}. There is no pre-tenant method left on this port — see
 * {@link BlobContentProxy} for where the other three went and why.
 */
export interface CloudBlobStore {
  /** Mint only from an already-admitted object reservation. */
  createUpload(tenant: TenantId, reservation: StorageReservation): Promise<{ readonly blobId: string; readonly uploadUrl: string }>;
  /** Observe existence/size/type while proving this blob belongs to this reservation. */
  observeUpload(tenant: TenantId, blobId: string, reservation: StorageReservation): Promise<BlobObservation | undefined>;
  /** A presigned GET URL for a blob THIS tenant owns that has finished uploading; `undefined` otherwise — including for another tenant's blob. */
  getDownloadUrl(tenant: TenantId, blobId: string): Promise<string | undefined>;
}

/**
 * The byte-proxying half: an OPTIONAL composition input, not a port.
 *
 * These three serve the two `/byok/blobs/:id/content` routes, which exist
 * because an embedded composition has nowhere else to put
 * bytes — cloud has to carry them. A composition whose bytes live in object
 * storage (S3/R2) hands the device a presigned URL to the object store itself
 * and never sees a byte, so it cannot implement these at all.
 *
 * That is why this is a separate interface supplied at composition time rather
 * than a member of {@link CloudStores}: "this deployment cannot proxy bytes"
 * becomes a type-level fact (the proxy is simply absent) instead of three
 * methods that throw. The alternatives were both anti-patterns — a conformance
 * suite that skips three methods for one composition is a subset waiver, and
 * one that asserts a typed rejection proves nothing
 * (docs/researches/s4a-dataplane-design.md §6).
 *
 * All three are pre-tenant by construction: the `/content` routes are
 * presigned, not bearer-authed, so there is no principal in scope at all and
 * the HMAC signature over the blob id is the whole credential. They stay off
 * {@link TenantStores} for the same reason the two exceptions above do.
 *
 * A deployment supplying a proxy must also declare `blobs.contentproxy`
 * (ADR-010): the routes mount on proxy-presence AND declaration, never on
 * either alone.
 */
export interface BlobContentProxy {
  verifySignedUrl(blobId: string, action: 'put' | 'get', sig: string, exp: number): Promise<boolean>;
  /** Authoritative declared size for a signed PUT; no byte buffering precedes this lookup. */
  expectedUploadBytes(blobId: string): Promise<bigint | undefined>;
  /**
   * Claim the one upload a blob may have in flight. `undefined` means another
   * upload of this blob is in flight (409 `upload_in_progress`); otherwise the
   * returned release must run once the request ends, however it ends. Claims
   * are process memory, never persisted, so a crash cannot leave one stuck.
   */
  claimUpload(blobId: string): Promise<(() => void) | undefined>;
  writeContent(blobId: string, data: Uint8Array): Promise<BlobWriteResult>;
  /** `undefined` = no such blob (404); a `{ok:false}` result = the blob exists but its bytes could not be proxied (502, distinguished by {@link BlobReadErrorCode}). */
  readContent(blobId: string): Promise<BlobReadResult | undefined>;
}

// ---------------------------------------------------------------------------
// Inbound rate limiting (M4 Phase 4 part A's seam)
// ---------------------------------------------------------------------------

/**
 * What a debit spends: the envelopes of one `POST /byok/messages` batch,
 * charged together before the first one reaches the inbound gate (so a flood
 * of garbage-typed envelopes costs the same as a flood of well-formed ones),
 * or one authenticated device-class request at route admission.
 * `POST /byok/messages` spends only its envelopes.
 */
export type RateLimitUnit = 'envelope' | 'request';

/** A refusal always says how long until the device's budget admits it again. */
export type RateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterMs: number };

/**
 * The one per-device admission budget. Both units debit the same budget; the
 * unit lets a composition count envelopes and requests separately. A refusal
 * answers 429 with `Retry-After` derived from `retryAfterMs`. The Postgres
 * composition and the embedded server compose token buckets.
 *
 * `count` is how many units one admission charges: 1 for a request, the batch
 * length (0 to `MAX_MESSAGES_PER_BATCH`) for envelopes. A token bucket admits
 * while it holds at least one token and then charges the full `count`, even
 * past zero, so a batch larger than the burst is still admissible and the
 * debt it leaves is repaid before the device's next admission. Requiring
 * `count` tokens up front instead would refuse every batch larger than the
 * burst forever.
 */
export interface InboundRateLimiter {
  consume(tenant: TenantId, deviceId: string, unit: RateLimitUnit, count: number): Promise<RateLimitDecision>;
}

// ---------------------------------------------------------------------------
// The bundle a composition supplies
// ---------------------------------------------------------------------------

/**
 * All-or-nothing: a composition supplies every port here or it is not a
 * composition. {@link BlobContentProxy} is deliberately absent — it is an
 * optional input to `createByokCloud`, not a port, precisely so that the
 * bundle can stay all-or-nothing while byte proxying stays optional.
 *
 * `e2eeMember` is the one optional store: it is present exactly when the
 * deployment declares `e2ee.member`. It lives here, not in the
 * `createByokCloud` options, so the device directory that retires a device's
 * member state and the routes that serve it use the same store (#2267).
 */
export interface CloudStores {
  readonly approvals: TaskApprovalStore;
  readonly agentMessageDraft: AgentMessageDraftStore;
  readonly devices: DeviceDirectory;
  readonly pairingCodes: PairingCodeStore;
  readonly pairing: PairingEnrollment;
  readonly nonces: NonceStore;
  readonly dedup: InboundDedupStore;
  readonly tasks: TaskAttemptStore;
  readonly cancellations: TaskCancellationStore;
  readonly receipts: RequestReceiptStore;
  readonly steerRefusals: TaskSteerRefusalStore;
  readonly egress: AgentEgressStore;
  readonly proofReceipts: ProofRequestReceiptStore;
  readonly blobs: CloudBlobStore;
  readonly rateLimiter: InboundRateLimiter;
  readonly taskArchive: TaskArchiveStore;
  readonly e2eeMember?: E2eeMemberStore;
}

/** Names of every required port in {@link CloudStores}, in contract order. */
export const CLOUD_STORE_NAMES = [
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

export type CloudStoreName = (typeof CLOUD_STORE_NAMES)[number];

export interface ReceiptCollectExpiredInput extends CollectExpiredInput { readonly requestBefore: string; }
