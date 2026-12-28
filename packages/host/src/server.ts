import { ProjectionWaiters } from './projection-waiters.js';
export { listenLoopback } from './loopback.js';
export type { LoopbackPortStore, LoopbackHandler, LoopbackListenerOptions, LoopbackListener } from './loopback.js';
import type { AgentMessageDraftEvent } from './types.js';
export type { AgentMessageDraftEvent } from './types.js';
import { WakeScheduler } from './wakes/scheduler.js';
import type { WakeRecord, WakeScheduleInput, WakeScheduleResult } from '@byok-sdk/store';
export {
  WAKE_MAX_FUTURE_MS,
  WakeClosedError,
  WakeConflictError,
  WakeHookMissingError,
  WakeInputError,
} from '@byok-sdk/store';
export type {
  DueWake,
  WakeConsumer,
  WakeInputErrorCode,
  WakeRecord,
  WakeScheduleInput,
  WakeScheduleResult,
} from '@byok-sdk/store';
import { MaintenanceScheduler, assertMaintenanceInterval, DEFAULT_MAINTENANCE_INTERVAL_MS } from './maintenance-scheduler.js';
import { ByokCloudError, type MaintenanceReport } from '@byok-sdk/store';
import { DEFAULT_MAINTENANCE_LIMIT, resolveRetentionPolicy } from '@byok-sdk/store/internal';
import { DEFAULT_LONG_POLL_HOLD_MS, DEFAULT_MAX_BLOB_SIZE_BYTES } from './cloud.js';
export type { AgentExecutionInput } from './agent-execution.js';
import { Hono } from 'hono';
import {
  type PairingCodeInfo,
  type PendingApproval,
  type SteerRefusalRecord,
  type TaskApprovalRecord,
  type TaskAttempt,
} from '@byok-sdk/store';
import { TASK_ATTEMPT_ACTIVE_STATUSES, TASK_ATTEMPT_STATUSES, pendingApproval } from '@byok-sdk/store/internal';
import type { AgentExecutionInput } from './agent-execution.js';
import { agentHomeProjectionRequestKey } from './agent-home-projections.js';
import { createHmacTokenSigner } from './auth/tokens.js';
import { createWebCrypto } from './auth/web-crypto.js';
import { capabilityDeclarationForPorts } from './capabilities.js';
import { type ByokCloud, type EnqueuedOffer, createByokCloud } from './cloud.js';
import { INBOUND_REFUSAL_REASONS, type InboundRefusalReason } from './inbound.js';
import {
  type TerminalResult,
  encodeCanonicalRunMailbox,
  parseCanonicalTerminalReceipt,
} from './terminal-result.js';
import { TASK_STATES, type TaskState } from '@byok-sdk/kernel';
import {
  type AgentHomeProjectionPayload,
  AgentHomeProjectionPayloadSchema,
  type AgentMessageDispositionPayload,
  type AgentMessagePublishPayload,
  type AgentRef,
  AgentRefSchema,
  type ClaimedExecutor,
  type InputImageBlobRef,
  VERSION,
} from '@byok-sdk/wire';
import {
  AgentContentReadPayloadSchema,
  BYOK_CAPABILITIES_PATH,
  InputImagesSchema,
  MOST_IMAGE_BYTES,
  byokBlobContentPath,
  pairDeviceDigest,
  readSteerRefusalReason,
} from '@byok-sdk/wire/internal';
import { LiveProgressBuffer } from './live-progress.js';
import { TaskEventRelay } from './relay.js';
import { toMachineInfo, toTaskResult, toTaskSnapshot, taskStateOf } from './snapshot.js';
import { composeFacadeStores, serverTenantId } from '@byok-sdk/store/sqlite';
import { assertEmbeddedInputImages, createImageUploads, InputImageUploadError } from './embedded-input-images.js';
export { InputImageUploadError } from './embedded-input-images.js';
import { approvePendingApproval, createTaskHandle, noteAbandoned, rejectPendingApproval } from './task-handle.js';
import { readTaskEvents, type TaskEventDeps, type TaskEventFacts, type TaskEventSources } from './task-events.js';
import {
  registerHostMcpTaskContext,
  resolveHostMcpTaskContext,
  validateHostMcpTaskContextOption,
} from './task-assertion.js';
export { HostMcpTaskAssertionError, verifyHostMcpTaskAssertion } from './task-assertion.js';
export type {
  HostMcpTaskAssertionErrorCode,
  HostMcpTaskContextOptions,
  VerifyHostMcpTaskAssertionInput,
} from './task-assertion.js';
export type { DeviceAssertionReplayAuthority } from '@byok-sdk/store';
export type { AuthenticatedTaskAssertion } from './device-assertion-auth.js';
import type {
  ByokServerEvent,
  AgentContentReadRequest,
  AgentHomeProjectionRequest,
  AgentHomeProjectionStatusReadback,
  AgentEgressReceipt,
  CreateByokServerOptions,
  DispatchInput,
  HubStats,
  MachineInfo,
  ServerTaskEvent,
  SteerRefusal,
  TaskEventEntry,
  TaskHandle,
  TaskSnapshot,
  UploadInputImage,
} from './types.js';

export type {
  ByokServerEvent,
  AgentContentReadRequest,
  AgentHomeProjectionRequest,
  AgentHomeProjectionStatusReadback,
  AgentEgressReceipt,
  ByokServerStorage,
  AgentResumeDispatchInput,
  CreateByokServerOptions,
  DispatchInput,
  HubStats,
  MachineInfo,
  ServerTaskEvent,
  SteerRefusal,
  TaskEventEntry,
  TaskHandle,
  TaskResult,
  TaskSnapshot,
  UploadInputImage,
} from './types.js';
export { TaskEventsUnavailableError } from './types.js';
export type { PendingApproval, TaskApprovalRecord } from '@byok-sdk/store';
export type { TaskOfferReadback } from './cloud.js';
export type { InboundRefusalReason } from './inbound.js';
export { pendingApproval } from '@byok-sdk/store/internal';
/**
 * M5 (approval targeting, docs/protocol.md §5.3): `TaskHandle.approve`/`reject`'s
 * `opts.approvalId` targeting throws this when the id names an approval the
 * task has already superseded, so a caller needs it to `instanceof`-check and
 * inspect the two ids. Re-exported from `@byok-sdk/cloud`, which owns the gate
 * both the embedded and the hosted surface are decided by — one class, one
 * `instanceof` that works across both.
 */
export { StaleApprovalError } from '@byok-sdk/store';
/**
 * S0 (GAP-002): `TaskHandle.steer` throws this when the runtime that claimed
 * the task cannot be steered, when the task isn't running, or when it's already
 * terminal. The GATE is the kernel's — it reads the claim-time capability
 * snapshot and nothing else — and so is the `code`. The CLASS is this
 * package's, because it carries `state: TaskState`, the wire vocabulary this
 * surface speaks and the kernel deliberately has no field for. See
 * `task-handle.ts` for the full reasoning and for why `SteerRejectionCode` and
 * {@link StaleApprovalError} stay kernel re-exports.
 */
export { SteerRejectedError } from './task-handle.js';
export type { SteerRejectionCode } from './steer-control.js';
/**
 * Auth v2 types an embedder needs to talk about devices and tokens. All owned
 * by `@byok-sdk/cloud` now — this package no longer has an auth plane of its
 * own to keep in agreement with one.
 */
export type { TenantId } from '@byok-sdk/kernel';
export type { DeviceRecord, PairingCodeInfo } from '@byok-sdk/store';
export type { AccessTokenClaims, TokenSigner } from './auth/tokens.js';
export { createHmacTokenSigner } from './auth/tokens.js';
export {
  SqliteOwnershipError,
  SqliteSchemaError,
  SqliteUnavailableError,
} from '@byok-sdk/store/sqlite';
export type { SqliteSchemaErrorCode } from '@byok-sdk/store/sqlite';
export { inspectSqliteStore } from '@byok-sdk/store/sqlite';
export type { RateLimiterOptions } from '@byok-sdk/store';

/** Default page of `tasks.listSteerRefusals`. */
const DEFAULT_STEER_REFUSAL_PAGE = 100;

function toSteerRefusal(record: SteerRefusalRecord): SteerRefusal {
  return { messageId: record.steerMessageId, reason: readSteerRefusalReason(record.reason), at: record.recordedAt, revision: record.revision };
}

/**
 * Default presence lease beyond one long-poll hold: a poll renews presence once,
 * when it starts, so a device must re-poll within this slack after a full hold
 * (reconnect, retry jitter) to stay connected.
 */
const DEFAULT_PRESENCE_GRACE_MS = 15_000;
/** Bytes of HMAC secret minted when an embedder supplies no {@link TokenSigner}. */
const TOKEN_SECRET_BYTES = 32;
/** Page size `tasks.list()` uses when the caller names none. */
export const DEFAULT_TASK_PAGE_LIMIT = 100;

/** Input to {@link ByokServer.pairing.createPairingCode}. */
export interface CreatePairingCodeInput {
  /**
   * The product the redeeming device pairs into. Must be this instance's own
   * `productId`: an embedded server serves exactly one product, and a code for
   * some other product would mint a device every bearer-authed route then
   * refuses (`instanceProductId`, `@byok-sdk/cloud`). Fail closed rather than
   * silently issuing an unusable code.
   *
   * The TENANT is not a parameter: it is derived from `productId` once, at
   * construction (`serverTenantId`, `stores.ts`), because this surface has no
   * second tenant to name.
   */
  readonly productId: string;
  /** Overrides the default single-use code lifetime. */
  readonly ttlMs?: number;
}

/** One bounded page of this server's tasks. */
export interface TaskPage {
  readonly tasks: readonly TaskSnapshot[];
  /**
   * Pass as the next call's `cursor`. ABSENT means the walk is over — a caller
   * stops on absence, not on an empty page, so a page that exactly fills
   * `limit` with nothing after it still terminates.
   */
  readonly nextCursor?: string;
}

/** Query for {@link ByokServer.tasks.list}. */
export interface TaskListQuery {
  /** Maximum snapshots in the page. Defaults to {@link DEFAULT_TASK_PAGE_LIMIT}. */
  readonly limit?: number;
  /** The `nextCursor` from the previous page; absent starts at the beginning. */
  readonly cursor?: string;
}

/** The object `createByokServer` returns — the SaaS-embedder-facing surface. */
export interface ByokServer {
  readonly wakes: {
    schedule(input: WakeScheduleInput): Promise<WakeScheduleResult>;
    /** Deletes only queued wakes. False for an in-flight wake means it was not cancelled; a rejection/deadline still retries it. */
    cancel(dedupKey: string): Promise<boolean>;
    /** Unfinished wakes, ordered by availableAt then wakeId. */
    pending(): Promise<readonly WakeRecord[]>;
  };
  /** Hono app exposing every device route, plus the opt-in `/healthz`. Mount it, or use its `.fetch` with `@hono/node-server`. */
  hono: Hono;
  pairing: {
    /** Mint a single-use pairing code for this server's product and tenant (docs/protocol.md §6.1). */
    createPairingCode(input: CreatePairingCodeInput): Promise<PairingCodeInfo>;
  };
  /** Submit one fresh Agent execution: persist the input first; a delivered taskId conflicts (`agent_task_already_exists`), recover via `tasks.offer`. */
  readonly executions: {
    /** Persist input before submitting; use tasks.offer for exact recovery after a conflict. */
    submit(input: AgentExecutionInput): Promise<EnqueuedOffer>;
  };
  dispatch(input: DispatchInput): Promise<TaskHandle>;
  /** Enqueue one capability-gated, exact-identity content-read request. */
  requestAgentContentRead(input: AgentContentReadRequest): Promise<void>;
  /** Enqueue one task-free, exact-device Agent-home projection. */
  enqueueAgentHomeProjection(input: AgentHomeProjectionRequest): Promise<AgentHomeProjectionStatusReadback>;
  /** Durable desired-state and terminal-outcome readback for one exact device-and-Agent request. */
  readAgentHomeProjection(
    deviceId: string,
    agentRef: AgentRef,
    requestId: string,
  ): Promise<AgentHomeProjectionStatusReadback | undefined>;
  /** Wait without polling for durable terminal readback. Unknown requests return undefined; abort or server close rejects. */
  awaitAgentHomeProjection(
    deviceId: string, agentRef: AgentRef, requestId: string, options?: { signal?: AbortSignal },
  ): Promise<AgentHomeProjectionStatusReadback | undefined>;
  tasks: {
    /** Canonical durable attempt, including cancellation intent; not a resource-release observation. */
    attempt(taskId: string): Promise<TaskAttempt | undefined>;
    /** Durable ADR-0019 head approval record (`head`, pending request, verdicts), or `undefined` if none recorded. */
    approval(taskId: string): Promise<TaskApprovalRecord | undefined>;
    get(taskId: string): Promise<TaskSnapshot | undefined>;
    /** Actual device terminal, independently of Host cancellation or home release. */
    deviceTerminal(taskId: string): Promise<import('./terminal-result.js').DeviceTerminal | undefined>;
    /** Immutable kernel offer readback for verifying a persisted host binding. No transport seq is inferred. */
    offer(taskId: string): Promise<import('./cloud.js').TaskOfferReadback | undefined>;
    /** Stream display-only suffixes through the frozen Agent binding. */
    messageDraft(taskId: string, deviceId: string, agentRef: AgentRef, options?: { after?: import('@byok-sdk/store').AgentMessageDraftCursor; signal?: AbortSignal }): AsyncIterable<AgentMessageDraftEvent>;
    /** Discover the unique message and its pending/final disposition through the frozen Agent binding. */
    agentMessage(taskId: string, deviceId: string, agentRef: AgentRef): Promise<import('./task-agent-message.js').TaskAgentMessage | undefined>;
    /** Exact SDK message decision; pending is undefined and corrupt persisted evidence throws. */
    messageDisposition(taskId: string, deviceId: string, payload: AgentMessagePublishPayload): Promise<AgentMessageDispositionPayload | undefined>;
    /**
     * Request cancellation through the kernel without a process-owned
     * TaskHandle. With `ifUnclaimed`, a task a device has already claimed is
     * left running and nothing is recorded (`ByokCloud.cancelTask`).
     */
    cancel(taskId: string, reason?: string, options?: { readonly ifUnclaimed?: true }): Promise<void>;
    /** Settle a task no device will finish through the kernel (`ByokCloud.abandonTask`), without a process-owned TaskHandle. */
    abandon(taskId: string, cause: import('@byok-sdk/store').TaskAbandonCause): Promise<void>;
    /**
     * Approve the task's pending approval without a process-owned TaskHandle,
     * such as a task `executions.submit` created. The same decision and
     * refusals as {@link TaskHandle.approve}.
     */
    approve(taskId: string, opts?: { approvalId?: string }): Promise<void>;
    /** Reject the task's pending approval; the same decision and refusals as {@link TaskHandle.reject}. */
    reject(taskId: string, reason?: string, opts?: { approvalId?: string }): Promise<void>;
    /**
     * Follow one task: its state, the pending head approval request, durable
     * steer refusals, and bounded in-memory live progress/artifacts (ADR-0018).
     * Durable state, head approval, and steer refusals survive a SQLite
     * restart; live progress is in-memory only and starts empty on restart.
     *
     * Each read window yields the pending approval request when it is new, the
     * steer refusals not yet yielded, the state when it changed, then live
     * progress entries in revision order. Every read, `from: 'state'` included,
     * starts with all of the task's recorded steer refusals. State is
     * the current fact, coalesced: a reader that was not reading while a task
     * moved through several states sees only where it is now. A terminal state
     * comes last, after the refusals and live entries were read past it, and ends
     * the feed; a refusal recorded later reads from {@link tasks.readSteerRefusal}.
     *
     * The read starts after `after`; with `from: 'state'`, at the pending
     * request and current state, followed only by live progress buffered from
     * then on; otherwise at the current state followed by all retained live
     * progress. An `events_truncated` entry stands for live progress evicted
     * before the reader reached it (ring bounds or server restart); its cursor
     * resumes at the start of what is retained. Ends at the terminal, when
     * `signal` aborts, or when the server closes.
     *
     * The first `next()` throws, before any entry: a `TypeError` when both
     * `after` and `from` are given, `ByokCloudError` `task_not_found` for an
     * unknown task, or {@link TaskEventsUnavailableError} `cursor_unknown` for
     * a cursor this server did not hand out for this task.
     */
    events(taskId: string, options?: { after?: string; from?: 'state'; signal?: AbortSignal }): AsyncIterable<TaskEventEntry>;
    /**
     * The device's refusal of the steer `messageId` (the id
     * {@link TaskHandle.steer} resolved with), or `undefined` when none was
     * recorded. The first report is the fact; a replay does not change it.
     */
    readSteerRefusal(taskId: string, messageId: string): Promise<SteerRefusal | undefined>;
    /**
     * The task's steer refusals with `revision > afterRevision` (default 0),
     * ascending, at most `limit` (default 100). Reads the refusals a device
     * reported after the task's event feed ended.
     */
    listSteerRefusals(taskId: string, options?: { afterRevision?: number; limit?: number }): Promise<readonly SteerRefusal[]>;
    /**
     * One bounded page, keyset-paged by task id. Paged rather than "all of
     * them" because the underlying store is: an unbounded `list()` would have
     * to walk every page internally and hand back a snapshot that was never
     * consistent at any single instant.
     */
    list(query?: TaskListQuery): Promise<TaskPage>;
  };
  /** Trusted embedder access to this instance's blobs. */
  blobs: {
    /** Upload and commit one image for dispatch or steer. No device credential is required. */
    uploadInputImage(input: UploadInputImage): Promise<InputImageBlobRef>;
    getDownloadUrl(blobId: string): Promise<string | undefined>;
  };
  /** Reliable Agent egress receipt readback. */
  egress: {
    get(deviceId: string, agentRef: AgentRef, eventId: string): Promise<AgentEgressReceipt | undefined>;
  };
  machines: {
    list(): Promise<MachineInfo[]>;
  };
  events: {
    subscribe(): AsyncIterable<ByokServerEvent>;
  };
  /**
   * Device revocation (§6.3) — server-side only, no wire message. Revoking a
   * device DELETES its registration, so its next `/byok/challenge`,
   * `/byok/token`, or authed HTTP call gets a 401 — the same answer as for a
   * device id that was never registered — and its only recourse is to re-run
   * `/byok/pair`. The device-scoped state the row owned (outstanding challenge
   * nonces, presence, inbound dedup) is deleted with it; what the device DID
   * (tasks, receipts) is history and survives.
   *
   * DEVICE-ID ONLY. The hosted control plane's own revocation is tenant-first
   * (a tenant may only revoke a device it owns), but an embedded server owns
   * exactly ONE tenant and binds it here itself: `TenantId` is a branded type an
   * embedder cannot mint, and nothing on this surface — `ByokServer`,
   * `MachineInfo`, `PairingCodeInfo` — hands one back, so a tenant-first
   * parameter would make this method uncallable from outside the package rather
   * than safer. The scoping it provided is unchanged, just not the caller's to
   * state: a device id this server does not know resolves to nothing and is a
   * silent no-op.
   */
  devices: {
    revoke(deviceId: string): Promise<void>;
  };
  maintenance: { runNow(): Promise<MaintenanceReport> };
  /**
   * Release what this instance holds: open task event and draft reads, the
   * relay's wake-ups, and the connection observations. Call it on shutdown so
   * nothing keeps the process alive or leaks a handle in tests; safe to call
   * more than once. Drain pending store calls before releasing the selected
   * storage authority; await this before opening the SQLite file again.
   */
  close(): Promise<void>;
  /**
   * A plain, serializable snapshot of this server's current state. See
   * {@link HubStats} for the field-by-field contract.
   *
   * One store aggregate, an active-attempt page walk, then one approval read
   * per active attempt. No process-local task counts or startup history scan.
   * This is a multi-read observation, not a transaction snapshot; see HubStats.
   *
   * Deliberately in-process only: never exposed over HTTP by this SDK itself (see
   * `CreateByokServerOptions.healthzRoute`); an embedder that wants any of it
   * surfaced remotely builds its own authenticated route around this method.
   */
  stats(): Promise<HubStats>;
}

/**
 * Embedded reference coordinator: a thin façade over `@byok-sdk/cloud`'s
 * kernel, composed against the explicitly selected embedded stores.
 *
 * What that means concretely — and it is the whole point of WP3B — is that this
 * package owns NO coordination semantics any more. Pairing, tokens, the inbound
 * gate, task ownership, first-terminal-wins, approvals, steering, cancellation,
 * long-poll redelivery and the `cursor_too_old` floor are all the kernel's, and
 * a device cannot tell this from a hosted deployment. What is left here is the
 * embedded shape: one product, one tenant, a `TaskHandle` for hosts that want
 * one, an in-process notification relay, and the observability an embedder used
 * to get from the hub.
 *
 * The SQLite file of `storage` persists approval timelines, request receipts, the device directory and six
 * coordination interfaces whose contracts cross a process restart; all other
 * ports are process-local, and a restart loses them.
 */
export function createByokServer(opts: CreateByokServerOptions): ByokServer {
  if (opts.storage?.kind !== 'sqlite') {
    throw new TypeError("createByokServer requires the `storage` option: { kind: 'sqlite', path }.");
  }
  const policy = resolveRetentionPolicy(opts.maintenance?.policy);
  const maintenanceIntervalMs = opts.maintenance?.intervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
  assertMaintenanceInterval(maintenanceIntervalMs);
  const maintenanceLimit = opts.maintenance?.limit ?? DEFAULT_MAINTENANCE_LIMIT;
  if (!Number.isSafeInteger(maintenanceLimit) || maintenanceLimit < 1 || maintenanceLimit > 5000) throw new ByokCloudError('maintenance_invalid_input', 'Maintenance limit must be from 1 to 5000.');
  validateHostMcpTaskContextOption(opts.hostMcpTaskContext);
  const startedAtMs = Date.now();
  const tenant = serverTenantId(opts.productId);
  const maxBlobSizeBytes = opts.maxBlobSizeBytes ?? DEFAULT_MAX_BLOB_SIZE_BYTES;
  const longPollHoldMs = opts.longPollHoldMs ?? DEFAULT_LONG_POLL_HOLD_MS;
  const presenceTtlMs = opts.presenceTtlMs ?? longPollHoldMs + DEFAULT_PRESENCE_GRACE_MS;
  // A lease no longer than one hold would expire a healthy device mid-poll.
  if (!Number.isSafeInteger(presenceTtlMs) || presenceTtlMs <= longPollHoldMs) {
    throw new Error(
      `presenceTtlMs must be an integer greater than longPollHoldMs (${longPollHoldMs}); got ${presenceTtlMs}`,
    );
  }

  const inboundRefusals = Object.fromEntries(INBOUND_REFUSAL_REASONS.map((reason) => [reason, 0])) as Record<InboundRefusalReason, number>;
  const liveProgress = new LiveProgressBuffer();
  const relay = new TaskEventRelay();

  const composition = composeFacadeStores({
    tenant,
    maxBlobSizeBytes,
    storage: opts.storage,
    crypto: createWebCrypto(),
    protocolVersion: VERSION,
    blobContentPath: byokBlobContentPath,
    deviceDigest: pairDeviceDigest,
    parseTerminalReceipt: parseCanonicalTerminalReceipt,
    mailboxEncoder: encodeCanonicalRunMailbox,
    ...(opts.rateLimit === undefined ? {} : { rateLimit: opts.rateLimit }),
    presenceTtlMs,
    ...(opts.wake === undefined ? {} : { wake: opts.wake }),
    onRateLimited: (deviceId, at) => relay.emitServerEvent({ kind: 'device.rate_limited', deviceId, at }),
  });

  const wakes = new WakeScheduler(composition.wakes, opts.wake);

  const tokenSigner =
    opts.tokenSigner ??
    createHmacTokenSigner(
      globalThis.crypto.getRandomValues(new Uint8Array(TOKEN_SECRET_BYTES)),
      composition.clock,
    );

  const taskContext = resolveHostMcpTaskContext(opts.hostMcpTaskContext, composition.deviceAssertionReplay);
  const deviceAssertionReplay = taskContext?.replay ?? composition.deviceAssertionReplay;
  const projectionWaiters = new ProjectionWaiters();
  // The declaration is derived from the ports and opt-in task context switch, so the two cannot drift (#1096).
  const ports = { blobContentProxy: composition.blobContentProxy };
  const uploadInputImage = createImageUploads(composition, tenant, Math.min(MOST_IMAGE_BYTES, maxBlobSizeBytes));
  const cloud: ByokCloud = createByokCloud({
    core: composition.core,
    cloud: composition.cloud,
    ...ports,
    proofReceiptRetention: { authority: composition.proofReceiptAuthority },
    ...(deviceAssertionReplay === undefined ? {} : { deviceAssertionReplay }),
    crypto: composition.crypto,
    tokenSigner,
    clock: composition.clock,
    capabilities: capabilityDeclarationForPorts(
      ports,
      1,
      taskContext === undefined ? undefined : { includeHostMcpTaskContext: true },
    ),
    // S1: the product this instance serves is part of every bearer-authed
    // route's decision, not just of the pairing claims.
    instanceProductId: opts.productId,
    observer: {
      onAgentHomeProjectionCompleted: (readback) => {
        if (readback.tenantId === tenant) projectionWaiters.notify(
          agentHomeProjectionRequestKey(readback.deviceId, readback.agentRef, readback.requestId));
      },
      onInboundCommitted: (input) => {
        const { envelope } = input;
        const taskId = envelope.task_id;
        if (taskId !== undefined) {
          if (envelope.type === 'task.progress' && 'events' in envelope.payload) {
            liveProgress.pushProgress(taskId, envelope.payload.events);
            composition.taskEventsWake.changed(tenant, taskId);
          } else if (envelope.type === 'task.artifact' && envelope.payload.sealed === undefined) {
            liveProgress.pushArtifact(taskId, envelope.payload);
            composition.taskEventsWake.changed(tenant, taskId);
          } else if (
            envelope.type === 'task.complete' ||
            envelope.type === 'task.fail' ||
            envelope.type === 'task.decline' ||
            envelope.type === 'task.cancelled'
          ) {
            liveProgress.markClosed(taskId);
          }
        }
        relay.onInboundCommitted(input);
      },
      onInboundRefused: ({ reason }) => { inboundRefusals[reason] += 1; },
    },
    ...(opts.agentMessage === undefined ? {} : { agentMessage: opts.agentMessage }),
    ...(opts.publicRouteLimiter === undefined ? {} : { publicRouteLimiter: opts.publicRouteLimiter }),
    maxBlobSizeBytes,
    longPollHoldMs,
    presenceTtlMs,
    // Transport observations and heartbeat publications renew the same lease.
    presenceMinimumIntervalMs: 0,
    mailboxWake: composition.mailboxWake,
  });

  const hono = new Hono();
  if (opts.healthzRoute === true) {
    // Deliberately UNAUTHENTICATED and minimal: a liveness probe must not need
    // a device credential, and the body carries no device ids and no counts.
    // `stats()` is the richer surface and is never routed anywhere by this SDK.
    hono.get('/healthz', (c) => c.json({ ok: true, uptimeMs: Date.now() - startedAtMs }, 200));
  }
  if (opts.publicRouteLimiter !== undefined) {
    const limiter = opts.publicRouteLimiter;
    hono.get(BYOK_CAPABILITIES_PATH, async (c) => {
      if (!(await limiter({ method: 'GET', path: BYOK_CAPABILITIES_PATH }, c.req.raw))) {
        return c.json({ error: 'rate limit exceeded' }, 429);
      }
      return cloud.fetch(c.req.raw);
    });
  }
  // Everything else IS the kernel. Mounted as a fallthrough rather than
  // re-declared route by route so this package can never publish a route the
  // kernel does not serve, or shadow one it does.
  hono.all('*', (c) => cloud.fetch(c.req.raw));

  async function readPending(taskId: string): Promise<PendingApproval | undefined> {
    return pendingApproval(await cloud.readApproval(tenant, taskId));
  }

  async function readTerminal(taskId: string): Promise<TerminalResult | undefined> {
    return cloud.readTaskResult(tenant, taskId);
  }

  async function projectTaskReads(attempt: TaskAttempt) {
    const [approval, terminal, offer] = await Promise.all([
      cloud.readApproval(tenant, attempt.taskId),
      readTerminal(attempt.taskId),
      cloud.readTaskOffer(tenant, attempt.taskId),
    ]);
    const pending = pendingApproval(approval);
    return { snapshot: toTaskSnapshot(attempt, pending, terminal, offer), pending };
  }

  async function projectTask(attempt: TaskAttempt): Promise<TaskSnapshot> {
    return (await projectTaskReads(attempt)).snapshot;
  }

  /**
   * The state `byok.tasks.get(taskId)` would report right now.
   *
   * Deliberately routed through `projectTask` rather than re-deriving it: a
   * refused steer reports the same `TaskState` the snapshot does, because it is
   * literally the snapshot's, read at the moment of the refusal.
   */
  async function readTaskState(taskId: string): Promise<{ state: TaskState; at: string; executor?: ClaimedExecutor } | undefined> {
    const attempt = await cloud.readTaskAttempt(tenant, taskId);
    if (attempt === undefined) return undefined;
    const { state, updatedAt, claimedExecutor } = await projectTask(attempt);
    return { state, at: updatedAt, ...(claimedExecutor === undefined ? {} : { executor: claimedExecutor }) };
  }

  /**
   * The state `tasks.get` would report and the pending head approval it read,
   * with the request as an `await_approval` event when it is a plaintext one;
   * a sealed request has no plaintext event.
   */
  async function readEventFacts(taskId: string): Promise<TaskEventFacts | undefined> {
    const attempt = await cloud.readTaskAttempt(tenant, taskId);
    if (attempt === undefined) return undefined;
    const { snapshot, pending } = await projectTaskReads(attempt);
    if (pending === undefined) return { state: snapshot.state, at: snapshot.updatedAt };
    const request: ServerTaskEvent | undefined =
      pending.summary !== undefined
        ? { kind: 'await_approval', summary: pending.summary, approvalId: pending.approvalId }
        : undefined;
    return {
      state: snapshot.state,
      at: snapshot.updatedAt,
      approval: { revision: pending.revision, ...(request === undefined ? {} : { request }) },
    };
  }

  // An in-flight exclusion only; persisted task and receipt stores own identity.
  const dispatching = new Set<string>();
  /**
   * #654: this server builds plaintext offers from named fields only, so a
   * `sealing` or `sealed` key passed through a type cast would be dropped and
   * the task would run in plaintext. Refuse it, as the cloud plaintext lanes do.
   */
  function refuseSealedFields(input: unknown): void {
    if (input !== null && typeof input === 'object' && ('sealing' in input || 'sealed' in input)) {
      throw new ByokCloudError('coordination_input_invalid', 'this server has no sealed dispatch; sealing and sealed are refused');
    }
  }
  async function dispatchWithIdentity(input: DispatchInput): Promise<TaskHandle> {
    // Before the snapshot: a spread drops an inherited or non-enumerable key.
    refuseSealedFields(input);
    const submission = { ...input };
    const taskId = submission.taskId;
    if (taskId === undefined) return dispatchInternal(submission);
    if (typeof taskId !== 'string' || taskId.length === 0) throw new ByokCloudError('coordination_input_invalid', 'taskId must be a non-empty string');
    if (dispatching.has(taskId)) throw new ByokCloudError('coordination_input_invalid', 'dispatch for this taskId is already in progress; retain the original binding');
    dispatching.add(taskId);
    try { return await dispatchInternal(submission); }
    finally { dispatching.delete(taskId); }
  }

  async function readInputImages(input: unknown) {
    const parsed = InputImagesSchema.safeParse(input);
    if (!parsed.success) {
      throw new ByokCloudError('coordination_input_invalid', 'Input images must contain 1–16 valid image references.');
    }
    await assertEmbeddedInputImages(composition.embeddedBlobs, tenant, parsed.data, maxBlobSizeBytes);
    return parsed.data;
  }

  async function dispatchInternal(
    input: DispatchInput,
  ): Promise<TaskHandle> {
    const { sessionRef, agentRef, egressPolicy, messageEgress, terminalProjection,
      homeAccess, agentMemory, agentMessageContext, target, requiredToolsets, requiredSkills } = input;
    if (messageEgress === undefined && agentMessageContext !== undefined) {
      throw new ByokCloudError('coordination_input_invalid', 'agentMessageContext requires messageEgress');
    }

    if (messageEgress !== undefined && egressPolicy === undefined) {
      throw new ByokCloudError('coordination_input_invalid', 'Agent message egress requires the typed Agent egress offer path');
    }

    const deviceId = input.deviceId;
    if (typeof deviceId !== 'string' || deviceId.length === 0) {
      throw new ByokCloudError('coordination_input_invalid', 'dispatch requires an explicit deviceId (non-empty string)');
    }

    const images = input.images === undefined ? undefined : await readInputImages(input.images);
    const common = { instruction: input.instruction, target, ...(images === undefined ? {} : { images }) };

    // A known id lets the relay exist before enqueue can make the offer
    // observable. Inbound claim/terminal traffic racing append is buffered by
    // the dispatching relay feed and delivered once the offer succeeds.
    const taskId = input.taskId ?? globalThis.crypto.randomUUID();
    relay.provision(taskId);
    let enqueued: EnqueuedOffer;
    try {
      enqueued = await (async () => {
        if (egressPolicy !== undefined) {
          return cloud.enqueueAgentEgressOffer(tenant, deviceId, {
            taskId,
            payload: {
              ...common,
              session: { mode: 'resume', sessionRef },
              agentRef,
              egressPolicy,
              ...(terminalProjection === undefined ? {} : { terminalProjection }),
              ...(homeAccess === undefined ? {} : { homeAccess }),
              ...(agentMemory === undefined ? {} : { agentMemory }),
              ...(messageEgress === undefined ? {} : { messageEgress }),
              ...(requiredToolsets === undefined ? {} : { requiredToolsets }),
              ...(requiredSkills === undefined ? {} : { requiredSkills }),
            },
            ...(agentMessageContext === undefined ? {} : { agentMessageContext }),
          });
        }
        return cloud.enqueueAgentOffer(tenant, deviceId, {
          taskId,
          payload: {
            ...common,
            agentRef,
            session: { mode: 'resume', sessionRef },
            ...(terminalProjection === undefined ? {} : { terminalProjection }),
            ...(homeAccess === undefined ? {} : { homeAccess }),
            ...(agentMemory === undefined ? {} : { agentMemory }),
            ...(requiredToolsets === undefined ? {} : { requiredToolsets }),
            ...(requiredSkills === undefined ? {} : { requiredSkills }),
          },
        });
      })();
    } catch (error) {
      relay.abort(taskId);
      throw error;
    }

    // The feed reports the original delivery timestamp. Snapshots use the
    // immutable offer receipt's creation instant, even after a restart.
    const createdAt = enqueued.envelope.ts;
    relay.noteDispatched(enqueued.taskId, createdAt);
    return handleFor(enqueued.taskId);
  }

  // close() waits for tracked host operations before releasing their storage.
  const readShutdown = new AbortController();
  const liveStoreOperations = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    liveStoreOperations.add(operation);
    return operation.finally(() => { liveStoreOperations.delete(operation); });
  }
  async function listSteerRefusals(taskId: string, afterRevision: number, limit: number): Promise<readonly SteerRefusal[]> {
    const records = await cloud.listSteerRefusals(tenant, { taskId, afterRevision, limit });
    return records.map(toSteerRefusal);
  }

  const eventSources: TaskEventSources = {
    readFacts: (taskId) => track(readEventFacts(taskId)),
    readLiveProgress: (taskId, after) => liveProgress.read(taskId, after),
    liveGeneration: () => liveProgress.generation,
    readSteerRefusals: (taskId, afterRevision, limit) => track(listSteerRefusals(taskId, afterRevision, limit)),
  };
  const eventDeps: TaskEventDeps = { relay, tenant, sources: eventSources, wake: composition.taskEventsWake, shutdown: readShutdown.signal };

  function handleFor(taskId: string): TaskHandle {
    return createTaskHandle(taskId, {
      ...eventDeps,
      tenant,
      cloud,
      readInputImages,
      readState: readTaskState,
      readResult: (id) => track(readTerminal(id).then(toTaskResult)),
    });
  }

  const scheduler = new MaintenanceScheduler(async () => {
    const report = await cloud.runMaintenance({ tenant, now: composition.clock.now().toISOString(), policy, limit: maintenanceLimit });
    relay.emitServerEvent(report.steps.some(step => step.status === 'failed') ? { kind: 'maintenance.failed', report } : { kind: 'maintenance.completed', report });
    return report;
  }, maintenanceIntervalMs, (error) => relay.emitServerEvent({ kind: 'maintenance.failed', errorCode: error instanceof ByokCloudError ? error.code : 'maintenance_step_failed' }));
  async function readAgentHomeProjection(deviceId: string, agentRef: AgentRef, requestId: string): Promise<AgentHomeProjectionStatusReadback | undefined> {
    // The durable request lookup is exact to the device and AgentRef. The
    // stored request remains the authority for the projection hash.
    const stored = await composition.cloud.receipts.get(
      tenant,
      agentHomeProjectionRequestKey(deviceId, agentRef, requestId),
    );
    if (stored === undefined) return undefined;
    let desired: AgentHomeProjectionPayload;
    try {
      desired = AgentHomeProjectionPayloadSchema.parse(JSON.parse(stored.body));
    } catch {
      return undefined;
    }
    return cloud.getAgentHomeProjectionStatus(tenant, deviceId, {
      requestId: desired.requestId,
      agentRef: desired.agentRef,
      projectionHash: desired.projectionHash,
    });
  }

  let closePromise: Promise<void> | undefined;
  function close(): Promise<void> {
    readShutdown.abort();
    projectionWaiters.stop();
    return closePromise ??= Promise.all([scheduler.close(), wakes.close()])
      .finally(async () => {
        await Promise.allSettled(liveStoreOperations);
        await projectionWaiters.drain();
        relay.stop();
        liveProgress.clear();
        await composition.close();
      })
      .then(() => undefined);
  }

  const server: ByokServer = {
    wakes: {
      schedule: input => wakes.schedule(input),
      cancel: key => wakes.cancel(key),
      pending: () => wakes.pending(),
    },
    hono,

    pairing: {
      // `async`, not a plain function that throws: the declared contract is a
      // promise, and a guard that threw synchronously would refuse a
      // cross-product mint through a channel no `await`/`.catch()` caller of a
      // promise-returning method handles. Fail closed, on the same channel as
      // every other failure of this method.
      async createPairingCode(input: CreatePairingCodeInput): Promise<PairingCodeInfo> {
        if (input.productId !== opts.productId) {
          throw new Error(
            `pairing code product ${input.productId} does not match this server's product ${opts.productId}`,
          );
        }
        return cloud.createPairingCode(tenant, {
          productId: input.productId,
          ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
        });
      },
    },

    dispatch(input: DispatchInput): Promise<TaskHandle> {
      return dispatchWithIdentity(input);
    },

    async requestAgentContentRead(input: AgentContentReadRequest): Promise<void> {
      const payload = AgentContentReadPayloadSchema.parse(input.payload);
      await cloud.enqueueAgentContentRead(tenant, input.deviceId, { payload });
    },

    async enqueueAgentHomeProjection(
      input: AgentHomeProjectionRequest,
    ): Promise<AgentHomeProjectionStatusReadback> {
      const payload = AgentHomeProjectionPayloadSchema.parse(input.payload);
      return (await cloud.enqueueAgentHomeProjection(tenant, input.deviceId, payload)).status;
    },

    readAgentHomeProjection,
    async awaitAgentHomeProjection(deviceId, agentRef, requestId, options = {}) {
      const exactAgent = AgentRefSchema.parse(agentRef);
      const key = agentHomeProjectionRequestKey(deviceId, exactAgent, requestId);
      return projectionWaiters.wait(key, () => readAgentHomeProjection(deviceId, exactAgent, requestId), options.signal);
    },

    executions: {
      async submit(input) {
        if (input === null || input === undefined) return cloud.submitAgentExecution(tenant, input);
        const { taskId } = input;
        if (dispatching.has(taskId)) throw new ByokCloudError('coordination_input_invalid', 'submission for this taskId is already in progress; retain the original binding');
        dispatching.add(taskId);
        try {
          relay.provision(taskId);
          let submission = input;
          if (input.payload?.images !== undefined) {
            refuseSealedFields(input.payload);
            const images = await readInputImages(input.payload.images);
            submission = { ...input, payload: { ...input.payload, images } };
          }
          const enqueued = await cloud.submitAgentExecution(tenant, submission);
          relay.noteDispatched(taskId, enqueued.envelope.ts);
          return enqueued;
        } catch (error) {
          relay.abort(taskId);
          throw error;
        } finally {
          dispatching.delete(taskId);
        }
      },
    },

    tasks: {
      attempt(taskId) { return cloud.readTaskAttempt(tenant, taskId); },
      approval(taskId) { return cloud.readApproval(tenant, taskId); },
      deviceTerminal(taskId) { return cloud.readDeviceTerminal(tenant, taskId); },
      offer(taskId) { return cloud.readTaskOffer(tenant, taskId); },
      async *messageDraft(taskId, deviceId, agentRef, options = {}) {
        const signal = options.signal === undefined ? readShutdown.signal : AbortSignal.any([options.signal, readShutdown.signal]);
        let cursor = options.after;
        const observed: { gap?: number; overflow?: number } = {};
        while (!signal.aborted) {
          let wake!: () => void;
          const changed = new Promise<void>(resolve => { wake = resolve; });
          // Subscribe before the read to close the read-to-wait race.
          const unsubscribe = relay.watch(taskId, wake);
          signal.addEventListener('abort', wake, { once: true });
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const draft = await track(cloud.readTaskAgentMessageDraft(tenant, deviceId, taskId, agentRef, cursor));
            if (draft === undefined || signal.aborted) return;
            if (draft.text !== '') yield { kind: 'append', revision: draft.revision, offset: draft.offset, text: draft.text };
            if (signal.aborted) return;
            cursor = { revision: draft.revision, offset: draft.byteCount };
            if (draft.state === 'ended' || draft.state === 'discarded') {
              yield { kind: draft.state };
              return;
            }
            if ((draft.state === 'overflow' || draft.state === 'gap') && observed[draft.state] !== draft.revision) {
              observed[draft.state] = draft.revision;
              if (draft.state === 'overflow') yield { kind: 'overflow', revision: draft.revision, byteCount: draft.byteCount };
              else yield { kind: 'gap', revision: draft.revision };
            }
            if (signal.aborted) return;
            await Promise.race([changed, new Promise<void>(resolve => { timer = setTimeout(resolve, 250); })]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
            signal.removeEventListener('abort', wake);
            unsubscribe();
          }
        }
      },
      agentMessage(taskId, deviceId, agentRef) { return cloud.readTaskAgentMessage(tenant, deviceId, taskId, agentRef); },
      messageDisposition(taskId, deviceId, payload) {
        return cloud.readAgentMessageDisposition(tenant, deviceId, taskId, payload);
      },
      async cancel(taskId, reason, options) {
        const attempt = await cloud.cancelTask(tenant, taskId, reason, options);
        if (attempt.cancellation !== undefined) {
          liveProgress.markClosed(taskId);
          relay.noteHostTransition(taskId, 'Cancelled', attempt.cancellation.requestedAt);
        }
      },
      async abandon(taskId, cause) {
        liveProgress.markClosed(taskId);
        noteAbandoned(relay, await cloud.abandonTask(tenant, taskId, cause), cause);
      },
      approve(taskId, opts) { return approvePendingApproval({ tenant, cloud, relay }, taskId, opts); },
      reject(taskId, reason, opts) { return rejectPendingApproval({ tenant, cloud, relay }, taskId, reason, opts); },
      events(taskId, options) { return readTaskEvents(eventDeps, taskId, options); },
      async readSteerRefusal(taskId, messageId) {
        const record = await cloud.readSteerRefusal(tenant, taskId, messageId);
        return record === undefined ? undefined : toSteerRefusal(record);
      },
      listSteerRefusals(taskId, options = {}) {
        return listSteerRefusals(taskId, options.afterRevision ?? 0, options.limit ?? DEFAULT_STEER_REFUSAL_PAGE);
      },
      async get(taskId: string): Promise<TaskSnapshot | undefined> {
        const attempt = await cloud.readTaskAttempt(tenant, taskId);
        return attempt === undefined ? undefined : projectTask(attempt);
      },
      async list(query: TaskListQuery = {}): Promise<TaskPage> {
        const page = await cloud.listTaskAttempts(tenant, {
          limit: query.limit ?? DEFAULT_TASK_PAGE_LIMIT,
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        });
        return {
          tasks: await Promise.all(page.attempts.map((attempt) => projectTask(attempt))),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
      },
    },

    blobs: {
      async uploadInputImage(input) {
        if (readShutdown.signal.aborted) throw new InputImageUploadError('server_closed');
        return track(uploadInputImage(input));
      },
      getDownloadUrl(blobId: string): Promise<string | undefined> {
        return composition.cloud.blobs.getDownloadUrl(tenant, blobId);
      },
    },

    egress: {
      async get(deviceId: string, agentRef: AgentRef, eventId: string): Promise<AgentEgressReceipt | undefined> {
        const record = await cloud.readAgentEgress(tenant, deviceId, AgentRefSchema.parse(agentRef), eventId);
        return record === undefined
          ? undefined
          : {
              deviceId: record.deviceId,
              payload: record.payload,
              receiptId: record.receiptId,
              recordedAt: record.recordedAt,
            };
      },
    },

    machines: {
      async list(): Promise<MachineInfo[]> {
        const [devices, readiness] = await Promise.all([cloud.listDevices(tenant), cloud.readTenantReadiness(tenant)]);
        const byDeviceId = new Map(devices.map((device) => [device.deviceId, device]));
        return readiness.devices.map((device) => {
          const record = byDeviceId.get(device.deviceId);
          return toMachineInfo({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            harnesses: record?.harnesses,
            capabilities: record?.capabilities,
          }, device.presence);
        });
      },
    },

    events: {
      subscribe: () => relay.serverEvents(),
    },

    devices: {
      async revoke(deviceId: string): Promise<void> {
        // §6.3: a tenant can only revoke a device it owns. This server owns one
        // tenant and supplies it here, so a device id belonging to nobody
        // addresses nothing and touches nothing.
        await cloud.revokeDevice(tenant, deviceId);
      },
    },

    maintenance: { runNow: () => scheduler.runNow() },
    close,

    async stats(): Promise<HubStats> {
      // Aggregate settled rows FIRST. A kernel-settled row cannot subsequently
      // appear in the active walk; reversing these reads can count it twice.
      const aggregate = await cloud.countTaskAttempts(tenant);
      const active: TaskAttempt[] = [];
      let cursor: string | undefined;
      do {
        const page = await cloud.listTaskAttempts(tenant, {
          limit: 100,
          active: true,
          ...(cursor === undefined ? {} : { cursor }),
        });
        active.push(...page.attempts);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      const pending = await Promise.all(active.map((attempt) => readPending(attempt.taskId)));
      const taskCountsByState = Object.fromEntries(TASK_STATES.map((state) => [state, 0])) as Record<TaskState, number>;
      for (const status of TASK_ATTEMPT_STATUSES) {
        if (!TASK_ATTEMPT_ACTIVE_STATUSES.some((activeStatus) => activeStatus === status)) {
          taskCountsByState[taskStateOf(status, false, false)] += aggregate.byStatus[status];
        }
      }
      taskCountsByState[taskStateOf('cancel_requested', true, false)] += aggregate.cancellationRequested;
      active.forEach((attempt, index) => {
        taskCountsByState[taskStateOf(attempt.status, attempt.cancellation !== undefined, pending[index] !== undefined)] += 1;
      });

      return {
        connectedDeviceCount: (await cloud.readTenantReadiness(tenant)).observedPresenceCount,
        taskCountsByState,
        envelopesIn: composition.counters.envelopesIn,
        dedupDrops: composition.counters.dedupDrops,
        rateLimitEvents: composition.counters.rateLimitEvents,
        inboundRefusals: { ...inboundRefusals },
        uptimeMs: Date.now() - startedAtMs,
      };
    },
  };

  if (taskContext !== undefined) {
    const serverStartedAtMs = taskContext.enforceStartFloor ? composition.clock.now().getTime() : undefined;
    registerHostMcpTaskContext(server, {
      tenant,
      productId: opts.productId,
      devices: composition.cloud.devices,
      crypto: composition.crypto,
      clock: composition.clock,
      replay: taskContext.replay,
      ...(serverStartedAtMs === undefined ? {} : { serverStartedAtMs }),
      cloud,
      isClosed: () => readShutdown.signal.aborted,
      track,
    });
  }

  return server;
}
