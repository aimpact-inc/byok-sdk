/**
 * The stores for devices: how they pair and log in, and what a Host keeps for them beside the runs.
 *
 * Every method is async, and its first parameter is the tenant. {@link DeviceDirectory.resolveByDeviceId},
 * {@link DeviceDirectory.tokenHolder}, {@link DeviceDirectory.revocations} and {@link PairingEnrollment} are the exceptions: a device that logs in names only
 * its id, a pairing code finds its tenant itself, and a Host finishes the revocations of all tenants. No route can
 * call the first two.
 */
import type { CollectExpiredInput, CollectExpiredResult, InstallationId, TenantId } from '@byok-sdk/kernel';
import type { AgentMessageDraftStore } from '../agent-message-draft.js';
import type { E2eeMemberStore } from '../e2ee-member.js';
import type { PresenceStore, TenantReadiness } from '../presence.js';
import type { StorageReservation } from '../quota.js';

// ---------------------------------------------------------------------------
// What the stores keep, without the types of the wire
// ---------------------------------------------------------------------------

/** The Agent of a draft. */
export interface StoreAgentRef {
  readonly agentId: string;
  readonly profileRevision: string;
}

/** What one harness of a device can do. */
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

// ---------------------------------------------------------------------------
// Device directory
// ---------------------------------------------------------------------------

export interface DeviceRecord {
  readonly tenantId: TenantId;
  readonly productId: string;
  readonly deviceId: InstallationId;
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
  readonly deviceId: InstallationId;
  readonly deviceName: string;
  readonly devicePublicKey: string;
  readonly proofKeyId: string;
  readonly proofKeyEpoch: number;
  /**
   * Optional client-hashed physical machine identity from `PairRequest`. When
   * present, `register` ends the access of the device that this tenant and
   * product had for the same value, with the cause `device_superseded`, so one
   * physical machine is one device per product. It names no tenant and no product of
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
}

/**
 * The outcome of {@link DeviceDirectory.register}. `conflict` carries the
 * `pairDeviceDigest` of the machine's current device, `null` when it has none,
 * and means nothing was written.
 */
export type DeviceRegistrationResult =
  | { readonly outcome: 'registered'; readonly device: DeviceRecord }
  | { readonly outcome: 'conflict'; readonly currentDeviceDigest: string | null };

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
 * A device loses its access when it is revoked, or when its machine pairs again (superseded). Both are one commit with
 * the change of the registration, in every composition:
 *
 * 1. With an open run, or a row of `DEVICE_ROW_AREAS`, the device keeps its row with the cause. No reader finds such a
 *    row but {@link DeviceDirectory.revocations}. The Host closes the runs, empties the rows and then calls
 *    {@link DeviceDirectory.forget}. Without any of them the row goes at once.
 * 2. Its presence, its challenge nonces and the state of its member go too ({@link DeviceScopedStores}), and only once
 *    the change is durable: in the same transaction where those stores share its storage, otherwise after the commit and
 *    before the next change starts. A change that fails deletes none of it.
 *
 * The used ids of its assertions stay until the assertions expire. They refuse a second use, so without them an
 * assertion that was used before would count again when the same id registers with the same key (#2264).
 *
 * These stores do not look at the registration when they write. A write that was let in just before can so come back
 * just after, and expires by its TTL.
 */
/** SHA-256 hash of a random opaque bearer access token and its expiry epoch in milliseconds. */
export interface AccessToken {
  readonly hash: Uint8Array;
  readonly expiresAt: bigint;
}

export interface DeviceDirectory {
  /**
   * Registers the device. With `input.machineId` it also ends the access of the device that this machine had before in
   * this tenant and product, with the cause `device_superseded`: one machine is one device.
   *
   * With `input.machineId`, the fence check of `expectedDeviceDigest`, the
   * supersession and the insert are one atomic section per (tenant, product,
   * machineId): two registrations of one machine never both read the same
   * current device. A mismatch answers `conflict` with no write. Without
   * `machineId` it never ends the access of another device.
   */
  register(tenant: TenantId, input: DeviceRegistration): Promise<DeviceRegistrationResult>;
  /** The row `tenant` owns under `deviceId` — `undefined` including when the device exists under a DIFFERENT tenant. */
  get(tenant: TenantId, deviceId: string): Promise<DeviceRecord | undefined>;
  /**
   * Ends the access of a device with the cause `device_revoked`. Afterwards every read answers as it does for a device
   * that was never registered.
   *
   * What hangs on the device goes whether or not there was a row, so the same call again finishes one that failed, and
   * removes what a write brought back that ran beside it. A device of another tenant is not touched.
   *
   * Nobody can repeat the call for a device that lost its machine to a new one, because the caller of `register` does
   * not know it. When a store rejects after the registration committed, `register` rejects, and the presence and the
   * nonces of that device expire by their TTL.
   */
  revoke(tenant: TenantId, deviceId: string): Promise<void>;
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
  /** For `POST /byok/challenge` and `POST /byok/token`, where the device names no tenant. */
  resolveByDeviceId(deviceId: string): Promise<DeviceRecord | undefined>;
  /**
   * Stores the SHA-256 hash of an opaque bearer token for an active device and sweeps expired tokens.
   * Throws `RangeError` if `token.hash.byteLength !== 32`. Returns `false` if the device is unknown or revoked.
   */
  putToken(tenant: TenantId, deviceId: InstallationId, token: AccessToken, now: bigint): Promise<boolean>;
  /**
   * Pre-tenant bearer lookup: returns the active device whose stored token hash matches and has
   * `expiresAt > now`, or `undefined` for any invalid, expired, revoked, or ambiguous hash.
   */
  tokenHolder(hash: Uint8Array, now: bigint): Promise<DeviceRecord | undefined>;
}

// ---------------------------------------------------------------------------
// Pairing codes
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
  readonly deviceId: InstallationId;
  readonly deviceName: string;
  readonly devicePublicKey: string;
  readonly proofKeyId: string;
  readonly proofKeyEpoch: number;
  readonly machineId?: string;
  /** The `PairRequest` fence, as {@link DeviceRegistration.expectedDeviceDigest}. Never part of the completion binding. */
  readonly expectedDeviceDigest: string | null;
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
  /** Deletes every nonce issued to (tenant, deviceId), used or not. Called when its registration ends. */
  deleteDevice(tenant: TenantId, deviceId: string): Promise<void>;
}

/** The stores whose state for a device goes with its registration (see {@link DeviceDirectory}). */
export interface DeviceScopedStores {
  readonly presence: Pick<PresenceStore, 'deleteDevice'>;
  readonly nonces: Pick<NonceStore, 'deleteDevice'>;
  /** The composition's `CloudStores.e2eeMember`, the same instance; absent when it has none. */
  readonly e2eeMember?: Pick<E2eeMemberStore, 'deleteDevice'>;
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
 * Every method is tenant-first. What a presigned route needs, which has no tenant, is in {@link BlobContentProxy}.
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
 * the HMAC signature over the blob id is the whole credential.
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
 * optional input to `App`, not a port, precisely so that the
 * bundle can stay all-or-nothing while byte proxying stays optional.
 *
 * `e2eeMember` is the one optional store: it is present exactly when the
 * deployment declares `e2ee.member`. It lives here, not in the
 * options of `App`, so the device directory that deletes a device's
 * member state and the routes that serve it use the same store (#2267).
 */
export interface CloudStores {
  readonly agentMessageDraft: AgentMessageDraftStore;
  readonly devices: DeviceDirectory;
  readonly pairingCodes: PairingCodeStore;
  readonly pairing: PairingEnrollment;
  readonly nonces: NonceStore;
  readonly proofReceipts: ProofRequestReceiptStore;
  readonly blobs: CloudBlobStore;
  readonly rateLimiter: InboundRateLimiter;
  readonly e2eeMember?: E2eeMemberStore;
}

/** Names of every required port in {@link CloudStores}, in contract order. */
export const CLOUD_STORE_NAMES = [
  'agentMessageDraft',
  'devices',
  'pairingCodes',
  'pairing',
  'nonces',
  'proofReceipts',
  'blobs',
  'rateLimiter',
] as const;

export type CloudStoreName = (typeof CLOUD_STORE_NAMES)[number];
