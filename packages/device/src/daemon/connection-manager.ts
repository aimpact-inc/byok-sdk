import { isDeepStrictEqual } from 'node:util';
import { abortableSleep } from '@byok-sdk/platform/internal';
import type { HarnessInfo } from '@byok-sdk/wire';
import {
  type ActivityIngress,
  type CapabilityFlag,
  type Envelope,
  MAX_BODY,
  MAX_MESSAGES,
  type OutboundRefusalReason,
  ProtocolNegotiationError,
  type RuntimeUnavailableEntry,
  type ToolsetId,
  VERSION,
  createEnvelope,
} from '@byok-sdk/wire';
import { isServerToDaemonType } from '@byok-sdk/wire/internal';
import { AuthManager } from './auth-manager.js';
import type { CursorStore } from './cursor-store.js';
import type { DaemonHalt, DaemonHaltReason } from './daemon-lifecycle.js';
import { createFleetJitter, type FleetJitter } from './deterministic-jitter.js';
import { LongPollClient, type CorrelatedOutcome, type MessageBatchPostResult, type MessageBatchRefusal } from './long-poll-transport.js';

export { ReplayCursorTooOldError } from './replay-cursor.js';

/**
 * #1121: the most bytes of droppable envelopes the outbox holds while the
 * Host is unreachable. Past it the oldest of them are dropped unsent.
 */
export const MAX_OUTBOX_EPHEMERAL_BYTES = 8 * 1024 * 1024;
/** Envelopes the outbox may drop under {@link MAX_OUTBOX_EPHEMERAL_BYTES}: live views whose loss leaves a gap, not a wrong state. */
const OUTBOX_DROPPABLE_TYPES: ReadonlySet<Envelope['type']> = new Set(['task.progress', 'agent.message.draft']);

/** 4xx answers to the lone `conn.hello` that say nothing about the wire major; the handshake is tried again. */
const HELLO_RETRY_STATUSES: ReadonlySet<number> = new Set([403, 409, 413]);

/** Envelopes of one lane go out in order. An envelope without a task is a lane of its own. */
function laneOf(envelope: Envelope): string {
  return envelope.task_id ?? envelope.id;
}

/**
 * The daemon's one long-poll session: `open` from the moment the server
 * accepts this session's `conn.hello` until any route fails, `connecting`
 * otherwise.
 */
export type ConnectionState = 'connecting' | 'open';

/** The remote conditions that end a session for good. */
export type ConnectionHaltReason = Extract<DaemonHaltReason, 'device_revoked' | 'handshake_rejected' | 'protocol_negotiation_failed' | 'replay_cursor_too_old' | 'store_not_bound' | 're_pair_required'>;
export type ConnectionHalt =
  | { reason: Exclude<ConnectionHaltReason, 'protocol_negotiation_failed'> }
  | Extract<DaemonHalt, { reason: 'protocol_negotiation_failed' }>;

/**
 * Server work requiring durable handler completion before acknowledgement.
 * `conn.*` frames never move this cursor.
 */
function isCursorEnvelopeType(type: Envelope['type']): boolean {
  return isServerToDaemonType(type) && !type.startsWith('conn.');
}

/** Exact capability revision and flag snapshot captured when constructing one `conn.hello`. */
export interface AcceptedHelloSnapshot {
  readonly revision: number;
  readonly capabilities: readonly CapabilityFlag[];
}

function createConnectionHelloEnvelope(
  opts: Pick<
    ConnectionManagerOptions,
    'deviceId' | 'productId' | 'capabilities' | 'clientVersion' | 'harnesses' | 'runtimeUnavailable' | 'getConfiguredToolsets'
  >,
  getCursor: () => number | undefined,
): Extract<Envelope, { type: 'conn.hello' }> {
  const configuredToolsets = opts.getConfiguredToolsets?.();
  return createEnvelope('conn.hello', {
    protocolVersions: [VERSION],
    capabilities: [...opts.capabilities],
    deviceId: opts.deviceId,
    productId: opts.productId,
    clientVersion: opts.clientVersion,
    harnesses: opts.harnesses,
    runtimeUnavailable: opts.runtimeUnavailable === undefined ? undefined : [...opts.runtimeUnavailable],
    configuredToolsets: configuredToolsets === undefined ? undefined : [...configuredToolsets],
    cursor: getCursor(),
  });
}

export interface ConnectionManagerOptions {
  serverUrl: string;
  deviceId: string;
  productId: string;
  capabilities: CapabilityFlag[];
  /** Monotonic capability revision read alongside `capabilities` whenever building `conn.hello`. */
  getCapabilityRevision?: () => number;
  /** U4a Local Agent release version, sent unchanged in `conn.hello`. */
  clientVersion?: string;
  harnesses: HarnessInfo[];
  /** Strip-safe non-available projection from the same start snapshot (#1103 B2b). */
  runtimeUnavailable?: readonly RuntimeUnavailableEntry[];
  /** Reads current sorted logical IDs from the validated local registry for every `conn.hello`. */
  getConfiguredToolsets?: () => readonly ToolsetId[];
  auth: AuthManager;
  cursorStore: CursorStore;
  /**
   * May return a promise; `ConnectionManager` awaits it before considering
   * this envelope "processed" (findings F2/F3 — see `deliver`/`process`
   * below). A handler that throws/rejects is caught here, not propagated.
   */
  onEnvelope: (envelope: Envelope) => void | Promise<void>;
  /** Every transition between `connecting` and `open`, starting with `connecting` from {@link ConnectionManager.start}. */
  onStateChange?: (state: ConnectionState, acceptedHello?: AcceptedHelloSnapshot) => void;
  /** Server HTTP-200 accepted a refreshed `conn.hello` on the currently open session generation. */
  onHelloAccepted?: (accepted: AcceptedHelloSnapshot) => void;
  /** Await durable disposition before retiring the exact accepted/rejected bytes. */
  onOutboundSettled?: (settlements: readonly OutboundSettlement[]) => Promise<void>;
  onOutboundQueued?: (envelope: Envelope) => void;
  /** An ephemeral envelope left the outbox undelivered: the outbox passed {@link MAX_OUTBOX_EPHEMERAL_BYTES}, or the server refused it alone. */
  onOutboundDropped?: (envelope: Envelope) => void;
  beforeOutboundPost?: (envelopes: readonly Envelope[]) => void;
  /**
   * Base of the capped exponential backoff (`backoffCeilingMs`) before each
   * reconnect handshake, and for stalled-cycle and local-disposition retries.
   * A route's `Retry-After` lengthens the reconnect wait. Default 2s.
   */
  longPollRetryDelayMs?: number;
  /** Minimum delay before the next long-poll request after an empty (no-events) response. Default 250ms. */
  longPollIdleDelayMs?: number;
  fleetJitter?: FleetJitter;
  onOperationalOutcome?: (outcome: 'success' | 'failure', source: 'reconnect' | 'upload') => void;
  /** The session ended for good; nothing reconnects after this. Called once. */
  onHalted?: (halt: ConnectionHalt) => void;
  /**
   * An observer callback ({@link onStateChange})
   * or the reconnect loop itself threw. The session ends for good, as for a
   * halt: nothing reconnects. Called once, never for a halt or a stop.
   */
  onCrashed?: (error: unknown) => void;
}

/** One outbound envelope's settlement; only a rejection has a reason, and it always has one. */
export type OutboundSettlement =
  | { readonly envelope: Envelope; readonly outcome: 'accepted' | 'duplicate' }
  | { readonly envelope: Envelope; readonly outcome: 'rejected'; readonly reason: OutboundRefusalReason };

function settlementFor(envelope: Envelope, outcome: CorrelatedOutcome): OutboundSettlement {
  return outcome.outcome === 'rejected'
    ? { envelope, outcome: 'rejected', reason: outcome.reason }
    : { envelope, outcome: outcome.outcome };
}

/**
 * Owns the daemon's one authenticated long-poll session with the server.
 * Every received envelope passes through the same cursor-dedupe/persistence
 * logic (protocol §9), so redelivery remains safe after a reconnect or a
 * daemon restart.
 *
 * One reconnect loop (`run`) owns the session. Each pass POSTs a lone
 * `conn.hello`; the server accepting it is what `open` means — it proves the
 * credentials, the device's enrollment, and the product and protocol match in
 * one round trip, without waiting for work or a held poll. Only an open
 * session polls and drains the outbox, so `conn.hello` is the first message
 * of every session, including after a reconnect (protocol §8). Any route
 * failure returns the session to `connecting` and the loop handshakes again
 * after the capped exponential `fleetJitter('reconnect')`, or the server's
 * `Retry-After` when that is longer. A rejected hello, a 400 to the hello (a
 * server of another wire major), a revoked device or a lost replay cursor
 * halts it instead.
 *
 * `send()` (Design B) pushes onto a single shared outbox this
 * class owns and drains through `POST /byok/messages`; long-poll is a full
 * bidirectional transport, not a receive-only path. See `drainOutbox`.
 */
export class ConnectionManager {
  private readonly fleetJitter: FleetJitter;
  private readonly longPoll: LongPollClient;
  private uploadRetryAttempt = 0;
  private reconnectAttempt = 0;
  private started = false;
  private state: ConnectionState | undefined;
  /** Aborts the reconnect loop's in-flight handshake and backoff on stop or halt. */
  private readonly lifetime = new AbortController();
  /** Ends the current open session; set only while one is open. */
  private endSession: (() => void) | undefined;
  private acceptedHarnesses: readonly HarnessInfo[] = [];
  private readonly helloSnapshots = new WeakMap<Envelope, AcceptedHelloSnapshot>();
  private refreshInventory = false;
  private inFlightHelloPost: Promise<unknown> | undefined;
  /** Counts open sessions, so a request from an ended session cannot end the next one. */
  private sessionGeneration = 0;
  private cursor: number | undefined;
  /**
   * At-most-once redelivery: the lowest `task.*` envelope `seq`
   * whose handler failed and hasn't yet been successfully reprocessed. While
   * set, the cursor is frozen at its pre-failure value even if later
   * envelopes succeed — advancing past a still-unresolved failure would
   * mean a future reconnect's redelivery skips it forever (it's <= the
   * persisted cursor), which is exactly the bug this fixes. Cleared once an
   * envelope carrying this exact seq is reprocessed (via redelivery after a
   * reconnect) and succeeds; everything from there back up to the new
   * cursor gets safely re-attempted too, relying on the idempotency
   * guarantees in docs/protocol.md §9.
   */
  private stalledAtSeq: number | undefined;
  /** Drain barrier for independently running handlers; not an admission lock. */
  private processingChain: Promise<void> = Promise.resolve();
  private cursorInitialization: Promise<void> | undefined;
  private completionTail: Promise<void> = Promise.resolve();
  private readonly controlTails = new Map<string, Promise<void>>();
  private readonly steerTails = new Map<string, Promise<void>>();
  /**
   * Design B: the ONE outbound queue holds `Envelope` OBJECTS,
   * never re-encoded/rebuilt strings, so a
   * resend after a failed send attempt is byte-identical to the original
   * (same `id`), which is what lets the server's per-(deviceId,id) dedup
   * (Wave 1) recognize it as a safe no-op retry rather than a second
   * application (protocol §9).
   */
  private readonly outbox: Envelope[] = [];
  /**
   * The latest server-advertised activity ingress. Every accepted handshake
   * answer and every events page carries one, so it is set before any session
   * opens; there is no client-side default.
   */
  private ingressBudget: ActivityIngress | undefined;
  /**
   * the envelopes `drainOutbox` has
   * currently spliced OUT of `this.outbox` for an in-flight (not yet
   * confirmed delivered) `postBatch` call — empty the rest of the time. See
   * `outboxLength`'s own doc comment for why this needs to be tracked
   * separately from `this.outbox` at all.
   */
  private inFlightBatch: readonly Envelope[] = [];
  /**
   * Every id in `outbox` or `inFlightBatch`, mapped to its encoded size when
   * the envelope is droppable and 0 otherwise. `send()` dedups against it in
   * O(1), and `ephemeralBytes` is the sum of its values.
   */
  private readonly queuedIds = new Map<string, number>();
  private ephemeralBytes = 0;
  /** Ids that go out in a request of their own: those of a refused batch, any of which can be the cause. */
  private readonly postAlone = new Set<string>();
  /** Lanes whose first envelope was refused alone. The lane waits until `until`; the others go on. */
  private readonly restingLanes = new Map<string, { readonly tries: number; readonly until: number }>();
  private laneTimer: ReturnType<typeof setTimeout> | undefined;
  private draining = false;
  private stopped = false;
  private haltReason: ConnectionHaltReason | undefined;
  private crashed = false;
  private pendingCursorSave: Promise<void> = Promise.resolve();
  /** Admission dedup while an individual handler is running. */
  private readonly inFlightSeqs = new Set<number>();
  /** Successful side effects retained until their durable acknowledgement. */
  private readonly processedSeqs = new Set<number>();
  private readonly failedEnvelopes = new Map<number, Envelope>();
  /** Received work lacking a successful handler receipt, including malformed frames. */
  private readonly unresolvedSeqs = new Set<number>();
  /** Held work (unknown/malformed frames or failed handlers) awaiting retry or Host withdrawal. */
  private readonly heldSeqs = new Set<number>();
  /**
   * the pending local-disposition retry backoff in `drainOutbox`,
   * if any — cancellable so a halt or stop can unblock it immediately. See
   * `drainRetryDelay`.
   */
  private cancelPendingDrainRetry: (() => void) | undefined;
  /** The longest `Retry-After` a route answered since the last reconnect wait; see `nextReconnectDelayMs`. */
  private retryAfterMs = 0;
  /**
   * Outbound types the current session's server answered `type_unsupported`.
   * The rest of the session settles them locally as rejected, unsent. Scoped
   * to the session: the responder behind the next session may know them.
   * `conn.hello` never enters it.
   */
  private readonly unsupportedTypes = new Set<Envelope['type']>();

  constructor(private readonly opts: ConnectionManagerOptions) {
    this.fleetJitter = opts.fleetJitter ?? createFleetJitter(opts.productId, opts.deviceId);
    this.longPoll = new LongPollClient({
      serverUrl: opts.serverUrl,
      auth: opts.auth,
      // The long-poll query cursor is also the kernel's irreversible ack.
      // Only report the successfully persisted cursor; using received work
      // on the wire would ack an
      // in-flight envelope before its handler settles and make a later
      // failure impossible to redeliver.
      getCursor: () => this.cursor,
      onEnvelope: (envelope) => this.deliver(envelope),
      onIngress: (ingress) => { this.ingressBudget = ingress; },
      onLoopFailure: () => this.breakSession(),
      onRetryAfter: (delayMs) => { this.retryAfterMs = Math.max(this.retryAfterMs, delayMs); },
      onRevoked: () => this.halt({ reason: 'device_revoked' }),
      onReplayCursorTooOld: (error) => {
        console.error(`[byok/client] ${error.message}`);
        this.halt({ reason: 'replay_cursor_too_old' });
      },
      // Unknown and malformed executable work use the same ordered stall.
      onValidationFailedSeq: (seq) => this.noteValidationFailure(seq),
      onPageObserved: (observation) => this.reconcileObservedPage(observation),
      // lets the long-poll loop distinguish "this
      // non-empty batch was a stalled backlog re-pull, no cursor progress
      // was made" from ordinary forward progress, so it can back off
      // instead of spinning at RTT — see `LongPollClient`'s own doc comment
      // on `isStalled`.
      isStalled: () => this.heldSeqs.size > 0,
      retryDelayMs: opts.longPollRetryDelayMs,
      retryDelayForAttempt: (attempt, baseMs) => this.fleetJitter.delay('reconnect', attempt, baseMs),
      onOperationalOutcome: (outcome) => {
        if (outcome === 'success') this.reconnectAttempt = 0;
        this.notify(() => opts.onOperationalOutcome?.(outcome, 'reconnect'));
      },
      idleDelayMs: opts.longPollIdleDelayMs,
    });
  }

  /**
   * Loads the durable cursor and starts the reconnect loop. Resolves without
   * waiting for the server: {@link ConnectionManagerOptions.onStateChange}
   * reports `open`, and {@link ConnectionManagerOptions.onHalted} a halt.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.cursor = await this.opts.cursorStore.load(this.opts.serverUrl, this.opts.deviceId);
    this.started = true;
    void this.run().catch((error: unknown) => this.crash(error));
  }

  /**
   * The runtimes that the server last accepted. They stay while the connection
   * is lost, because an offer that came before is still good: a refusal then
   * makes the Host wait minutes before it offers the work again. A changed
   * inventory counts only from its own handshake.
   */
  advertisedHarnesses(): readonly HarnessInfo[] {
    return this.acceptedHarnesses;
  }

  updateHarnessInventory(harnesses: HarnessInfo[], runtimeUnavailable: readonly RuntimeUnavailableEntry[]): boolean {
    if (isDeepStrictEqual(harnesses, this.opts.harnesses) && isDeepStrictEqual(runtimeUnavailable, this.opts.runtimeUnavailable)) return false;
    this.opts.harnesses = harnesses;
    this.opts.runtimeUnavailable = runtimeUnavailable;
    this.acceptedHarnesses = [];
    this.refreshInventory = true;
    this.breakSession();
    return true;
  }

  private createHelloEnvelope(): Extract<Envelope, { type: 'conn.hello' }> {
    const revision = this.opts.getCapabilityRevision?.() ?? 0;
    const capabilities: CapabilityFlag[] = [...this.opts.capabilities];
    const envelope = createConnectionHelloEnvelope({ ...this.opts, capabilities }, () => this.cursor);
    this.helloSnapshots.set(envelope, { revision, capabilities });
    return envelope;
  }

  /**
   * The one reconnect loop. Each pass handshakes with a lone `conn.hello`,
   * then serves an open session until it ends, then backs off with
   * `fleetJitter('reconnect')` before the next handshake.
   */
  private async run(): Promise<void> {
    const signal = this.lifetime.signal;
    let hello: Extract<Envelope, { type: 'conn.hello' }> | undefined;
    while (!this.isEnded()) {
      this.setState('connecting');
      if (this.isEnded()) return;
      if (hello === undefined) {
        // A failed or superseded refresh must not overwrite the inventory
        // that this handshake publishes. Wait for any already posted hello.
        await this.inFlightHelloPost;
        if (this.isEnded()) return;
        for (let index = this.outbox.length - 1; index >= 0; index--) {
          const envelope = this.outbox[index]!;
          if (envelope.type !== 'conn.hello') continue;
          this.outbox.splice(index, 1);
          this.forget(envelope);
        }
        this.refreshInventory = false;
        hello = this.createHelloEnvelope();
      }
      const posted = await this.longPoll.postBatch([hello], signal);
      if (this.isEnded()) return;
      const refused = posted !== undefined && 'refusedStatus' in posted;
      if (refused && !HELLO_RETRY_STATUSES.has(posted.refusedStatus)) {
        this.haltOnNegotiation(posted);
        return;
      }
      const answer = refused ? undefined : posted;
      if (answer !== undefined) {
        try {
          await this.opts.onOutboundSettled?.([settlementFor(hello, answer.outcomes[0]!)]);
        } catch {
          this.notify(() => this.opts.onOperationalOutcome?.('failure', 'reconnect'));
          await abortableSleep(this.nextReconnectDelayMs(), signal);
          continue;
        }
      }
      const helloOutcome = answer?.outcomes[0];
      if (helloOutcome?.outcome === 'rejected' && helloOutcome.reason === 'protocol_version_unsupported') {
        this.haltOnNegotiation({ refusedStatus: 200 });
        return;
      }
      if (answer !== undefined && (answer.rejected ?? 0) > 0) {
        console.error('[byok/client] the server rejected this device\'s conn.hello; the daemon halts (re-pair, or check product and protocol version)');
        this.halt({ reason: 'handshake_rejected' });
        return;
      }
      if (answer === undefined) {
        this.notify(() => this.opts.onOperationalOutcome?.('failure', 'reconnect'));
      } else {
        const acceptedHello = this.helloSnapshots.get(hello);
        const { harnesses } = hello.payload;
        hello = undefined;
        if (this.refreshInventory) continue;
        this.acceptedHarnesses = harnesses;
        await this.serveSession(answer, acceptedHello);
        if (this.isEnded()) return;
        if (this.refreshInventory) continue;
      }
      await abortableSleep(this.nextReconnectDelayMs(), signal);
    }
  }

  /**
   * The wait before the next handshake: the capped exponential
   * `fleetJitter('reconnect')` for this attempt, or the server's last
   * `Retry-After` when that is longer. A `Retry-After` is consumed by the one
   * wait it lengthens.
   */
  private nextReconnectDelayMs(): number {
    const backoff = this.fleetJitter.delay('reconnect', this.reconnectAttempt++, this.opts.longPollRetryDelayMs ?? 2000);
    const delay = Math.max(backoff, this.retryAfterMs);
    this.retryAfterMs = 0;
    return delay;
  }

  /** One open session: from an accepted handshake until a route failure, stop, or halt ends it. */
  private async serveSession(handshake: MessageBatchPostResult, acceptedHello: AcceptedHelloSnapshot | undefined): Promise<void> {
    const ended = new Promise<void>((resolve) => {
      this.endSession = resolve;
    });
    this.sessionGeneration += 1;
    // Ingress first: work an `open` observer queues sees it already.
    // `postBatch` refuses an accepted handshake answer without `ingress`.
    this.ingressBudget = handshake.ingress;
    this.setState('open', acceptedHello);
    // An `open` observer that threw has already ended the session.
    if (!this.isEnded()) {
      this.longPoll.start();
      void this.drainOutbox();
    }
    await ended;
    this.endSession = undefined;
    this.longPoll.stop();
    // Long-poll has no persistent peer identity: once a route failed, the
    // responder behind the next request may know types this one refused.
    this.unsupportedTypes.clear();
  }

  /**
   * A route failed: back to `connecting` synchronously, so nothing queued in
   * the meantime is sent ahead of the next session's handshake.
   */
  private breakSession(): void {
    const end = this.endSession;
    if (end === undefined || this.isEnded()) return;
    this.endSession = undefined;
    this.setState('connecting');
    this.unsupportedTypes.clear();
    this.longPoll.stop();
    end();
  }

  /**
   * The peer cannot read this wire major: a permanent 4xx to the lone
   * handshake (a v6 server requires `v: 6`), or a `rejected` hello with
   * `protocol_version_unsupported` (HTTP 200). Neither states the peer
   * major, so `peerVersion` stays unset.
   */
  private haltOnNegotiation(refusal: MessageBatchRefusal): void {
    const error = new ProtocolNegotiationError({ localVersion: VERSION, httpStatus: refusal.refusedStatus });
    console.error(`[byok/client] ${error.message}; the daemon halts`);
    this.halt({ reason: error.code, httpStatus: error.httpStatus });
  }

  private setState(state: ConnectionState, acceptedHello?: AcceptedHelloSnapshot): void {
    if (this.state === state) return;
    this.state = state;
    this.notify(() => this.opts.onStateChange?.(state, acceptedHello));
  }

  /**
   * Observer callbacks run inside the reconnect loop, the poll loop and the
   * drain. A throw there is a crash of this connection, never a route
   * failure to retry or an unhandled rejection.
   */
  private notify(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this.crash(error);
    }
  }

  private isEnded(): boolean {
    return this.stopped || this.haltReason !== undefined || this.crashed;
  }

  /**
   * Design B: push onto the single shared outbox and try to
   * drain it now. Never routes directly to either transport itself — see
   * `drainOutbox`.
   * An id still queued or in flight is not queued again, so a timer retry
   * during an outage keeps one copy in its original place (#693).
   * An ended session (halted, crashed or stopped) queues nothing, so its
   * outbox cannot grow; a terminal is journaled before it is sent (#1119).
   */
  send(envelope: Envelope): void {
    if (this.isEnded()) return;
    if (!this.queuedIds.has(envelope.id)) {
      const bytes = OUTBOX_DROPPABLE_TYPES.has(envelope.type) ? Buffer.byteLength(JSON.stringify(envelope)) : 0;
      this.queuedIds.set(envelope.id, bytes);
      this.ephemeralBytes += bytes;
      this.outbox.push(envelope);
      this.opts.onOutboundQueued?.(envelope);
      if (this.ephemeralBytes > MAX_OUTBOX_EPHEMERAL_BYTES) this.dropOldestEphemeral();
    }
    void this.drainOutbox();
  }

  /** The envelope left the outbox for good: settled, filtered out, or dropped. */
  private forget(envelope: Envelope): void {
    this.ephemeralBytes -= this.queuedIds.get(envelope.id) ?? 0;
    this.queuedIds.delete(envelope.id);
    this.postAlone.delete(envelope.id);
  }

  /**
   * #1121: an outage must not grow the outbox without bound. Over the cap, the
   * oldest queued `task.progress` and `agent.message.draft` envelopes are
   * dropped until it fits again. Nothing else is ever dropped: terminals are
   * journaled and resent from the journal, and claim, started and approval
   * envelopes carry task state. The Host tolerates a gap in progress seqs.
   * An envelope already in flight is not dropped.
   */
  private dropOldestEphemeral(): void {
    let dropped = 0;
    for (let index = 0; index < this.outbox.length && this.ephemeralBytes > MAX_OUTBOX_EPHEMERAL_BYTES;) {
      const envelope = this.outbox[index]!;
      if (!OUTBOX_DROPPABLE_TYPES.has(envelope.type)) { index++; continue; }
      this.outbox.splice(index, 1);
      this.forget(envelope);
      dropped++;
      this.opts.onOutboundDropped?.(envelope);
    }
    if (dropped > 0) {
      console.warn(`[byok/client] outbox passed ${MAX_OUTBOX_EPHEMERAL_BYTES} bytes of progress; dropped ${dropped} oldest ephemeral envelope(s) unsent`);
    }
  }

  /** Publish a fresh local configuration snapshot while this daemon is running. */
  refreshHello(): void {
    if (!this.started || this.isEnded()) return;
    this.send(this.createHelloEnvelope());
  }

  /**
   * POSTs the outbox through long-poll in chunks of at most
   * `MAX_MESSAGES_PER_BATCH` envelopes and `MESSAGES_SEND_MAX_BODY_BYTES` of
   * encoded body (one envelope always goes; the cloud answers 413 above the
   * byte cap, and sealed envelopes reach about 350 KB each). The server hard-caps a single
   * `/byok/messages` batch there (`MessagesSendRequestSchema`, protocol
   * §8.2) and 400s the WHOLE request if it's exceeded, which — before this
   * fix — meant more than that queued during an outage produced an oversize
   * batch that the server would reject forever, since the client re-queued
   * and retried the identical (still oversize) batch unchanged. Each chunk
   * is one `LongPollClient.postBatch` call; on success the loop continues
   * (more may still be queued, or the next chunk still needs sending), on
   * failure that SAME chunk is unshifted back (order-preserving, same
   * Envelope objects/ids — never rebuilt, so a retry is exactly the resend
   * Wave 1's server-side dedup expects). A route failure ends the session —
   * the reconnect loop handshakes again and the next open session resumes
   * the drain; a local durable-disposition failure is retried within the
   * session after a short backoff. A batch that the server refuses with a 4xx
   * goes out again one by one, and an envelope that is refused alone holds
   * back only its own lane (`restLane`).
   * Runs only while the session is open, so it never sends ahead of the
   * session's `conn.hello`. Re-entrancy is guarded by `draining`: a call
   * arriving while a drain is already in progress just returns — the
   * in-progress loop's own `while (this.outbox.length > 0)` check picks up
   * anything newly pushed.
   */
  private async drainOutbox(): Promise<void> {
    if (this.state !== 'open' || this.isEnded() || this.draining) return;
    this.draining = true;
    // One POST per chunk. The answer correlates every envelope (protocol v3),
    // so each settles with its own outcome; a missing or unusable answer
    // retains the exact chunk for the ordinary retry paths below.
    // A type this session's server answered `type_unsupported` settles
    // locally as that same rejection, without being posted again.
    type Retained = { readonly envelopes: Envelope[]; readonly cause: 'route' | 'refused' | 'local' };
    const postAndSettle = async (batch: Envelope[], generation: number): Promise<Retained | undefined> => {
      if (this.isEnded()) return { envelopes: batch, cause: 'route' };
      try {
        const toPost = batch.filter((envelope) => !this.unsupportedTypes.has(envelope.type));
        const byId = new Map<string, CorrelatedOutcome>(batch
          .filter((envelope) => this.unsupportedTypes.has(envelope.type))
          .map((envelope) => [envelope.id, { id: envelope.id, outcome: 'rejected', reason: 'type_unsupported' }]));
        if (toPost.length > 0) {
          this.opts.beforeOutboundPost?.(toPost);
          const result = await this.longPoll.postBatch(toPost);
          if (result === undefined) return { envelopes: batch, cause: 'route' };
          if ('refusedStatus' in result) return { envelopes: batch, cause: 'refused' };
          if (result.ingress !== undefined) this.ingressBudget = result.ingress;
          for (const outcome of result.outcomes) byId.set(outcome.id, outcome);
          if (generation === this.sessionGeneration) {
            for (const envelope of toPost) {
              const outcome = byId.get(envelope.id)!;
              if (envelope.type !== 'conn.hello' && outcome.outcome === 'rejected' && outcome.reason === 'type_unsupported') {
                this.unsupportedTypes.add(envelope.type);
              }
            }
          }
        }
        await this.opts.onOutboundSettled?.(batch.map((envelope) => settlementFor(envelope, byId.get(envelope.id)!)));
        // A refreshed snapshot is a handshake like any other.
        const refusedHello = batch.map((envelope) => envelope.type === 'conn.hello' ? byId.get(envelope.id)! : undefined)
          .find((outcome) => outcome?.outcome === 'rejected');
        if (refusedHello?.outcome === 'rejected') {
          if (refusedHello.reason === 'protocol_version_unsupported') this.haltOnNegotiation({ refusedStatus: 200 });
          else this.halt({ reason: 'handshake_rejected' });
        } else if (!this.isEnded() && this.state === 'open' && generation === this.sessionGeneration) {
          // Only acknowledge refreshed `conn.hello` snapshots for the still-open session generation
          // that posted them; a late HTTP 200 from an ended generation cannot acknowledge the next.
          for (const envelope of batch) {
            if (envelope.type !== 'conn.hello') continue;
            const outcome = byId.get(envelope.id);
            if (outcome === undefined || outcome.outcome === 'rejected') continue;
            const snapshot = this.helloSnapshots.get(envelope);
            if (snapshot !== undefined) this.notify(() => this.opts.onHelloAccepted?.(snapshot));
          }
        }
        return undefined;
      } catch (error) {
        // A committed cloud receipt with a lost local confirmation is still
        // pending locally. Retry the SAME bytes; never drop them in finally.
        console.error('[byok/client] outbound durable disposition failed; retaining exact batch', error);
        return { envelopes: batch, cause: 'local' };
      }
    };
    try {
      while (this.outbox.length > 0) {
        if (this.state !== 'open' || this.isEnded()) return;

        const generation = this.sessionGeneration;
        const batch = this.takeBatch();
        if (batch.length === 0) {
          this.drainWhenLaneRested();
          return;
        }
        // tracked for the DURATION of the `postBatch` await —
        // `batch` has already left `this.outbox` (spliced out above) but
        // isn't confirmed delivered yet, so a plain `this.outbox.length`
        // read right now would UNDERCOUNT it entirely (this is exactly what
        // a stalled/hung `postBatch` call means: neither queued nor
        // delivered, just stuck). See `outboxLength`'s own doc comment.
        this.inFlightBatch = batch;
        const posts = batch.some((envelope) => !this.unsupportedTypes.has(envelope.type));
        let retained: Retained | undefined;
        try {
          const settlement = postAndSettle(batch, generation);
          if (batch.some(envelope => envelope.type === 'conn.hello')) this.inFlightHelloPost = settlement;
          retained = await settlement;
        } finally {
          this.inFlightHelloPost = undefined;
          this.inFlightBatch = [];
        }
        if (retained === undefined) {
          for (const envelope of batch) {
            this.forget(envelope);
            this.restingLanes.delete(laneOf(envelope));
          }
          if (this.isEnded()) return;
          if (posts) {
            this.uploadRetryAttempt = 0;
            this.notify(() => this.opts.onOperationalOutcome?.('success', 'upload'));
          }
          continue;
        }

        this.notify(() => this.opts.onOperationalOutcome?.('failure', 'upload'));

        this.outbox.unshift(...retained.envelopes); // retry, preserving order — same objects, same ids
        // a halted session (a revoked device, say) can never
        // recover without operator action — retrying would spin forever and
        // keep the process alive for no reason. `postBatch`'s own
        // DeviceRevokedError handling has already halted the session
        // (synchronously, before `postBatch` resolves), so this check catches
        // it before any backoff is scheduled.
        if (this.isEnded()) return;
        if (retained.cause === 'refused' && batch.length > 1) {
          for (const envelope of batch) this.postAlone.add(envelope.id);
          continue;
        }
        if (retained.cause === 'refused' && batch[0]!.type !== 'conn.hello') {
          this.restLane(batch[0]!);
          continue;
        }
        if (retained.cause !== 'local') {
          // A request of an earlier session failed after a newer one opened:
          // that session's handshake has already gone first, so retry now.
          if (generation !== this.sessionGeneration) continue;
          // The next session's handshake goes first, then the drain resumes.
          this.breakSession();
          return;
        }
        const baseMs = this.opts.longPollRetryDelayMs ?? 2000;
        await this.drainRetryDelay(this.fleetJitter.delay('upload', this.uploadRetryAttempt++, baseMs));
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * Takes the next batch out of the outbox, in order and without the resting
   * lanes. Cut at the count cap or before the encoded body would pass the byte
   * cap (`{"messages":[` + `]}` is 15 bytes, one comma between envelopes); one
   * envelope always goes, and one of `postAlone` goes alone.
   */
  private takeBatch(): Envelope[] {
    const now = performance.now();
    const batch: Envelope[] = [];
    let bytes = 14;
    for (const envelope of this.outbox) {
      if ((this.restingLanes.get(laneOf(envelope))?.until ?? 0) > now) continue;
      const alone = this.postAlone.has(envelope.id);
      bytes += Buffer.byteLength(JSON.stringify(envelope)) + 1;
      if (batch.length > 0 && (alone || bytes > MAX_BODY)) break;
      batch.push(envelope);
      if (alone || batch.length === MAX_MESSAGES) break;
    }
    for (const envelope of batch) this.outbox.splice(this.outbox.indexOf(envelope), 1);
    return batch;
  }

  /**
   * The server refused this envelope, the first of the outbox, in a request of
   * its own. Its lane waits for a delay that grows, because a later envelope of
   * the task must not overtake it. A droppable one is dropped, so a view that
   * no server takes does not hold back the end of its task.
   */
  private restLane(envelope: Envelope): void {
    const tries = (this.restingLanes.get(laneOf(envelope))?.tries ?? -1) + 1;
    const delay = this.fleetJitter.delay('upload', tries, this.opts.longPollRetryDelayMs ?? 2000);
    this.restingLanes.set(laneOf(envelope), { tries, until: performance.now() + delay });
    if (!OUTBOX_DROPPABLE_TYPES.has(envelope.type)) {
      this.postAlone.add(envelope.id);
      return;
    }
    this.outbox.shift();
    this.forget(envelope);
    this.opts.onOutboundDropped?.(envelope);
  }

  /** Every queued envelope is of a resting lane: drains again when the first of them has rested. */
  private drainWhenLaneRested(): void {
    let until = Infinity;
    for (const envelope of this.outbox) until = Math.min(until, this.restingLanes.get(laneOf(envelope))!.until);
    clearTimeout(this.laneTimer);
    this.laneTimer = setTimeout(() => { void this.drainOutbox(); }, Math.ceil(until - performance.now()));
    this.laneTimer.unref();
  }

  /**
   * backoff delay for `drainOutbox`'s local-disposition retry.
   * Unlike a plain `setTimeout`-based wait, this is (a) cancellable —
   * `halt()` and `stop()` call `cancelPendingDrainRetry()` to unblock an
   * in-flight wait immediately instead of leaving `drainOutbox` parked here
   * for up to the rest of the delay before it next checks the session —
   * and (b) unref'd, so the timer never keeps the Node process alive by
   * itself while nothing else (such as the live long-poll GET) legitimately is.
   */
  private drainRetryDelay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.cancelPendingDrainRetry = undefined;
        resolve();
      }, ms);
      timer.unref?.();
      this.cancelPendingDrainRetry = () => {
        clearTimeout(timer);
        this.cancelPendingDrainRetry = undefined;
        resolve();
      };
    });
  }

  /** True while the server has accepted this session's `conn.hello` and no route has failed since. */
  isOpen(): boolean {
    return this.state === 'open' && !this.isEnded();
  }

  /** Why the session ended for good, if it did. */
  getHaltReason(): ConnectionHaltReason | undefined {
    return this.haltReason;
  }

  /** The device was found revoked outside this session's own requests (proactive token renewal). */
  noteDeviceRevoked(): void {
    this.halt({ reason: 'device_revoked' });
  }

  /** A renewal found the OS entry no longer holds this store's enrollment (#2034). */
  noteBindingLost(reason: 'store_not_bound' | 're_pair_required'): void {
    this.halt({ reason });
  }

  /**
   * Stops the long-poll transport and waits for every in-flight envelope handler
   * (the F3 FIFO chain) and the most recent cursor write to actually land on
   * disk — otherwise a `stop()` racing a just-processed envelope's
   * persistence could lose that cursor advance, or leave a handler running
   * unobserved after the daemon reports itself stopped.
   *
   * `drainTimeoutMs`, when
   * passed, bounds how long this waits for the shared outbox (`this.outbox`
   * — Design B) to actually finish draining BEFORE flipping `this.stopped`
   * and stopping the transport. Before this fix, `stop()` set `stopped`
   * synchronously and never waited for `drainOutbox` at all: an envelope
   * `send()` had just pushed moments earlier (e.g. `TaskRunner.shutdownTask`'s
   * own `task.fail`, sent right before `create-daemon.ts`'s
   * `performControlShutdown` calls this) could still be sitting UNSENT in
   * `this.outbox` — mid long-poll retry backoff, or simply not yet picked up
   * by the fire-and-forget `drainOutbox()` `send()` kicked off — and this
   * method would happily proceed to `stopped = true` regardless,
   * after which NOTHING ever drains it again: silently lost, even though
   * `TaskRunner` believed it had been sent. `drainTimeoutMs` omitted (the
   * default) preserves the EXACT prior behavior for every other existing
   * caller (an ordinary `daemon.stop()`/`unpair()`) — only the control-socket
   * shutdown path opts into the bounded wait (see `create-daemon.ts`'s
   * `performControlShutdown`). This can never claim delivery that didn't
   * happen: on a timeout, whatever's still queued stays exactly where it is
   * (readable via {@link outboxLength} immediately after this resolves) —
   * it does NOT force-flush or pretend success.
   */
  async stop(drainTimeoutMs?: number): Promise<void> {
    if (drainTimeoutMs !== undefined) {
      await this.waitForOutboxDrained(drainTimeoutMs);
    }
    this.stopped = true;
    this.unsupportedTypes.clear();
    this.lifetime.abort();
    this.longPoll.stop();
    this.cancelPendingDrainRetry?.();
    this.endSession?.();
    await this.processingChain;
    await this.pendingCursorSave;
  }

  /**
   * how many envelopes are neither confirmed delivered NOR
   * safely re-queued — meant to be read right after a bounded {@link stop}
   * call returns, to know honestly whether the drain actually finished (0)
   * or timed out with something still stuck (>0). See `create-daemon.ts`'s
   * `performControlShutdown`, which surfaces this on the `shutdown-complete`
   * audit event rather than silently claiming everything was delivered.
   *
   * Deliberately `this.outbox.length + this.inFlightBatch.length`, NOT just
   * `this.outbox.length` alone: `drainOutbox`'s long-poll branch SPLICES a
   * batch out of `this.outbox` before awaiting `postBatch` (so a concurrent
   * `send()` sees an accurate, non-double-counted queue) — while that POST
   * is in flight (or, this finding's whole point, genuinely STALLED and
   * never resolving), those envelopes have already left `this.outbox` but
   * are not delivered either. Reading `this.outbox.length` alone at exactly
   * that moment would undercount to 0 — silently implying full delivery
   * for the one case (a hung POST) this finding exists to catch honestly.
   */
  outboxLength(): number {
    return this.outbox.length + this.inFlightBatch.length;
  }

  /** Throws before the first advertisement: no work runs before an accepted handshake. */
  getIngressBudget(): Readonly<ActivityIngress> {
    if (this.ingressBudget === undefined) {
      throw new Error('no activity ingress has been advertised; the server has not accepted a handshake yet');
    }
    return { ...this.ingressBudget };
  }

  /**
   * polls {@link outboxLength} (not `this.outbox.length`
   * alone — see that method's own doc comment for why a spliced-out,
   * in-flight batch would otherwise be invisible here) rather than hooking
   * a single `drainOutbox()` promise directly — a drain in progress can
   * itself loop through multiple retry/backoff cycles (`drainRetryDelay`)
   * while the server is unreachable, and a fresh, INDEPENDENT
   * `drainOutbox()` call can also be triggered concurrently (`send()`) —
   * polling the one thing
   * that actually matters (is anything still undelivered) can never go
   * stale the way capturing one specific in-flight promise reference
   * could. Kicks off one more `drainOutbox()` attempt itself first
   * (harmless no-op if one is already running — see its own re-entrancy
   * guard) in case nothing is currently actively retrying, so this bounded
   * wait isn't just passively hoping something else happens to be making
   * progress.
   */
  private waitForOutboxDrained(timeoutMs: number): Promise<void> {
    if (this.outboxLength() === 0) return Promise.resolve();
    void this.drainOutbox();
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const poll = (): void => {
        if (this.outboxLength() === 0 || this.isEnded() || Date.now() >= deadline) {
          resolve();
          return;
        }
        const timer = setTimeout(poll, 20);
        timer.unref?.();
      };
      poll();
    });
  }

  /**
   * Findings F2 + F3. Two rules, both pinned in docs/protocol.md §1.2/§9:
   *
   * - F2 (redelivery dead on reconnect): cursor accounting covers only
   *   work envelopes. `conn.*` envelopes never advance the cursor, so a
   *   handshake frame can never make a backlog envelope's lower seq look
   *   already delivered.
   * - F3 (at-most-once): the old code persisted the cursor advance BEFORE
   *   `onEnvelope` even ran (fire-and-forget) — a handler that then failed
   *   left a redelivery-proof envelope permanently marked processed. Inbound
   *   handlers may run independently; their receipt commits are serialized.
   *   The cursor only advances
   *   AFTER the handler resolves successfully; a rejection leaves the
   *   cursor where it was (see `stalledAtSeq`), so a future reconnect's
   *   redelivery re-attempts it — safe because every server->daemon type is
   *   documented idempotent (protocol §9).
   */
  private deliver(envelope: Envelope): boolean {
    if (!isServerToDaemonType(envelope.type)) {
      if (typeof envelope.seq === 'number') this.noteValidationFailure(envelope.seq);
      return false;
    }
    const tracked = isCursorEnvelopeType(envelope.type) && typeof envelope.seq === 'number';
    const watermark = this.dedupWatermark();
    if (tracked && watermark !== undefined && envelope.seq! <= watermark) return false; // redelivered — idempotent skip (protocol §9)

    if (tracked) {
      const seq = envelope.seq!;
      if (this.inFlightSeqs.has(seq)) return false;
      if (!this.processedSeqs.has(seq)) this.unresolvedSeqs.add(seq);
      this.inFlightSeqs.add(seq);
    }

    // Startup owns its own lifetime. Controls for that task can reach it;
    // controls among themselves retain arrival order, except `task.cancel`:
    // it never waits behind an earlier control, whose handler may wait on a
    // runtime that never answers (#2304). Controls after it queue behind it.
    // Only a later steer waits behind a `task.steer`: a runtime can take the
    // text in only after the tool call that a later `task.approve` lets run.
    const controlKey = envelope.task_id !== undefined && envelope.type !== 'task.offer'
      ? envelope.task_id : undefined;
    // With nothing ahead, `prior` settles at once, also for a steer: a
    // `Promise.all` settles later, and another task's cancel would overtake.
    const tails = envelope.type === 'task.steer' ? this.steerTails : this.controlTails;
    const ahead = controlKey === undefined || envelope.type === 'task.cancel' ? undefined : this.controlTails.get(controlKey);
    const steerAhead = controlKey === undefined || envelope.type !== 'task.steer' ? undefined : this.steerTails.get(controlKey);
    const prior: Promise<unknown> = steerAhead === undefined ? ahead ?? Promise.resolve() : Promise.all([ahead, steerAhead]);
    const operation = prior.then(() => this.process(envelope, tracked));
    if (controlKey !== undefined) {
      tails.set(controlKey, operation);
      void operation.finally(() => {
        if (tails.get(controlKey) === operation) tails.delete(controlKey);
      });
    }
    this.processingChain = Promise.all([this.processingChain, operation]).then(() => undefined);
    return true;
  }

  /** A committed terminal can settle a failed offer receipt even if cloud
   * cancellation has since filtered that offer from mailbox replay. */
  retryTaskReceipts(taskId: string): void {
    for (const envelope of this.failedEnvelopes.values()) {
      if (envelope.task_id === taskId) this.deliver(envelope);
    }
  }

  /** Only a durable acknowledgement can deduplicate a whole prefix. */
  private dedupWatermark(): number | undefined {
    return this.cursor;
  }

  private async process(envelope: Envelope, tracked: boolean): Promise<void> {
    const seq = tracked ? envelope.seq! : undefined;
    try {
      if (tracked && seq! <= (this.cursor ?? 0)) return;
      // An absent cursor means "this device has never accepted tracked
      // delivery", so reconnect handshakes omit it and a server correctly
      // sends no backlog. Persist zero before the very first handler side
      // effect so a crash/failure during that handler is distinguishable
      // from a genuinely first-ever connection and can request seq > 0.
      if (tracked && this.cursor === undefined) {
        this.cursorInitialization ??= this.opts.cursorStore.save(this.opts.serverUrl, this.opts.deviceId, 0)
          .then(() => { this.cursor = 0; })
          .catch(error => { this.cursorInitialization = undefined; throw error; });
        await this.cursorInitialization;
      }
      if (!tracked || !this.processedSeqs.has(seq!)) await this.opts.onEnvelope(envelope);
      if (!tracked) return;
      this.failedEnvelopes.delete(seq!);
      this.heldSeqs.delete(seq!);
      this.processedSeqs.add(seq!);
      this.unresolvedSeqs.delete(seq!);
      await this.enqueueCursorPrefixCommit();
    } catch (err) {
      if (tracked) {
        this.failedEnvelopes.set(seq!, envelope);
        this.heldSeqs.add(seq!);
        this.recomputeStalledAtSeq();
      }
      console.error(
        `[byok/client] envelope handler failed for ${envelope.type}${
          typeof envelope.seq === 'number' ? ` (seq=${envelope.seq})` : ''
        }; cursor left unadvanced so a reconnect redelivers it:`,
        err,
      );
    } finally {
      if (tracked) this.inFlightSeqs.delete(seq!);
    }
  }

  private recomputeStalledAtSeq(): void {
    let earliest: number | undefined;
    for (const value of this.heldSeqs) {
      if (earliest === undefined || value < earliest) earliest = value;
    }
    this.stalledAtSeq = earliest;
  }

  /**
   * Set when a durable prefix cursor commit fails transiently while processed
   * work remains unacknowledged, so subsequent go-back observations retry
   * committing the prefix without re-running already-processed handlers.
   */
  private pendingCursorCommit = false;

  private enqueueCursorPrefixCommit(): Promise<void> {
    const completion = this.completionTail.catch(() => undefined).then(async () => {
      let firstUnresolved = Infinity;
      for (const value of this.unresolvedSeqs) firstUnresolved = Math.min(firstUnresolved, value);
      let prefix = this.cursor ?? 0;
      for (const value of this.processedSeqs) if (value < firstUnresolved) prefix = Math.max(prefix, value);
      if (prefix > (this.cursor ?? 0)) {
        try {
          await this.advanceCursor(prefix);
        } catch (err) {
          this.pendingCursorCommit = true;
          if (this.heldSeqs.size === 0) {
            let earliestProcessed: number | undefined;
            for (const seq of this.processedSeqs) {
              if (earliestProcessed === undefined || seq < earliestProcessed) earliestProcessed = seq;
            }
            if (earliestProcessed !== undefined) {
              this.heldSeqs.add(earliestProcessed);
              this.recomputeStalledAtSeq();
            }
          }
          throw err;
        }
      }
      this.pendingCursorCommit = false;
      for (const value of this.processedSeqs) {
        if (value <= (this.cursor ?? 0)) {
          this.processedSeqs.delete(value);
          this.failedEnvelopes.delete(value);
          this.heldSeqs.delete(value);
        }
      }
      this.recomputeStalledAtSeq();
    });
    this.completionTail = completion;
    return completion;
  }

  /** Recorded synchronously at receive, before a later successful receipt can commit. */
  private noteValidationFailure(seq: number): void {
    this.unresolvedSeqs.add(seq);
    this.heldSeqs.add(seq);
    this.recomputeStalledAtSeq();
  }

  /**
   * Reconciles held sequences against an authoritative page covering `(afterSeq, pageCursor]`,
   * or an empty page (`empty: true`) proving no deliverable events remain `> afterSeq`.
   * Any held sequence missing from the covered range was withdrawn by the Host and no longer
   * blocks advancing the durable cursor past already-processed followers.
   */
  private reconcileObservedPage(observation: {
    readonly afterSeq: number;
    readonly pageCursor: number;
    readonly presentSeqs: ReadonlySet<number>;
    readonly empty: boolean;
  }): void {
    let releasedAny = false;
    for (const seq of [...this.heldSeqs]) {
      // Only unresolved work (unknown/failed handlers) can be Host-withdrawn;
      // already-processed sequences held solely for a failed local cursor save
      // stay pending until a redelivery or subsequent commit retries the save.
      if (!this.unresolvedSeqs.has(seq)) continue;
      const covered = observation.empty
        ? seq > observation.afterSeq
        : seq > observation.afterSeq && seq <= observation.pageCursor;
      if (covered && !observation.presentSeqs.has(seq) && !this.inFlightSeqs.has(seq)) {
        this.heldSeqs.delete(seq);
        this.unresolvedSeqs.delete(seq);
        this.failedEnvelopes.delete(seq);
        releasedAny = true;
      }
    }
    const shouldRetryCursorCommit =
      this.pendingCursorCommit && observation.afterSeq <= (this.cursor ?? 0);
    if (!releasedAny && !shouldRetryCursorCommit) return;
    if (shouldRetryCursorCommit) this.pendingCursorCommit = false;
    this.recomputeStalledAtSeq();
    const commit = this.enqueueCursorPrefixCommit().catch((err) => {
      console.error('[byok/client] failed to advance cursor after withdrawn mailbox message:', err);
    });
    this.processingChain = Promise.all([this.processingChain, commit]).then(() => undefined);
  }

  private async advanceCursor(seq: number): Promise<void> {
    if (this.cursor !== undefined && seq <= this.cursor) return;
    // A later redelivery may retry a failed save, but the failed save remains
    // observable to its current caller and this cursor is never exposed until
    // its own write resolves successfully.
    const save = this.pendingCursorSave
      .catch(() => undefined)
      .then(() => this.opts.cursorStore.save(this.opts.serverUrl, this.opts.deviceId, seq));
    this.pendingCursorSave = save;
    await save;
    this.cursor = seq;
  }

  /**
   * Ends the session for good: stops the loop, the poll and the drain, then
   * reports the reason once. The outbox keeps whatever it held and takes
   * nothing more, so `outboxLength()` stays an honest count of what never left.
   */
  private halt(halt: ConnectionHalt): void {
    if (this.isEnded()) return;
    this.haltReason = halt.reason;
    this.unsupportedTypes.clear();
    this.lifetime.abort();
    this.longPoll.stop();
    this.cancelPendingDrainRetry?.();
    this.endSession?.();
    this.opts.onHalted?.(halt);
  }

  /** The defined end for an unexpected error: stop like a halt, then report it once. */
  private crash(error: unknown): void {
    if (this.isEnded()) return;
    this.crashed = true;
    this.unsupportedTypes.clear();
    this.lifetime.abort();
    this.longPoll.stop();
    this.cancelPendingDrainRetry?.();
    this.endSession?.();
    console.error('[byok/client] the connection crashed on an unexpected error and stops', error);
    try {
      this.opts.onCrashed?.(error);
    } catch (reportError) {
      console.error('[byok/client] reporting the connection crash failed', reportError);
    }
  }
}
