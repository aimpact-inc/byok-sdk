import type { Report } from '@byok-sdk/kernel';
import type { RunMailboxEncoder } from '@byok-sdk/store';
import {
  type AgentRef,
  type BlobRef,
  type ClaimedExecutor,
  type Envelope,
  type TaskDeclineCodeReading,
  type TaskFailPayload,
  type TaskFailureReading,
  type TaskOfferPayload,
  type TerminalAgentHomeMemoryChange,
  type TerminalAgentHomeProjection,
  type TerminalInferenceUsage,
  type TerminalPreparedObservation,
  type TerminalResidentMemoryOverLimit,
  createEnvelope,
  decodeEnvelope,
  encodeEnvelope,
} from '@byok-sdk/wire';
import { TaskOfferPayloadSchema, readDeclineCode, readTaskFailure } from '@byok-sdk/wire/internal';
import { type ParsedTerminalReceipt } from '@byok-sdk/store';
import { stableJson } from '@byok-sdk/store/internal';
import { ByokCloudError } from '@byok-sdk/store';
import { hashOfferBytes, taskOfferMessageId } from './offer-identity.js';
import { assertTaskContentPresent } from '@byok-sdk/store/internal';
import type { RequestReceipt } from '@byok-sdk/store';

const DEVICE_TERMINAL_TYPES = [
  'task.complete',
  'task.fail',
  'task.decline',
  'task.cancelled',
] as const;

/**
 * Canonical device evidence, independent of the Host cancellation projection.
 * A sealed terminal keeps its sealed member, which a member opens (#654 12e).
 */
export interface DeviceTerminal {
  readonly envelope: Extract<Envelope, { type: (typeof DEVICE_TERMINAL_TYPES)[number] }>;
  readonly recordedAt: string;
}

export function readDeviceTerminalReceipt(taskId: string, receipt: RequestReceipt): DeviceTerminal {
  assertTaskContentPresent(taskId, receipt.body);
  const envelope = decodeEnvelope(receipt.body);
  if (envelope.task_id !== taskId || !(DEVICE_TERMINAL_TYPES as readonly string[]).includes(envelope.type)) {
    throw new ByokCloudError('terminal_receipt_unreadable', 'Device terminal receipt identity or type is invalid.');
  }
  return { envelope: envelope as DeviceTerminal['envelope'], recordedAt: receipt.recordedAt };
}

function terminalCauseOfDeviceTerminal(
  envelope: DeviceTerminal['envelope'],
): string | undefined {
  if (envelope.type === 'task.complete') return undefined;
  if (envelope.payload.sealed === undefined) return envelope.payload.reason;
  return envelope.type === 'task.decline' ? envelope.payload.code : undefined;
}

function reportFromDeviceTerminal(envelope: DeviceTerminal['envelope']): Report {
  switch (envelope.type) {
    case 'task.complete': {
      if (envelope.payload.sealed !== undefined) {
        return {
          kind: 'completed',
          result: stableJson({ kind: 'sealed', contentMac: envelope.payload.sealed.contentMac }),
        };
      }
      return {
        kind: 'completed',
        result: stableJson({
          kind: 'plain',
          summary: envelope.payload.summary,
          ...(envelope.payload.finalMessage === undefined ? {} : { finalMessage: envelope.payload.finalMessage }),
          ...(envelope.payload.document === undefined ? {} : { document: envelope.payload.document }),
        }),
      };
    }
    case 'task.fail': {
      if (envelope.payload.recovery !== undefined) {
        return { kind: 'interrupted' };
      }
      if (envelope.payload.sealed !== undefined) {
        return {
          kind: 'failed',
          reason: envelope.payload.sealed.contentMac,
          retryable: envelope.payload.retryable ?? true,
        };
      }
      return {
        kind: 'failed',
        reason: envelope.payload.reason,
        retryable: envelope.payload.retryable ?? true,
      };
    }
    case 'task.decline': {
      if (envelope.payload.sealed !== undefined) {
        return {
          kind: 'declined',
          reason: envelope.payload.code ?? envelope.payload.sealed.contentMac,
          retryable: envelope.payload.retryable ?? false,
        };
      }
      return {
        kind: 'declined',
        reason: envelope.payload.reason,
        retryable: envelope.payload.retryable ?? false,
      };
    }
    case 'task.cancelled':
      return { kind: 'cancelled' };
  }
}

/**
 * Authoritative wire-layer validator and parser for stored terminal receipts.
 * Uses `@byok-sdk/protocol`'s `decodeEnvelope` and `encodeEnvelope` so `store`
 * modules never import `@byok-sdk/protocol` while rejecting non-canonical JSON,
 * unsupported wire versions, and malformed terminal payloads across inbound,
 * cancellation, abandonment, and device retirement paths.
 */
export function parseCanonicalTerminalReceipt(
  taskId: string,
  body: string,
): ParsedTerminalReceipt | undefined {
  let envelope: Envelope;
  try {
    envelope = decodeEnvelope(body);
  } catch {
    return undefined;
  }
  if (
    !(DEVICE_TERMINAL_TYPES as readonly string[]).includes(envelope.type) ||
    envelope.task_id !== taskId ||
    encodeEnvelope(envelope) !== body
  ) {
    return undefined;
  }
  const terminal = envelope as DeviceTerminal['envelope'];
  const report = reportFromDeviceTerminal(terminal);
  const executor =
    terminal.type === 'task.decline' ? null : (terminal.payload.executor?.id ?? null);
  const terminalCause = terminalCauseOfDeviceTerminal(terminal);
  return terminalCause === undefined
    ? { report, executor }
    : { report, executor, terminalCause };
}

/**
 * Extracts the kernel `AttemptReport` from a canonical encoded terminal
 * envelope using `@byok-sdk/protocol`'s `decodeEnvelope`/`encodeEnvelope`.
 */
export function attemptReportFromEnvelopeJson(
  body: string,
  expectedTaskId?: string,
): Report | undefined {
  let envelope: Envelope;
  try {
    envelope = decodeEnvelope(body);
  } catch {
    return undefined;
  }
  if (
    !(DEVICE_TERMINAL_TYPES as readonly string[]).includes(envelope.type) ||
    (expectedTaskId !== undefined && envelope.task_id !== expectedTaskId) ||
    encodeEnvelope(envelope) !== body
  ) {
    return undefined;
  }
  return reportFromDeviceTerminal(envelope as DeviceTerminal['envelope']);
}

/**
 * The typed terminal read model — the hosted counterpart of the embedded
 * coordinator's `TaskResult`, projected off the receipt the inbound gate
 * stores. Every field but `executor`, which is the attempt's claimed one, is
 * copied verbatim from the payload the gate already zod-parsed before storing
 * (`recordTerminal`, `inbound.ts`); this projection neither re-validates nor
 * synthesizes one.
 */
export interface TerminalResult {
  readonly taskId: string;
  /**
   * The claimed executor (`TaskAttempt.claimedExecutor`), the one
   * authority for what ran. Absent when the task was never claimed: a decline,
   * an unclaimed cancel, or an unclaimed interruption, whose reported executor
   * is only checked against the offer.
   */
  readonly executor?: ClaimedExecutor;
  /** Local interruption observation; claimed ownership remains on TaskAttempt. */
  readonly recovery?: TaskFailPayload['recovery'];
  readonly state: 'complete' | 'failed' | 'cancelled';
  /** Exact Agent identity echoed by the winning terminal, when Agent-bound. */
  readonly agentRef?: AgentRef;
  /**
   * The task-free Agent-home projection applied when the Attempt started,
   * verbatim from the winning terminal. Compare it with `agentRef` to see
   * which persona revision the task ran with. Absent when not Agent-bound or
   * when the home had no applied projection.
   */
  readonly agentHomeProjection?: TerminalAgentHomeProjection;
  /**
   * Memory-change evidence of a `memory-reader` Attempt, verbatim from the
   * winning terminal: whether `MEMORY.md` or `notes/` changed while the reader
   * ran, and which files. Absent for a writer Attempt, for a claimed failure
   * before the Attempt became active, and for an older daemon.
   */
  readonly agentHomeMemoryChange?: TerminalAgentHomeMemoryChange;
  /**
   * A writer Attempt left `MEMORY.md` larger than `RESIDENT_MEMORY_MAX_BYTES`,
   * verbatim from the winning terminal (#1439). Absence does not mean the file
   * is within the limit: a reader, a claimed failure before the Attempt became
   * active, a failed measurement and an older daemon all leave it absent.
   */
  readonly residentMemoryOverLimit?: TerminalResidentMemoryOverLimit;
  readonly summary?: string;
  /**
   * The runtime's closing reply, verbatim `task.complete.finalMessage`. Absent
   * when the run ended with no closing text, or when an older daemon sent none.
   */
  readonly finalMessage?: string;
  readonly sessionRef?: string;
  readonly artifactRefs?: readonly BlobRef[];
  /**
   * The product's structured terminal result, verbatim `task.complete.document`.
   * Absent — key missing, never null — when the daemon sent none: on every
   * non-complete terminal, and on a completion whose offer selected no
   * `result-document` terminal projection (a result-document run without a
   * submitted outcome ends in `task.fail`, not a document-less completion).
   */
  readonly document?: unknown;
  /**
   * Device/runtime terminal observation copied from the canonical winning
   * receipt. It is telemetry only — never cloud storage usage, billing, quota
   * or entitlement authority.
   */
  readonly usage?: TerminalInferenceUsage;
  /**
   * The prepared-only observation copied verbatim from a prepared Execution's
   * winning `task.complete` / `task.fail`: the frozen request digest, the
   * first provider call's prompt tokens and the largest. Unlike `usage` it is
   * evidence the Host checks its own budget ruling against; the cloud performs
   * no arithmetic over it.
   */
  readonly preparedObservation?: TerminalPreparedObservation;
  readonly reason?: string;
  /**
   * The decline code; reason is display text only. A code this version does
   * not know reads as `unknown`, its raw token in `reportedCode` (#1121).
   */
  readonly code?: TaskDeclineCodeReading['code'];
  readonly reportedCode?: string;
  /** Terminal cause projection; currently the protocol's terminal reason. */
  readonly terminalCause?: string;
  readonly retryable?: boolean;
  /**
   * The machine-readable runtime failure class of `task.fail.failure`
   * (plaintext on a sealed `task.fail` too). Read the class here, never from
   * `reason`. A class this version does not know reads as `unknown`, its raw
   * token in `reportedClass` (#1121). Absent when the daemon or the server
   * predates the field, or the daemon built the terminal while it had no live
   * connection.
   */
  readonly failure?: TaskFailureReading;
  /** When the receipt store wrote the terminal fact — the first one, by its own first-write-wins rule. */
  readonly recordedAt: string;
}

/**
 * Pure projection of a terminal receipt onto {@link TerminalResult}. A sealed
 * terminal projects only its plaintext fields; its moved fields stay in the
 * sealed member, which {@link DeviceTerminal} carries. `taskId`
 * names the task the receipt was read for (the receipt's key carries it, its
 * body does not); `recordedAt` is the receipt store's write time;
 * `claimedExecutor` is the attempt's, projected as `executor`.
 *
 * Fail closed on anything but a terminal envelope: the stored body is
 * `encodeEnvelope` of what the inbound gate accepted, so an undecodable body
 * or a non-terminal type means the receipt-store contract itself broke — an
 * error, never a best-effort shape.
 */
export function projectTerminalResult(taskId: string, receipt: RequestReceipt, claimedExecutor: ClaimedExecutor | undefined): TerminalResult {
  assertTaskContentPresent(taskId, receipt.body);
  let envelope: Envelope;
  try {
    envelope = decodeEnvelope(receipt.body);
  } catch (cause) {
    throw new ByokCloudError(
      'terminal_receipt_unreadable',
      `The terminal receipt for task ${taskId} holds a body that is not a decodable envelope.`,
      { cause },
    );
  }
  switch (envelope.type) {
    case 'task.complete':
      if (envelope.payload.sealed !== undefined) {
        return {
          taskId,
          state: 'complete',
          ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
          ...(envelope.payload.agentHomeProjection === undefined ? {} : { agentHomeProjection: envelope.payload.agentHomeProjection }),
          ...(envelope.payload.agentHomeMemoryChange === undefined ? {} : { agentHomeMemoryChange: envelope.payload.agentHomeMemoryChange }),
          ...(envelope.payload.residentMemoryOverLimit === undefined ? {} : { residentMemoryOverLimit: envelope.payload.residentMemoryOverLimit }),
          sessionRef: envelope.payload.sessionRef,
          ...(claimedExecutor === undefined ? {} : { executor: claimedExecutor }),
          ...(envelope.payload.usage !== undefined ? { usage: envelope.payload.usage } : {}),
          recordedAt: receipt.recordedAt,
        };
      }
      return {
        taskId,
        state: 'complete',
        ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
        ...(envelope.payload.agentHomeProjection === undefined ? {} : { agentHomeProjection: envelope.payload.agentHomeProjection }),
        ...(envelope.payload.agentHomeMemoryChange === undefined ? {} : { agentHomeMemoryChange: envelope.payload.agentHomeMemoryChange }),
        ...(envelope.payload.residentMemoryOverLimit === undefined ? {} : { residentMemoryOverLimit: envelope.payload.residentMemoryOverLimit }),
        summary: envelope.payload.summary,
        ...(envelope.payload.finalMessage === undefined ? {} : { finalMessage: envelope.payload.finalMessage }),
        sessionRef: envelope.payload.sessionRef,
        ...(envelope.payload.artifactRefs !== undefined
          ? { artifactRefs: envelope.payload.artifactRefs }
          : {}),
        ...(envelope.payload.document !== undefined ? { document: envelope.payload.document } : {}),
        ...(claimedExecutor === undefined ? {} : { executor: claimedExecutor }),
        ...(envelope.payload.usage !== undefined ? { usage: envelope.payload.usage } : {}),
        ...(envelope.payload.preparedObservation === undefined
          ? {}
          : { preparedObservation: envelope.payload.preparedObservation }),
        recordedAt: receipt.recordedAt,
      };
    case 'task.fail':
      if (envelope.payload.sealed !== undefined) {
        return {
          taskId,
          state: 'failed',
          ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
          ...(envelope.payload.agentHomeProjection === undefined ? {} : { agentHomeProjection: envelope.payload.agentHomeProjection }),
          ...(envelope.payload.agentHomeMemoryChange === undefined ? {} : { agentHomeMemoryChange: envelope.payload.agentHomeMemoryChange }),
          ...(envelope.payload.residentMemoryOverLimit === undefined ? {} : { residentMemoryOverLimit: envelope.payload.residentMemoryOverLimit }),
          ...(envelope.payload.retryable !== undefined ? { retryable: envelope.payload.retryable } : {}),
          ...(envelope.payload.failure === undefined ? {} : { failure: readTaskFailure(envelope.payload.failure) }),
          ...(claimedExecutor === undefined ? {} : { executor: claimedExecutor }),
          ...(envelope.payload.usage !== undefined ? { usage: envelope.payload.usage } : {}),
          recordedAt: receipt.recordedAt,
        };
      }
      return {
        taskId,
        state: 'failed',
        ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
        ...(envelope.payload.agentHomeProjection === undefined ? {} : { agentHomeProjection: envelope.payload.agentHomeProjection }),
        ...(envelope.payload.agentHomeMemoryChange === undefined ? {} : { agentHomeMemoryChange: envelope.payload.agentHomeMemoryChange }),
        ...(envelope.payload.residentMemoryOverLimit === undefined ? {} : { residentMemoryOverLimit: envelope.payload.residentMemoryOverLimit }),
        ...(envelope.payload.recovery === undefined ? {} : { recovery: envelope.payload.recovery }),
        reason: envelope.payload.reason,
        terminalCause: envelope.payload.reason,
        ...(envelope.payload.retryable !== undefined
          ? { retryable: envelope.payload.retryable }
          : {}),
        ...(envelope.payload.failure === undefined ? {} : { failure: readTaskFailure(envelope.payload.failure) }),
        ...(claimedExecutor === undefined ? {} : { executor: claimedExecutor }),
        ...(envelope.payload.usage !== undefined ? { usage: envelope.payload.usage } : {}),
        ...(envelope.payload.preparedObservation === undefined
          ? {}
          : { preparedObservation: envelope.payload.preparedObservation }),
        recordedAt: receipt.recordedAt,
      };
    // `task.decline` is the pre-claim terminal (§3.2, `Offered -> Failed`).
    // It projects onto the same `failed` state as `task.fail` — there is no
    // separate declined state — and carries the device's own `retryable`
    // verbatim, exactly like `task.fail` does; this projection never decides
    // that a decline is retryable on the device's behalf.
    case 'task.decline':
      if (envelope.payload.sealed !== undefined) {
        return {
          taskId,
          state: 'failed',
          ...(envelope.payload.code === undefined ? {} : { ...readDeclineCode(envelope.payload.code), terminalCause: envelope.payload.code }),
          ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
          ...(envelope.payload.retryable !== undefined ? { retryable: envelope.payload.retryable } : {}),
          recordedAt: receipt.recordedAt,
        };
      }
      return {
        taskId,
        state: 'failed',
        ...(envelope.payload.code === undefined ? {} : readDeclineCode(envelope.payload.code)),
        ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
        reason: envelope.payload.reason,
        terminalCause: envelope.payload.reason,
        ...(envelope.payload.retryable !== undefined
          ? { retryable: envelope.payload.retryable }
          : {}),
        recordedAt: receipt.recordedAt,
      };
    case 'task.cancelled':
      if (envelope.payload.sealed !== undefined) {
        return {
          taskId,
          state: 'cancelled',
          ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
          ...(envelope.payload.agentHomeProjection === undefined ? {} : { agentHomeProjection: envelope.payload.agentHomeProjection }),
          ...(envelope.payload.agentHomeMemoryChange === undefined ? {} : { agentHomeMemoryChange: envelope.payload.agentHomeMemoryChange }),
          ...(envelope.payload.residentMemoryOverLimit === undefined ? {} : { residentMemoryOverLimit: envelope.payload.residentMemoryOverLimit }),
          ...(claimedExecutor === undefined ? {} : { executor: claimedExecutor }),
          ...(envelope.payload.usage !== undefined ? { usage: envelope.payload.usage } : {}),
          recordedAt: receipt.recordedAt,
        };
      }
      return {
        taskId,
        state: 'cancelled',
        ...(envelope.payload.agentRef === undefined ? {} : { agentRef: envelope.payload.agentRef }),
        ...(envelope.payload.agentHomeProjection === undefined ? {} : { agentHomeProjection: envelope.payload.agentHomeProjection }),
        ...(envelope.payload.agentHomeMemoryChange === undefined ? {} : { agentHomeMemoryChange: envelope.payload.agentHomeMemoryChange }),
        ...(envelope.payload.residentMemoryOverLimit === undefined ? {} : { residentMemoryOverLimit: envelope.payload.residentMemoryOverLimit }),
        ...(envelope.payload.reason !== undefined ? { reason: envelope.payload.reason } : {}),
        ...(envelope.payload.reason === undefined ? {} : { terminalCause: envelope.payload.reason }),
        ...(claimedExecutor === undefined ? {} : { executor: claimedExecutor }),
        ...(envelope.payload.usage !== undefined ? { usage: envelope.payload.usage } : {}),
        recordedAt: receipt.recordedAt,
      };
    default:
      throw new ByokCloudError(
        'terminal_receipt_unreadable',
        `The terminal receipt for task ${taskId} holds a ${envelope.type} envelope, which is not a terminal type.`,
      );
  }
}

function buildCanonicalOfferPayload(agent: string, requestBody: string | null): TaskOfferPayload {
  if (requestBody !== null) {
    try {
      const parsed: unknown = JSON.parse(requestBody);
      const checked = TaskOfferPayloadSchema.safeParse(parsed);
      if (checked.success) return checked.data;
    } catch {
      // Non-JSON opaque request body falls through to minimal valid current-protocol offer payload.
    }
  }
  return {
    instruction: requestBody ?? '',
    agentRef: { agentId: agent, profileRevision: 'v1' },
    session: { mode: 'fresh' },
    target: { lane: 'auto' },
    terminalProjection: { mode: 'none' },
    egressPolicy: {
      policyRevision: 'run-default',
      activity: { delivery: 'latest-value', maxCoalesceMs: 1_000, maxEventBytes: 65_536 },
      reliable: { maxPendingEventsPerAgent: 64, maxPendingBytesPerAgent: 262_144, maxPendingBytesPerTenant: 1_048_576 },
      transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
    },
  };
}

/**
 * Single source of truth for encoding kernel `Message` (`offer`/`cancel`) and stamping `RunMail`
 * into current-protocol wire envelopes, injected from the host layer into SQLite and Postgres `RunStore`s.
 */
export const encodeCanonicalRunMailbox: RunMailboxEncoder = Object.freeze<RunMailboxEncoder>({
  encodeMessage({ id, ts, seq, message, requestBody }) {
    const body = message.type === 'cancel'
      ? encodeEnvelope(createEnvelope('task.cancel', { reason: message.reason }, { id, ts, taskId: message.attempt, seq }))
      : encodeEnvelope(
          createEnvelope(
            'task.offer',
            buildCanonicalOfferPayload(message.agent, requestBody),
            { id, ts, taskId: message.attempt, seq },
          ),
        );
    decodeEnvelope(body);
    return body;
  },
  async prepareOffer({ tenant, installation, ts, message, requestBody }) {
    const payload = buildCanonicalOfferPayload(message.agent, requestBody);
    const agentRef = { agentId: payload.agentRef.agentId, profileRevision: payload.agentRef.profileRevision };
    const messageId = await taskOfferMessageId(tenant, message.attempt, installation, agentRef, hashOfferBytes);
    const offerReceipt = {
      key: `task-offer:${messageId}`,
      body: JSON.stringify({
        deviceId: installation,
        type: 'task.offer',
        delivery: 'atomic',
        payload,
      }),
    };
    return {
      messageId,
      agentRef,
      offerReceipt,
      encodeAtSeq(seq: number): string {
        const body = encodeEnvelope(
          createEnvelope('task.offer', payload, { id: messageId, ts, taskId: message.attempt, seq }),
        );
        decodeEnvelope(body);
        return body;
      },
    };
  },
  offerMessageId({ tenant, installation, taskId, agentRef }) {
    return taskOfferMessageId(tenant, taskId, installation, agentRef, hashOfferBytes);
  },
  stampMail(body, seq) {
    const parsed = decodeEnvelope(body);
    const next = parsed.seq === seq ? body : encodeEnvelope({ ...parsed, seq } as Parameters<typeof encodeEnvelope>[0]);
    decodeEnvelope(next);
    return next;
  },
});
