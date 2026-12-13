import type { CapabilityFlag, HarnessInfo } from '@byok-sdk/protocol';
import type {
  AgentContentReadPayload,
  AgentHomeProjectionPayload,
  AgentHomeProjectionReadback,
  AgentEventOrUnknown,
  AgentEgressPolicy,
  AgentEgressReliablePayload,
  AgentMessageEgressRequirement,
  AgentMessageServerContext,
  AgentMessagePublishPlainPayload,
  AgentRef,
  BlobRef,
  BYOK_CAPABILITIES_PATH,
  ClaimedExecutor,
  ExecutionTarget,
  InputImageBlobRef,
  RuntimeCapabilities,
  SteerRefusalReasonReading,
  TaskApprovalResolvedPayload,
  TaskArtifactPayload,
  TaskDeclineCodeReading,
  TaskFailureReading,
  TaskState,
  ToolsetId,
  SkillId,
  TerminalProjectionSelection,
  TerminalAgentHomeMemoryChange,
  AgentHomeAccess,
  AgentMemorySelection,
} from '@byok-sdk/protocol';
import type { InboundRefusalReason, MaintenanceReport, RetentionPolicy, TaskAbandonCause, TenantId, TokenSigner } from '@byok-sdk/cloud';
import type { WakeConsumer } from './wakes/types.js';
import type { RateLimiterOptions } from './rate-limiter.js';
import type { HostMcpTaskContextOptions } from './task-assertion.js';

/** One input image in the trusted embedder's process. */
export interface UploadInputImage {
  readonly bytes: Uint8Array;
  readonly contentType: InputImageBlobRef['mediaType'];
}

/** Mutually-exclusive storage authority for the embedded reference server. */
export type ByokServerStorage =
  | { readonly kind: 'memory' }
  | {
      readonly kind: 'sqlite';
      /** File-backed SQLite database. `:memory:` is accepted for tests only. */
      readonly path: string;
      /** Lifetime of signed blob upload/download URLs. Default 15 minutes. */
      readonly urlTtlMs?: number;
    };

/** Options for {@link createByokServer}. */
export interface CreateByokServerOptions {
  maintenance?: { readonly policy?: Partial<RetentionPolicy>; readonly intervalMs?: number; readonly limit?: number };
  /**
   * Identifies which product this server instance serves. Checked against the
   * `productId` a daemon announces in `conn.hello` — one daemon process is
   * always scoped to one product (see plan: "一产品一 daemon 进程"), so a
   * mismatched daemon is rejected at handshake time.
   */
  productId: string;
  /**
   * Embedded storage authority. Defaults to process-local memory. SQLite is
   * selected explicitly and fails closed if it cannot be opened; it never
   * falls back to memory.
   */
  storage?: ByokServerStorage;
  /** Device-side one-shot wakes, at least once. Host must durably deduplicate even overlapping retries. */
  wake?: WakeConsumer;
  /** How long `GET /byok/events` holds an empty poll open before returning, ms (§8). Default ~50s; override for tests. */
  longPollHoldMs?: number;
  /**
   * Presence lease, ms: a device is connected while its last observation
   * (`conn.hello`, any accepted envelope, or the start of a `GET /byok/events`
   * poll) is at most this old. Default `longPollHoldMs + 15_000`. Must exceed
   * `longPollHoldMs`, because a held poll does not renew the lease; construction
   * throws otherwise. Presence is discovery only; dispatch never reads it.
   */
  presenceTtlMs?: number;
  /** Per-product blob size ceiling in bytes (§7). Default 100MB. */
  maxBlobSizeBytes?: number;
  /** Override the reference {@link TokenSigner} (e.g. an org-wide/KMS-backed signer). */
  tokenSigner?: TokenSigner;
  /**
   * M4 Phase 4 (part A): the one per-device token bucket. The cloud kernel
   * charges a `POST /byok/messages` batch one token per envelope before the
   * first one reaches its inbound gate, so a flood of garbage-typed envelopes
   * costs the same budget as a flood of well-formed ones and a refused batch
   * applies nothing, and one token per authenticated device route request
   * (each `GET /byok/events` poll, presence, board, blob grant, ...). An
   * admission needs one token and then charges its whole count, so a batch
   * larger than `burst` overdraws the bucket rather than never fitting.
   * Defaults: 50 tokens/s sustained, burst 100 (see `rate-limiter.ts`).
   *
   * Exceeding it never drops silently: the occurrence counts in
   * {@link HubStats.rateLimitEvents} (per REFUSED admission), and the first
   * refusal of an episode emits a `device.rate_limited`
   * {@link ByokServerEvent} — coalesced per episode, re-armed only by a later
   * successful consume by the same device. Enforcement on the wire is a
   * whole-request `429` with `Retry-After` (seconds until the bucket holds a
   * token again). The presigned blob content routes carry no device principal
   * and are not on this bucket.
   */
  rateLimit?: RateLimiterOptions;
  /**
   * Admission hook for the unauthenticated public routes (`POST /byok/pair`,
   * `POST /byok/challenge`, `POST /byok/token`, and `GET /byok/capabilities`).
   * Forwarded to `createByokCloud` for the three auth routes and enforced at
   * the Hono layer in front of `GET /byok/capabilities` (`429`
   * `{ error: 'rate limit exceeded' }` when returning `false`). Absent means no
   * limit on public routes; `GET /healthz` (when enabled) is unaffected.
   */
  readonly publicRouteLimiter?: (
    route:
      | import('@byok-sdk/cloud').LimitedPublicRoute
      | { readonly method: 'GET'; readonly path: typeof BYOK_CAPABILITIES_PATH },
    request: Request,
  ) => boolean | Promise<boolean>;
  /**
   * M4 Phase 4 (part B.2): opt-in `GET /healthz` liveness route layered on the
   * Hono app in front of the kernel — deliberately unauthenticated (no bearer
   * check) and carrying no sensitive data (no device ids, no counts), just
   * `{ok:true, uptimeMs}`, because a container orchestrator's liveness probe
   * must not need a device credential. Server-local rather than a kernel route
   * because it reports deployment liveness, not coordination. Default `false`
   * (no route mounted at all). `ByokServer.stats()` (richer detail) is never
   * exposed over HTTP by this SDK regardless of this flag — an embedder that
   * wants that surfaced remotely builds its own authenticated route around
   * it.
   */
  healthzRoute?: boolean;
  /**
   * Product-owned, authenticated task destination consumer.
   *
   * The cloud kernel's admission shape verbatim (`ByokCloudOptions.agentMessage`,
   * `@byok-sdk/cloud`): async, and carrying the tenant the message was
   * authenticated under. This façade forwards the hook to the kernel unchanged
   * rather than wrapping a second shape around it — one contract, documented in
   * one place. Delivery is at least once: the product must durably deduplicate
   * exact message identity and return its original decision on replay, including
   * concurrent calls and retries after an uncertain commit.
   * A one-shot break for embedders (WP3B §6); there is no adapter.
   */
  agentMessage?: {
    consume(input: {
      readonly tenant: TenantId;
      readonly deviceId: string;
      readonly taskId: string;
      readonly context: AgentMessageServerContext;
      readonly payload: AgentMessagePublishPlainPayload;
    }): Promise<{
      readonly outcome: 'accepted' | 'held' | 'refused';
      readonly reasonCode?: string;
    }>;
  };
  /**
   * Opt-in switch for the task-scoped host MCP tool-authority lane
   * (`byok-task-assertion-v1`, spec §8). Off by default: `host-mcp-task-context`
   * is withheld from the capability declaration and `verifyHostMcpTaskAssertion`
   * fails closed. When `{ enabled: true }` is set, `host-mcp-task-context` is
   * derived inside `capabilityDeclarationForPorts` and task assertions verify
   * against this server's device directory, replay authority, active executions,
   * and frozen offers.
   */
  hostMcpTaskContext?: HostMcpTaskContextOptions;
}

/** Fields shared by every {@link DispatchInput} variant. */
interface DispatchInputBase {
  /** Pre-persisted execution identity. Requires explicit deviceId; retries may report a kernel conflict. */
  taskId?: string;
  instruction: string;
  /**
   * What the device runs: a built-in runtime, a model lane, a custom harness,
   * or `{ lane: 'auto' }` for the device's own preference order. Per-task
   * `target.effort` and harness `target.modelId` require `task-execution-options`.
   */
  target: ExecutionTarget;
  /** Committed input blob refs. Requires a device advertising `input-images`. */
  images?: InputImageBlobRef[];
  /** Explicit target; registered offline devices may receive queued work. */
  deviceId: string;
  /** Logical device-local MCP toolsets required for this task; never executable definitions. */
  requiredToolsets?: ToolsetId[];
  /** Logical device-local skills required for this task; never local paths or pack contents. */
  requiredSkills?: SkillId[];
  /**
   * An explicit, consumed Agent egress policy. It travels on the distinct
   * egress-aware Agent offer.
   */
  egressPolicy?: AgentEgressPolicy;
  /** Distinct user-visible message lane; independent of activity egress. */
  messageEgress?: AgentMessageEgressRequirement;
  /** Exact offer-scoped terminal projection authority. */
  terminalProjection?: TerminalProjectionSelection;
  /**
   * `memory-reader` runs this Agent task in its own run directory beside
   * other readers and at most one writer. Requires `agentRef` and a device
   * that advertises `agent-home-readers`; the kernel refuses it otherwise,
   * before the task exists. Absent means a writer.
   */
  homeAccess?: AgentHomeAccess;
  /**
   * The Agent memory of this one task: `none`, `read`, `read-write`,
   * `read-if-admitted` (`read` when the daemon admits the memory MCP, else
   * `none`; the device must also advertise `agent-memory-read-if-admitted`) or
   * `read-write-if-admitted` (`read-write` when admitted, else `none`; the
   * device must also advertise `agent-memory-read-write-if-admitted`).
   * Requires `agentRef` and a device that advertises `agent-memory-selection`;
   * the kernel refuses it otherwise, before the task exists. `read-write` or
   * `read-write-if-admitted` with `homeAccess: 'memory-reader'` is refused
   * before the task exists. Absent keeps the daemon admission.
   */
  agentMemory?: AgentMemorySelection;
  /** Host-only product destination/freshness authority; never serialized to the daemon. */
  agentMessageContext?: AgentMessageServerContext;
}

/**
 * Agent resume dispatch: an explicit durable Agent identity plus the exact
 * session being resumed, sent as a `task.offer` with `session.mode: 'resume'`.
 * A fresh Agent execution is not a dispatch; it has the single authority
 * `executions.submit`. The runtime refuses a missing `sessionRef` regardless of
 * the static type.
 */
export interface AgentResumeDispatchInput extends DispatchInputBase {
  agentRef: AgentRef;
  sessionRef: string;
}

/** Input to {@link ByokServer.dispatch}. */
export type DispatchInput = AgentResumeDispatchInput;

/** Host control-plane input for one exact content-read request. */
export interface AgentContentReadRequest {
  readonly deviceId: string;
  readonly payload: AgentContentReadPayload;
}

/** Host control-plane input for one exact task-free Agent-home projection. */
export interface AgentHomeProjectionRequest {
  readonly deviceId: string;
  readonly payload: AgentHomeProjectionPayload;
}

/** Reference-server readback. The default implementation is process-local only. */
export type AgentHomeProjectionStatusReadback = AgentHomeProjectionReadback;

/** First-write-wins reference-server readback for a reliable Agent egress item. */
export interface AgentEgressReceipt {
  readonly deviceId: string;
  readonly payload: AgentEgressReliablePayload;
  readonly receiptId: string;
  readonly recordedAt: string;
}

/** Outcome of a task that reached a terminal state. */
export interface TaskResult {
  state: Extract<TaskState, 'Complete' | 'Failed' | 'Cancelled'>;
  /** Every `progress` text of the task, joined with no separator. */
  summary?: string;
  /**
   * The runtime's closing reply, projected verbatim from
   * `task.complete.finalMessage`: the assistant text after the last tool
   * interaction, or the last whole message for Codex. Read the task's final
   * answer here; `summary` also holds commentary. Absent when the run ended
   * with no closing text, or when the daemon build predates the field.
   */
  finalMessage?: string;
  sessionRef?: string;
  artifactRefs?: BlobRef[];
  /**
   * Memory-change evidence from the terminal frame; see
   * `TerminalAgentHomeMemoryChange` in `@byok-sdk/protocol`. Reported only on
   * memory-reader passes, not writer passes; also absent if the reader never
   * became active or the device did not report it.
   */
  agentHomeMemoryChange?: TerminalAgentHomeMemoryChange;
  reason?: string;
  /**
   * The decline code (`agent_home_writer_busy` / `agent_home_reader_busy`).
   * Classify busy by this field; `reason` is display text only. A code this
   * version does not know reads as `unknown`, its raw token in `reportedCode`
   * (#1121). Absent on every other terminal.
   */
  code?: TaskDeclineCodeReading['code'];
  reportedCode?: string;
  retryable?: boolean;
  /**
   * The machine-readable runtime failure class of a failed task, read from
   * `task.fail.failure`: `class` (`unknown` when the runtime gave no
   * structured evidence, or when the class is one this version does not know,
   * its raw token then in `reportedClass` — #1121) and, on `quota`,
   * `resetsAt` when the runtime reported it. Classify failures by this field;
   * `reason` is display text only. Absent when the daemon predates the field.
   */
  failure?: TaskFailureReading;
  /**
   * The task's structured terminal result, projected verbatim from
   * `task.complete.document` (`@byok-sdk/protocol`'s `messages.ts`) — the
   * product's own JSON output, as opposed to `summary` (prose for a human)
   * or `artifactRefs` (files). `unknown` deliberately: the document's shape
   * is the offer's frozen `terminalProjection.schema`, which the daemon
   * validated the runtime's `submit_result` outcome against before staging
   * it. The wire schema enforced plain JSON within `RESULT_DOCUMENT_MAX_BYTES`
   * before this value ever reached the hub, so the projection neither
   * re-validates nor re-measures it.
   *
   * Absent whenever the daemon sent none: on every non-complete terminal, and
   * on a completion whose offer selected no `result-document` terminal
   * projection.
   *
   * Not stored by this package at all: the durable fact is the first terminal
   * receipt the kernel recorded (`readTerminalReceipt`/`readTaskResult`,
   * `@byok-sdk/cloud`), and every field here is projected off it on demand, so
   * there is no second authority for it to drift from.
   */
  document?: unknown;
}

/**
 * Normalized event stream for a dispatched task: incoming `task.progress`
 * AgentEvents, state transitions, and artifacts, folded into one feed so a
 * consumer only has to read one `events()` iterable per task.
 *
 * `event` is {@link AgentEventOrUnknown}, not the narrower `AgentEvent`
 * (pre-freeze tolerance, `@byok-sdk/protocol`'s `agent-event.ts`): an
 * unknown-type event — one a newer daemon/runtime-adapter minor version
 * produced that this build doesn't recognize — is forwarded here as-is
 * rather than dropped. It's still observability data a newer embedder UI
 * may understand even if this server doesn't; the reference server's job is
 * to tolerate and forward, not to decide what's renderable. Use the
 * exported `isKnownAgentEvent`/`partitionAgentEvents` helpers if a consumer
 * needs to distinguish the two.
 */
export type ServerTaskEvent =
  | { kind: 'state'; state: TaskState; at: string }
  | { kind: 'agent'; event: AgentEventOrUnknown }
  | { kind: 'artifact'; artifact: Extract<TaskArtifactPayload, { sealed?: undefined }> }
  | { kind: 'await_approval'; summary: string; approvalId: string }
  /**
   * The device did not deliver the steer `messageId` (the id
   * {@link TaskHandle.steer} resolved with) to the runtime. A refusal the
   * device reports after the feed ended reads only from
   * `ByokServer.tasks.readSteerRefusal` / `listSteerRefusals`.
   */
  | { kind: 'steer_refused'; messageId: string; reason: SteerRefusalReasonReading; at: string }
  | { kind: 'error'; reason: string; retryable?: boolean };

/**
 * One entry of a task's event feed, and the position to resume after it. The
 * feed projects the durable stores; task facts stay with
 * `ByokServer.tasks.get` and `TaskHandle.result()`.
 */
export interface TaskEventEntry {
  /**
   * Opaque. Pass it as `after` to resume after this entry, in this or a later
   * server process over the same storage. It names a position in each source
   * the feed reads, so resuming inside an activity batch yields the rest of it.
   */
  readonly cursor: string;
  readonly event: ServerTaskEvent;
}

/**
 * Thrown by the first `next()` of `ByokServer.tasks.events` or
 * {@link TaskHandle.events}, before any entry, when `after` is not a cursor
 * this server handed out for that task: another task's, a malformed one, or
 * one from an SDK version before the durable feed. Start a new read without
 * `after`, or with `from: 'state'`.
 */
export class TaskEventsUnavailableError extends Error {
  readonly taskId: string;
  readonly reason: 'cursor_unknown';

  constructor(taskId: string, reason: 'cursor_unknown') {
    super(`events of task ${taskId} unavailable: ${reason}`);
    this.name = 'TaskEventsUnavailableError';
    this.taskId = taskId;
    this.reason = reason;
  }
}

/**
 * A device's refusal of one steer (`task.steer_refused`), as the kernel
 * recorded its first report. `revision` counts the task's refusals from 1 in
 * commit order; `ByokServer.tasks.listSteerRefusals` pages by it.
 */
export interface SteerRefusal {
  readonly messageId: string;
  readonly reason: SteerRefusalReasonReading;
  readonly at: string;
  readonly revision: number;
}

/** Handle returned by {@link ByokServer.dispatch} for one in-flight task. */
export interface TaskHandle {
  readonly taskId: string;
  /**
   * The events of `ByokServer.tasks.events(taskId)`, without cursors: the
   * current state, retained activity, then live updates until terminal. A read
   * after the server stops completes empty.
   */
  events(): AsyncIterable<ServerTaskEvent>;
  cancel(reason?: string): Promise<void>;
  /** Settle this task as one no device will finish (`ByokCloud.abandonTask`); a terminal task is left as it is. */
  abandon(cause: TaskAbandonCause): Promise<void>;
  /**
   * M5 (approval targeting, docs/protocol.md §5.3): `opts.approvalId`
   * targets a SPECIFIC pending approval rather than "whichever one is
   * currently pending" (the default when `opts` is omitted: the decision then
   * names the pending approval's own id). Thin wrapper over `ByokCloud.approveTask` (`@byok-sdk/cloud`) —
   * see that method's own doc comment for the full targeting/staleness
   * semantics, including when this throws `StaleApprovalError` (re-exported
   * from this package's index for a caller to catch/inspect). The host's
   * decision is authoritative immediately: it is recorded on the task's
   * durable approval timeline, so the task reads `Running` again without
   * waiting for the runtime to report back.
   */
  approve(opts?: { approvalId?: string }): Promise<void>;
  /** M5: same `opts.approvalId` targeting semantics as {@link approve} above. */
  reject(reason?: string, opts?: { approvalId?: string }): Promise<void>;
  /**
   * Enqueue a `task.steer` and resolve with its envelope id, the id a
   * `steer_refused` event names. The kernel refuses text over
   * `TASK_STEER_TEXT_MAX_BYTES` UTF-8 bytes with `ByokCloudError`
   * `coordination_input_invalid` before anything is enqueued. Images must
   * name committed blobs, and the device must advertise `input-images`.
   */
  steer(text: string, options?: { readonly images?: readonly InputImageBlobRef[] }): Promise<{ readonly messageId: string }>;
  result(): Promise<TaskResult>;
}

/** Durable device identity plus its optional, unexpired presence lease. */
export interface MachineInfo {
  deviceId: string;
  deviceName: string;
  /** True exactly while the single TTL observation is unexpired; never an admission gate. */
  connected: boolean;
  /** Most recent live observation. Omitted when the lease is absent or expired. */
  lastSeen?: string;
  clientVersion?: string;
  harnesses?: readonly HarnessInfo[];
  configuredToolsets?: readonly string[];
  /** Latest durable capability flags accepted from this device's `conn.hello`. Omitted before the first handshake. */
  readonly capabilities?: readonly CapabilityFlag[];
}

/**
 * Projection of one task, read back from the cloud kernel's durable authority
 * (`TaskAttempt` plus its terminal receipt and approval timeline,
 * `@byok-sdk/cloud`) on every call — never a mirrored record this package
 * maintains alongside it.
 *
 * Deliberately smaller than it used to be: `instruction`, `runtime` and
 * `requiredToolsets` were DISPATCH INPUT the host already holds and the
 * kernel does not persist (ADR-028 — an attempt records ownership and
 * disposition, not the request that produced it). A host that wants them back
 * keeps its own map keyed by `taskId`; this snapshot never re-derives them.
 */
export interface TaskSnapshot {
  taskId: string;
  /**
   * The wire {@link TaskState} this attempt projects to. Derived, in this
   * order: an accepted host cancellation is `Cancelled` whatever the runtime
   * later says; a terminal attempt is its own terminal; otherwise an
   * unresolved approval on the task's timeline is `AwaitApproval`; otherwise
   * the attempt's own coarse status.
   */
  state: TaskState;
  deviceId?: string;
  sessionRef?: string;
  /** Exact Agent identity the task was reserved for. */
  agentRef: AgentRef;
  /**
   * Creation time from the immutable offer receipt, preserved after terminal
   * transitions and SQLite restart. Independent of mailbox delivery time.
   */
  createdAt: string;
  updatedAt: string;
  /**
   * When the attempt first reached a terminal status (complete, failed or
   * cancelled). Written once: later record updates move `updatedAt`, never
   * this, so it is the task's end time.
   */
  terminalAt?: string;
  result?: TaskResult;
  /**
   * M5 (approval targeting, docs/protocol.md §5.3): the daemon-reported
   * `approvalId` for the CURRENT `AwaitApproval` cycle, if one is pending —
   * `undefined` whenever the task isn't currently awaiting approval.
   *
   * DERIVED, not stored: it is `pendingApproval()`'s fold over the task's
   * durable approval timeline (`@byok-sdk/cloud`), the same single authority
   * the kernel's `approveTask`/`rejectTask` staleness gate reads. A resolution
   * — reported by the daemon, or recorded by this façade when the host
   * resolves one — clears the slot there, so a later `AwaitApproval` cycle can
   * never inherit a stale id and this projection can never disagree with the
   * gate.
   */
  pendingApprovalId?: string;
  /**
   * What the device reported running for this task on its winning
   * `task.claim` (`task.claim.executor`): a built-in runtime or a custom
   * harness, never a model. For `{ lane: 'auto' }` it is the runtime the
   * device chose. `undefined` until a claim wins; written once, at the
   * `Offered -> Claimed` transition, and never again: a redelivered claim does
   * not reach the write. Read straight off `TaskAttempt.claimedExecutor`
   * (`@byok-sdk/cloud`).
   */
  claimedExecutor?: ClaimedExecutor;
  /**
   * S0/D-4 (runtime-honest control surface): the capability block the
   * CLAIMING adapter reported for itself on its own `task.claim`
   * (`TaskClaimPayload.capabilities`, `@byok-sdk/protocol`), snapshotted at the
   * exact moment of the `Offered -> Claimed` transition and read straight off
   * `TaskAttempt.claimedRuntimeCapabilities` (`@byok-sdk/cloud`).
   *
   * Sourced from the claim and from nothing else. The connection-level
   * `conn.hello.runtimes[].capabilities` is discovery data — it describes a
   * device rather than the adapter that claimed this task — so it is never
   * read here or by the gate; see `SteerRejectedError`
   * (`@byok-sdk/cloud`'s `steer-control.ts`) for the full argument.
   *
   * A SNAPSHOT, deliberately — not a live read of anything: the same device
   * can reconnect later with a different adapter set (a runtime upgraded,
   * removed, or newly installed mid-task), and a task that is already running
   * must keep being judged against what was true when it was claimed.
   * `ByokCloud.steerTask` is the consumer: it fails closed with a
   * `SteerRejectedError` unless this snapshot says `steer === true`, BEFORE
   * any `task.steer` envelope exists.
   *
   * `undefined` means "this server does not know" — never "supported" and
   * never "unsupported as a fact". It stays `undefined` when the claim carried
   * no `capabilities` (a pre-D-4 daemon; the wire field is optional) and for
   * every task record written before S0 existed. Both are treated as a refusal
   * by the steer gate rather than filled in with a guessed default.
   *
   * Written exactly once, alongside {@link claimedExecutor}, on the first
   * real claim — a retried/idempotent claim returns from `onClaim` before
   * the patch, so this can never be silently rewritten later.
   */
  claimedRuntimeCapabilities?: RuntimeCapabilities;
}

/**
 * Cross-cutting server event feed (task creation/state changes, approval
 * resolutions, rate-limit episodes) — the "event hub" from the plan's
 * 服务端参考实现 section, as opposed to `TaskHandle.events()` which is scoped
 * to one task. Not part of the pinned wire contract; a server-embedder-facing
 * convenience.
 *
 * `device.connected` / `device.disconnected` are deliberately GONE (WP3B §1.2
 * option A). Both were edges of a live WebSocket registration; over the
 * long-poll transport the only honest connection signals are a device's own
 * `conn.hello` and its polling, and synthesising edges out of a TTL would
 * publish transitions no device ever made. `machines.list()` reports the
 * observation itself instead.
 */
/** A failed event has a report for step failures, or errorCode for a pass fault. */
export type ByokServerEvent =
  | { readonly kind: 'maintenance.completed'; readonly report: MaintenanceReport }
  | { readonly kind: 'maintenance.failed'; readonly report: MaintenanceReport }
  | { readonly kind: 'maintenance.failed'; readonly errorCode: string }
  | { kind: 'task.created'; taskId: string; at: string }
  | {
      kind: 'task.state';
      taskId: string;
      state: TaskState;
      at: string;
      /**
       * Mirrors {@link TaskSnapshot.claimedExecutor} at this transition:
       * absent until a claim wins, so it first appears on the
       * `Offered -> Claimed` event and keeps that value afterwards.
       */
      claimedExecutor?: ClaimedExecutor;
    }
  /**
   * The daemon reported a locally-resolved approval with the wire
   * `task.approval_resolved` message. Carries the `approvalId`/`decision`/
   * `resolvedBy` the daemon reported, so an embedder can render or audit
   * exactly what was resolved. `resolvedBy` is currently always `'local'`
   * (`@byok-sdk/protocol`'s `TaskApprovalResolvedPayloadSchema`). This report
   * is the only way the server learns of a local resolution; it does not
   * infer one from later task traffic.
   */
  | ({
      kind: 'task.approval_resolved';
      taskId: string;
      at: string;
    } & Pick<TaskApprovalResolvedPayload, 'approvalId' | 'decision' | 'resolvedBy'>)
  /**
   * M4 Phase 4 (part A): `deviceId` exceeded its rate limit
   * (`CreateByokServerOptions.rateLimit`, enforced at the cloud kernel's
   * device route admission) — fired ONCE PER EPISODE, not once per refused
   * admission: the first refusal emits it, and only a later successful consume
   * by the same device re-arms it, so a flood is one event and a device that
   * recovers and floods again is a second, distinct one. Never a silent drop
   * either way: every refused admission counts in
   * {@link HubStats.rateLimitEvents}, and its request is answered `429`.
   */
  | { kind: 'device.rate_limited'; deviceId: string; at: string };

/**
 * Plain, serializable snapshot returned by `ByokServer.stats()` — M4 Phase 4
 * (part B.1).
 *
 * `envelopesOut` went with the in-process outbox that produced it: server ->
 * daemon envelopes are durable mailbox rows owned by the cloud kernel now, and
 * a counter here would be a second, weaker authority over a fact the mailbox
 * already holds exactly.
 *
 * Deliberately
 * NOT exposed over HTTP by this SDK (see `CreateByokServerOptions.healthzRoute`'s
 * doc comment): an embedder that wants any of this surfaced remotely builds
 * its own authenticated route around `ByokServer.stats()`.
 */
export interface HubStats {
  /** Devices whose presence lease is live right now — see {@link MachineInfo.connected}. */
  connectedDeviceCount: number;
  /**
   * Store-aggregated settled counts plus active task/approval projections.
   * Exact at quiescence; a task settling between reads can be temporarily absent.
   * This is not a transaction snapshot. SQLite persists attempts, cancellation
   * and approval timelines; unexpired approvals survive reopen without extending TTL.
   */
  taskCountsByState: Record<TaskState, number>;
  /** Total inbound daemon->server envelopes since this server instance was created (every outcome, including rejected and rate-limited batches), counted at batch admission. Resets on SQLite reopen. */
  envelopesIn: number;
  /** Inbound dedup hits since this server instance was created; a no-op wire-level success. Resets on SQLite reopen. */
  dedupDrops: number;
  /** Refused rate-limit admissions since this server instance was created: rate-limited message batches plus rate-limited device route requests — see `device.rate_limited` on {@link ByokServerEvent}. Resets on SQLite reopen. */
  rateLimitEvents: number;
  /** Every closed refusal reason, zero-filled; counted since this server instance was created. Rate limiting is separate. */
  inboundRefusals: Record<InboundRefusalReason, number>;
  /** Milliseconds since `createByokServer` returned this instance. */
  uptimeMs: number;
}


/** Display-only draft notifications. The accepted message stays authoritative. */
export type AgentMessageDraftEvent =
  | { readonly kind: 'append'; readonly revision: number; readonly offset: number; readonly text: string }
  | { readonly kind: 'overflow'; readonly revision: number; readonly byteCount: number }
  | { readonly kind: 'gap'; readonly revision: number }
  | { readonly kind: 'ended' }
  | { readonly kind: 'discarded' };
