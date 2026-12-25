import type { AgentMessageDraftStore } from './agent-message-draft.js';
/**
 * Layer 2 of the six-layer isolation model (§12.6.2) — the tenant-closed
 * facade a handler actually receives.
 *
 * `@byok-sdk/core`'s `stores.ts` deliberately left this undefined: it is shaped by
 * how handlers are written, and the first handlers live here. This is that
 * shape, and the two properties it exists to enforce are:
 *
 * 1. **It can only be built from an authenticated principal.** {@link
 *    tenantStoresFor} is the only constructor, and its first parameter is a
 *    `Principal` — a value that only `authenticateBearer` (`auth/bearer.ts`)
 *    mints, and only from a device ROW. There is no path from a device-supplied
 *    string to a facade.
 * 2. **No handler ever passes a `TenantId` again.** Every method below has the
 *    tenant pre-applied, so a handler cannot read `principal.tenantId` off one
 *    principal and hand a different tenant to a store. Grep the handler tree
 *    for `TenantId` and you will not find one — asserted by
 *    `src/__tests__/constraints.test.ts`.
 *
 * The three pre-tenant store methods (`resolveByDeviceId`, `redeem`, the
 * presigned blob calls) are deliberately absent from this surface: a
 * device-facing handler must not be able to reach them.
 */
import {
  MailboxStreamClosedError,
  principalTenant,
  type BoardClaimInput,
  type BoardItem,
  type BoardItemInput,
  type BoardListQuery,
  type BoardPage,
  type BoardStatusUpdateInput,
  type BoardUnclaimInput,
  type ContentHash,
  type CoreStores,
  type MailboxAdvanceCursorInput,
  type MailboxAppendInput,
  type MailboxCursorState,
  type MailboxMessage,
  type MailboxPage,
  type MailboxReadQuery,
  type MailboxRecordDeliveryInput,
  type ObjectManifestEntry,
  type ObjectReferenceInput,
  type Principal,
  type PresenceHint,
  type PresenceHintInput,
  type TenantReadiness,
  type StorageFinalizeInput,
  type StorageFinalizeResult,
  type StorageReservation,
  type StorageReservationInput,
  type TenantId,
} from '@byok-sdk/core';
import type { MailboxWake, MailboxWakeSubscription } from './mailbox-wake.js';
import { DeviceRetiredError } from './errors.js';
import type {
  TaskApprovalAwaitInput,
  TaskApprovalDecideInput,
  TaskApprovalDecideResult,
  TaskApprovalInboundResult,
  TaskApprovalRecord,
  TaskApprovalResolveLocalInput,
} from './head-approval.js';
import type { TerminalReceiptParser } from './attempt-report.js';
import type {
  BlobObservation,
  CloudStores,
  DeviceRecord,
  AgentEgressRecord,
  SteerRefusalRecord,
  StoreAgentRef,
  StoredClaimedExecutor,
  StoredHarnessInfo,
  StoredRuntimeCapabilities,
  TaskSteerRefusalStore,
  RateLimitDecision,
  RateLimitUnit,
  RequestReceipt,
  TaskAbandonRequest,
  TaskAttemptCommandInput,
  TaskAttemptCommandResult,
  TaskAttemptSettleInput,
  TaskAttemptSettleResult,
  TaskCancellationMutation,
  TaskCancellationRequest,
  TaskAttempt,
  TaskAttemptStatus,
  TaskOfferAcceptInput,
  TaskOfferAcceptResult,
} from './stores/ports.js';

export interface TenantBoundMailbox {
  /** Subscribe before reading; hints never replace durable mailbox reads. */
  watch(deviceId: string, signal: AbortSignal): MailboxWakeSubscription;
  append(input: MailboxAppendInput): Promise<MailboxMessage>;
  /** Pure read. Never advances the cursor — the daemon's next poll is the only ack. */
  readAfter(query: MailboxReadQuery): Promise<MailboxPage>;
  /** Pure read of one retained row on this device's stream (wire v7, #2009). */
  readMessage(input: { readonly deviceId: string; readonly messageId: string }): Promise<MailboxMessage | undefined>;
  recordDelivery(input: MailboxRecordDeliveryInput): Promise<MailboxCursorState>;
  advanceCursor(input: MailboxAdvanceCursorInput): Promise<MailboxCursorState>;
  readCursor(deviceId: string): Promise<MailboxCursorState>;
}

export interface TenantBoundBoard {
  create(input: BoardItemInput): Promise<BoardItem>;
  get(itemId: string): Promise<BoardItem | undefined>;
  list(query: BoardListQuery): Promise<BoardPage>;
  claim(input: BoardClaimInput): Promise<BoardItem>;
  unclaim(input: BoardUnclaimInput): Promise<BoardItem>;
  updateStatus(input: BoardStatusUpdateInput): Promise<BoardItem>;
}

export interface TenantBoundPresence {
  publish(input: PresenceHintInput): Promise<PresenceHint>;
  read(deviceId: string): Promise<PresenceHint | undefined>;
  list(): Promise<readonly PresenceHint[]>;
}

export interface TenantBoundTaskApprovals {
  awaitApproval(input: TaskApprovalAwaitInput): Promise<TaskApprovalInboundResult>;
  resolveLocal(input: TaskApprovalResolveLocalInput): Promise<TaskApprovalInboundResult>;
  decide(input: TaskApprovalDecideInput): Promise<TaskApprovalDecideResult>;
  read(taskId: string): Promise<TaskApprovalRecord | undefined>;
}

export interface TenantBoundDevices {
  get(deviceId: string): Promise<DeviceRecord | undefined>;
  list(): Promise<readonly DeviceRecord[]>;
  revoke(
    deviceId: string,
    options?: { readonly parseTerminalReceipt?: TerminalReceiptParser },
  ): Promise<void>;
  /** Persist the authenticated device's own capability snapshot. */
  recordCapabilities(input: { readonly harnesses?: readonly StoredHarnessInfo[]; readonly capabilities: readonly string[] }): Promise<DeviceRecord | undefined>;
  readiness(): Promise<TenantReadiness>;
}

export interface TenantBoundTaskAttempts {
  acceptOffer(input: TaskOfferAcceptInput): Promise<TaskOfferAcceptResult>;
  reserveAgentOffer(input: {
    readonly taskId: string;
    readonly deviceId: string;
    readonly agentRef: TaskAttempt['agentRef'];
  }): Promise<{ readonly attempt: TaskAttempt; readonly created: boolean }>;
  reserveAgentMessage(input: {
    readonly taskId: string;
    readonly deviceId: string;
    readonly messageId: string;
    readonly payloadBody: string;
  }): Promise<'reserved' | 'pending' | 'rejected'>;
  recordFirstOutput(input: { readonly taskId: string; readonly deviceId: string }): Promise<TaskAttempt | undefined>;
  readTaskAgentMessage(input: { readonly taskId: string; readonly deviceId: string }): Promise<import('./stores/ports.js').AgentMessageAdmission | undefined>;
  readAgentMessage(input: {
    readonly taskId: string;
    readonly deviceId: string;
    readonly messageId: string;
    readonly payloadBody: string;
  }): Promise<import('./stores/ports.js').AgentMessageAdmission | undefined>;
  finalizeAgentMessage(input: {
    readonly taskId: string;
    readonly deviceId: string;
    readonly messageId: string;
    readonly payloadBody: string;
    readonly terminalBody: string;
  }): Promise<import('./stores/ports.js').AgentMessageAdmission | undefined>;
  get(taskId: string): Promise<TaskAttempt | undefined>;
  getMany(taskIds: readonly string[]): Promise<readonly TaskAttempt[]>;
  countByStatus(): Promise<import('./stores/ports.js').TaskAttemptCounts>;
  list(
    query: import('./stores/ports.js').TaskAttemptListQuery,
  ): Promise<import('./stores/ports.js').TaskAttemptPage>;
  applyCommand(input: TaskAttemptCommandInput): Promise<TaskAttemptCommandResult | undefined>;
  settleAttempt(input: TaskAttemptSettleInput): Promise<TaskAttemptSettleResult | undefined>;
  claim(input: {
    readonly taskId: string;
    readonly deviceId: string;
    readonly executor: StoredClaimedExecutor;
    readonly capabilities?: StoredRuntimeCapabilities;
  }): Promise<TaskAttempt | undefined>;
  recordStatus(input: {
    readonly taskId: string;
    readonly status: TaskAttemptStatus;
    readonly agentRef: TaskAttempt['agentRef'];
    readonly terminalCause?: TaskAttempt['terminalCause'];
    readonly parseTerminalReceipt?: TerminalReceiptParser;
  }): Promise<TaskAttempt | undefined>;
}

export interface TenantBoundTaskCancellations {
  request(input: TaskCancellationRequest): Promise<TaskCancellationMutation | undefined>;
  abandon(input: TaskAbandonRequest): Promise<TaskAttempt | undefined>;
}

export interface TenantBoundDedup {
  /** Device-physical envelope ledger. */
  checkAndRecord(deviceId: string, envelopeId: string): Promise<boolean>;
  /** Strict Agent-bound envelope ledger. */
  checkAndRecordAgent(deviceId: string, agentRef: StoreAgentRef, envelopeId: string): Promise<boolean>;
}

export interface TenantBoundReceipts {
  record(input: { readonly key: string; readonly body: string }): Promise<{
    readonly receipt: RequestReceipt;
    readonly created: boolean;
  }>;
  get(key: string): Promise<RequestReceipt | undefined>;
}

export interface TenantBoundSteerRefusals {
  record(input: Parameters<TaskSteerRefusalStore['record']>[1]): ReturnType<TaskSteerRefusalStore['record']>;
  get(taskId: string, steerMessageId: string): Promise<SteerRefusalRecord | undefined>;
  list(query: Parameters<TaskSteerRefusalStore['list']>[1]): Promise<readonly SteerRefusalRecord[]>;
}

export interface TenantBoundAgentEgress {
  record(input: Omit<AgentEgressRecord, 'tenantId' | 'recordedAt'>): Promise<{
    readonly record: AgentEgressRecord;
    readonly created: boolean;
  }>;
  get(deviceId: string, agentRef: StoreAgentRef, eventId: string): Promise<AgentEgressRecord | undefined>;
}

export interface TenantBoundBlobs {
  createUpload(reservation: StorageReservation): Promise<{ readonly blobId: string; readonly uploadUrl: string }>;
  observeUpload(blobId: string, reservation: StorageReservation): Promise<BlobObservation | undefined>;
  getDownloadUrl(blobId: string): Promise<string | undefined>;
}

/** The object manifest reads and references a task needs for the blobs it names (#654). */
export interface TenantBoundObjects {
  get(hash: ContentHash): Promise<ObjectManifestEntry | undefined>;
  addReference(input: ObjectReferenceInput): Promise<ObjectManifestEntry>;
  removeReference(input: ObjectReferenceInput): Promise<ObjectManifestEntry>;
}

export interface TenantBoundQuota {
  readReservation(reservationId: string): Promise<StorageReservation | undefined>;
  reserve(input: StorageReservationInput): Promise<StorageReservation>;
  finalizeReservation(input: StorageFinalizeInput): Promise<StorageFinalizeResult>;
  abortReservation(reservationId: string): Promise<StorageReservation>;
}

export interface TenantBoundRateLimiter {
  consume(deviceId: string, unit: RateLimitUnit, count: number): Promise<RateLimitDecision>;
}

export interface TenantStores {
  readonly tenant: TenantId;
  readonly principal: Principal;
  readonly mailbox: TenantBoundMailbox;
  readonly board: TenantBoundBoard;
  readonly presence: TenantBoundPresence;
  readonly approvals: TenantBoundTaskApprovals;
  readonly agentMessageDraft: {
    apply(input: Parameters<AgentMessageDraftStore['apply']>[1]): ReturnType<AgentMessageDraftStore['apply']>;
    read(taskId: string): ReturnType<AgentMessageDraftStore['read']>;
    delete(taskId: string): Promise<void>;
  };
  readonly devices: TenantBoundDevices;
  readonly tasks: TenantBoundTaskAttempts;
  readonly cancellations: TenantBoundTaskCancellations;
  readonly dedup: TenantBoundDedup;
  readonly receipts: TenantBoundReceipts;
  readonly egress: TenantBoundAgentEgress;
  readonly steerRefusals: TenantBoundSteerRefusals;
  readonly blobs: TenantBoundBlobs;
  readonly objects: TenantBoundObjects;
  readonly quota: TenantBoundQuota;
  readonly rateLimiter: TenantBoundRateLimiter;
}

/** Every naked store a composition supplies. Only {@link tenantStoresFor} reads this. */
export interface CloudRootStores {
  readonly core: CoreStores;
  readonly cloud: CloudStores;
  readonly mailboxWake: MailboxWake;
}

const LIVE_DEDUP_MAX_SCOPES = 4_096;
const LIVE_DEDUP_MAX_IDS_PER_SCOPE = 10_000;

/**
 * Bounded process-local duplicate tracker for live-only inbound frames
 * (`task.progress` and plaintext `task.artifact`, ADR-0018). Preserves
 * duplicate suppression and observer semantics with zero database writes.
 */
export interface LiveEnvelopeDedup {
  checkAndRecord(scopeKey: string, envelopeId: string): boolean;
}

class BoundedLiveEnvelopeDedup implements LiveEnvelopeDedup {
  readonly #scopes = new Map<string, Set<string>>();

  checkAndRecord(scopeKey: string, envelopeId: string): boolean {
    let ids = this.#scopes.get(scopeKey);
    if (ids !== undefined) {
      // Refresh scope recency.
      this.#scopes.delete(scopeKey);
      this.#scopes.set(scopeKey, ids);
      if (ids.has(envelopeId)) return true;
    } else {
      ids = new Set<string>();
      this.#scopes.set(scopeKey, ids);
      while (this.#scopes.size > LIVE_DEDUP_MAX_SCOPES) {
        const oldestScope = this.#scopes.keys().next().value;
        if (oldestScope === undefined) break;
        this.#scopes.delete(oldestScope);
      }
    }
    ids.add(envelopeId);
    while (ids.size > LIVE_DEDUP_MAX_IDS_PER_SCOPE) {
      const oldestId = ids.values().next().value;
      if (oldestId === undefined) break;
      ids.delete(oldestId);
    }
    return false;
  }
}

const liveDedupByCloud = new WeakMap<CloudStores, LiveEnvelopeDedup>();
const liveDedupByTenantStores = new WeakMap<TenantStores, LiveEnvelopeDedup>();

/** Returns the bounded process-local live-frame dedup tracker scoped to `stores`. */
export function liveDedupFor(stores: TenantStores): LiveEnvelopeDedup {
  let dedup = liveDedupByTenantStores.get(stores);
  if (dedup === undefined) {
    dedup = new BoundedLiveEnvelopeDedup();
    liveDedupByTenantStores.set(stores, dedup);
  }
  return dedup;
}

export function tenantStoresFor(principal: Principal, root: CloudRootStores): TenantStores {
  const tenant = principalTenant(principal);
  const { core, cloud, mailboxWake } = root;
  let liveDedup = liveDedupByCloud.get(cloud);
  if (liveDedup === undefined) {
    liveDedup = new BoundedLiveEnvelopeDedup();
    liveDedupByCloud.set(cloud, liveDedup);
  }

  const bound: TenantStores = {
    tenant,
    principal,
    mailbox: {
      watch: (deviceId, signal) => mailboxWake.subscribe(tenant, deviceId, signal),
      append: async (input) => {
        const message = await core.mailbox.append(tenant, input).catch((refusal: unknown) => {
          if (refusal instanceof MailboxStreamClosedError) {
            throw new DeviceRetiredError(refusal.deviceId, refusal.closeCause, { cause: refusal });
          }
          throw refusal;
        });
        mailboxWake.appended(tenant, message.deviceId);
        return message;
      },
      readAfter: (query) => core.mailbox.readAfter(tenant, query),
      readMessage: (input) => core.mailbox.readMessage(tenant, input),
      recordDelivery: (input) => core.mailbox.recordDelivery(tenant, input),
      advanceCursor: (input) => core.mailbox.advanceCursor(tenant, input),
      readCursor: (deviceId) => core.mailbox.readCursor(tenant, deviceId),
    },
    board: {
      create: (input) => core.board.create(tenant, input),
      get: (itemId) => core.board.get(tenant, itemId),
      list: (query) => core.board.list(tenant, query),
      claim: (input) => core.board.claim(tenant, input),
      unclaim: (input) => core.board.unclaim(tenant, input),
      updateStatus: (input) => core.board.updateStatus(tenant, input),
    },
    presence: {
      publish: (input) => core.presence.publish(tenant, input),
      read: (deviceId) => core.presence.read(tenant, deviceId),
      list: () => core.presence.list(tenant),
    },
    approvals: {
      awaitApproval: (input) => cloud.approvals.awaitApproval(tenant, input),
      resolveLocal: (input) => cloud.approvals.resolveLocal(tenant, input),
      decide: async (input) => {
        const result = await cloud.approvals.decide(tenant, input).catch((refusal: unknown) => {
          if (refusal instanceof MailboxStreamClosedError) {
            throw new DeviceRetiredError(refusal.deviceId, refusal.closeCause, { cause: refusal });
          }
          throw refusal;
        });
        if ((result.outcome === 'committed' || result.outcome === 'replayed') && result.message !== undefined) {
          mailboxWake.appended(tenant, result.message.deviceId);
        }
        return result;
      },
      read: (taskId) => cloud.approvals.read(tenant, taskId),
    },
    agentMessageDraft: {
      apply: input => cloud.agentMessageDraft.apply(tenant, input),
      read: taskId => cloud.agentMessageDraft.read(tenant, taskId),
      delete: taskId => cloud.agentMessageDraft.delete(tenant, taskId),
    },
    devices: {
      get: (deviceId) => cloud.devices.get(tenant, deviceId),
      list: () => cloud.devices.list(tenant),
      revoke: (deviceId, options) => cloud.devices.revoke(tenant, deviceId, options),
      recordCapabilities: (input) =>
        principal.kind === 'device'
          ? cloud.devices.recordCapabilities(tenant, {
              deviceId: principal.deviceId,
              capabilities: input.capabilities,
              ...(input.harnesses === undefined ? {} : { harnesses: input.harnesses }),
            })
          : Promise.resolve(undefined),
      readiness: () => cloud.devices.readiness(tenant, core.presence),
    },
    tasks: {
      acceptOffer: async (input) => {
        const accepted = await cloud.tasks.acceptOffer(tenant, input).catch((refusal: unknown) => {
          if (refusal instanceof MailboxStreamClosedError) {
            throw new DeviceRetiredError(refusal.deviceId, refusal.closeCause, { cause: refusal });
          }
          throw refusal;
        });
        if (accepted.outcome === 'accepted') mailboxWake.appended(tenant, accepted.message.deviceId);
        return accepted;
      },
      reserveAgentOffer: (input) => cloud.tasks.reserveAgentOffer(tenant, input),
      reserveAgentMessage: (input) => cloud.tasks.reserveAgentMessage(tenant, input),
      recordFirstOutput: (input) => cloud.tasks.recordFirstOutput(tenant, input),
      readTaskAgentMessage: (input) => cloud.tasks.readTaskAgentMessage(tenant, input),
      readAgentMessage: (input) => cloud.tasks.readAgentMessage(tenant, input),
      finalizeAgentMessage: (input) => cloud.tasks.finalizeAgentMessage(tenant, input),
      get: (taskId) => cloud.tasks.get(tenant, taskId),
      getMany: (taskIds) => cloud.tasks.getMany(tenant, taskIds),
      list: (query) => cloud.tasks.list(tenant, query),
      countByStatus: () => cloud.tasks.countByStatus(tenant),
      applyCommand: (input) => cloud.tasks.applyCommand(tenant, input),
      settleAttempt: (input) => cloud.tasks.settleAttempt(tenant, input),
      claim: (input) => cloud.tasks.claim(tenant, input),
      recordStatus: (input) => cloud.tasks.recordStatus(tenant, input),
    },
    cancellations: {
      request: async (input) => {
        const mutation = await cloud.cancellations.request(tenant, input);
        if (mutation?.message !== undefined) mailboxWake.appended(tenant, mutation.message.deviceId);
        return mutation;
      },
      abandon: (input) => cloud.cancellations.abandon(tenant, input),
    },
    dedup: {
      checkAndRecord: (deviceId, envelopeId) => cloud.dedup.checkAndRecord(tenant, deviceId, envelopeId),
      checkAndRecordAgent: (deviceId, agentRef, envelopeId) =>
        cloud.dedup.checkAndRecordAgent(tenant, deviceId, agentRef, envelopeId),
    },
    receipts: {
      record: (input) => cloud.receipts.record(tenant, input),
      get: (key) => cloud.receipts.get(tenant, key),
    },
    egress: {
      record: (input) => cloud.egress.record(tenant, input),
      get: (deviceId, agentRef, eventId) => cloud.egress.get(tenant, deviceId, agentRef, eventId),
    },
    steerRefusals: {
      record: (input) => cloud.steerRefusals.record(tenant, input),
      get: (taskId, steerMessageId) => cloud.steerRefusals.get(tenant, taskId, steerMessageId),
      list: (query) => cloud.steerRefusals.list(tenant, query),
    },
    blobs: {
      createUpload: (reservation) => cloud.blobs.createUpload(tenant, reservation),
      observeUpload: (blobId, reservation) => cloud.blobs.observeUpload(tenant, blobId, reservation),
      getDownloadUrl: (blobId) => cloud.blobs.getDownloadUrl(tenant, blobId),
    },
    objects: {
      get: (hash) => core.objects.get(tenant, hash),
      addReference: (input) => core.objects.addReference(tenant, input),
      removeReference: (input) => core.objects.removeReference(tenant, input),
    },
    quota: {
      readReservation: (reservationId) => core.quota.readReservation(tenant, reservationId),
      reserve: (input) => core.quota.reserve(tenant, input),
      finalizeReservation: (input) => core.quota.finalizeReservation(tenant, input),
      abortReservation: (reservationId) => core.quota.abortReservation(tenant, reservationId),
    },
    rateLimiter: {
      consume: (deviceId, unit, count) => cloud.rateLimiter.consume(tenant, deviceId, unit, count),
    },
  };
  liveDedupByTenantStores.set(bound, liveDedup);
  return bound;
}
