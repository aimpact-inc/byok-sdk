import { readTaskAgentMessageBinding } from './task-agent-message.js';
import {
  agentMessageWithinLimit, parseAgentMessageDisposition, sameAgentRef,
  type AgentMessageConsumers, type AgentMessageDecision,
} from './agent-message-disposition.js';
import { taskOfferMessageId, hashOfferBytes } from './offer-identity.js';
/**
 * The single inbound choke point for every daemon -> cloud envelope.
 *
 * The reference server runs this gate inside a live `ConnectionHub`; here it
 * is a pure function over a tenant-closed facade, so the same order holds with
 * no connection, no session, and no cross-request state:
 *
 * Rate admission is not a gate step. `POST /byok/messages` charges its whole
 * batch, one token per envelope, before the first envelope reaches this gate
 * (`handlers/messages.ts`), so a refused batch applies nothing and a flood of
 * garbage-typed envelopes costs the same budget as well-formed ones.
 *
 * 1. **type-allow** — only `DAEMON_TO_SERVER_TYPES` may pass, plus the
 *    authenticated long-poll `conn.hello` capability snapshot handled below.
 *    A server -> daemon type arriving inbound, or anything unrecognized, is
 *    rejected before it is dispatched or counted accepted.
 * 2. **ownership** — an envelope must name an existing task targeted at this
 *    exact device, and a task already owned by a DIFFERENT device is dropped,
 *    never force-failed: force-failing on an authz mismatch
 *    would let an attacker who merely guesses a `taskId` kill the real owner's
 *    task. Unknown task ids are rejected before any task-scoped projection or
 *    dedup fact can be written.
 * 3. **apply/recover** — every lifecycle side effect is idempotent under the
 *    envelope's own durable identity. A retry after a partial failure resumes
 *    this step rather than being hidden by transport admission.
 * 4. **dedup** — only after every authoritative side effect converged do we
 *    mark the envelope complete. The next retry is then a no-op.
 *
 * A duplicate is still a wire-level success (§8.2): it just did not re-run
 * anything. Only `rejected` is excluded from `accepted`.
 *
 * 5. **observe** — an optional {@link ByokCloudObserver} is told, once, about
 *    each envelope whose write committed (`onInboundCommitted`) and about each
 *    envelope the gate refused, with a closed {@link InboundRefusalReason}
 *    (`onInboundRefused`). It runs after the outcome is fixed, it cannot
 *    change it, and it is not the admission hook.
 */
import {
  AGENT_CONTENT_ARTIFACT_READ_CAPABILITY,
  AGENT_CONTENT_TRANSCRIPT_READ_CAPABILITY,
  AGENT_CONTENT_WORKSPACE_READ_CAPABILITY,
  AGENT_EGRESS_POLICY_CAPABILITY,
  AGENT_EGRESS_RELIABLE_ACK_CAPABILITY,
  AGENT_MESSAGE_EGRESS_CAPABILITY,
  AgentContentReadPayloadSchema,
  AgentMessageDraftPayloadSchema,
  DAEMON_TO_SERVER_TYPES,
  decodeEnvelope,
  encodeEnvelope,
  harnessSupportsTarget,
  PROTOCOL_VERSION,
  SEALED_SPLIT_TABLE,
  steerRefusalEnvelopeId,
  isSealableMessageType,
  isSealedPayload,
  isSealedTaskPlainOutput,
  type AgentEventOrUnknown,
  type AgentRef,
  type AgentContentReceiptPayload,
  type AgentContentReadPayload,
  type AgentEgressReliablePayload,
  type AgentMessageDispositionPayload,
  type AgentMessagePublishPayload,
  type AgentMessageServerContext,
  type BlobRef,
  type ClaimedExecutor,
  type Envelope,
  type ExecutionTarget,
  type MessageType,
  type SealedSplitEntry,
  type TaskSealing,
} from '@byok-sdk/protocol';
import type { AttemptRefusal, AttemptReport, TenantId } from '@byok-sdk/core';
import {
  validateActivityAppend,
  type ActivityAppendInput,
  type ActivityTail,
} from './activity.js';
import {
  DEFAULT_ACTIVITY_BOUNDS,
  type ActivityBounds,
} from './coordination.js';
import {
  validateApprovalTimelineAppend,
  type ApprovalTimelineAppendInput,
} from './approval-timeline.js';
import { ByokCloudError, isCloudError } from './errors.js';
import { projectTerminalToReview } from './board-projection.js';
import { agentReliabilityKey } from './offer-identity.js';
import type { TenantBoundActivity, TenantStores } from './tenant-stores.js';
import type { TaskAttempt } from './stores/ports.js';
import {
  attemptReportFromEnvelopeJson,
  canonicalReportJson,
  terminalReceiptKey,
} from './attempt-transition.js';
export { terminalReceiptKey };
import { isTaskRedactionTombstone, sameTaskBody, taskRedactionReceiptKey } from './task-redaction.js';
import {
  releaseSealedCiphertext,
  retainSealedCiphertext,
  sealedCiphertextCommitted,
  sealedCiphertextHeld,
  sealedCiphertextRef,
} from './sealed-ciphertext.js';

export type InboundOutcome = 'accepted' | 'duplicate' | 'rejected';

/**
 * Why the gate answered `rejected`. Closed on purpose: every rejection path in
 * this file goes through {@link refuse}, whose parameter is this union, and the
 * gate's internal result type has no `rejected` member without a reason — so a
 * new rejection path that does not name one fails typecheck rather than
 * disappearing into an uncounted `rejected`.
 *
 * Internal observation vocabulary. `POST /byok/messages` maps these names
 * exhaustively to coarse wire codes; the internal names never reach the wire
 * and may be refined without a protocol revision.
 */
export const INBOUND_REFUSAL_REASONS = [
  // envelope-level
  'protocol_version_unsupported',
  'type_not_allowed',
  'sealed_payload_unsupported',
  'sealed_output_required',
  'sealed_ciphertext_invalid',
  'task_id_missing',
  'device_not_eligible',
  // conn.hello capability snapshot
  'hello_device_mismatch',
  'hello_protocol_version_unsupported',
  'hello_product_mismatch',
  'hello_capabilities_not_recorded',
  // agent.message.draft
  'agent_message_draft_invalid',
  // agent.message.publish
  'agent_message_attempt_mismatch',
  'agent_message_offer_binding_missing',
  'agent_message_binding_corrupt',
  'agent_message_binding_mismatch',
  'agent_message_too_large',
  'agent_message_already_deduplicated',
  'agent_message_reservation_conflict',
  'agent_message_admission_unconfirmed',
  // agent.egress.reliable / agent.content.receipt
  'egress_conflict',
  'content_receipt_event_request_mismatch',
  'content_receipt_request_unknown',
  'content_receipt_request_mismatch',
  'content_receipt_conflict',
  // task ownership
  'task_not_found_for_device',
  'task_owned_by_other_device',
  'task_not_claimed',
  'agent_identity_mismatch',
  'terminal_executor_mismatch',
  // task.claim
  'claim_device_mismatch',
  'claim_executor_mismatch',
  'claim_harness_unavailable',
  'claim_offer_mismatch',
  'claim_not_won',
  'attempt_already_claimed',
  'attempt_cancelled',
  'attempt_already_settled',
  'task_settled_by_cloud',
  // task.fail recovery
  'recovery_report_invalid',
  'recovery_offer_mismatch',
  // bounded payloads
  'activity_batch_too_large',
  'activity_batch_invalid',
  'approval_event_invalid',
  // terminal receipt
  'terminal_receipt_not_canonical',
  // task.steer_refused
  'steer_refusal_id_mismatch',
  'steer_refusal_unknown_steer',
] as const;
export type InboundRefusalReason = (typeof INBOUND_REFUSAL_REASONS)[number];

/** The only way to build a rejection: the reason is required and closed. */
interface Refused {
  readonly outcome: 'rejected';
  readonly reason: InboundRefusalReason;
}

function refuse(reason: InboundRefusalReason): Refused {
  return { outcome: 'rejected', reason };
}

/** The gate's internal result. `rejected` cannot be expressed without a reason. */
export type InboundResult = Refused | { readonly outcome: 'accepted' | 'duplicate' };

/**
 * One envelope whose write COMMITTED, handed to {@link ByokCloudObserver}.
 *
 * `outcome` is constant by construction — `accepted` is the only outcome that
 * committed anything — and is carried anyway because it names the fact in the
 * gate's own vocabulary rather than leaving the reader to infer it from the
 * hook's name. A `duplicate` re-ran nothing and a `rejected` wrote nothing;
 * neither appears here.
 */
export interface InboundCommitted {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  readonly envelope: Envelope;
  readonly outcome: Extract<InboundOutcome, 'accepted'>;
}

/**
 * Post-commit relay for the host (the `TaskHandle` fan-out `@byok-sdk/server`
 * drives off its live hub).
 *
 * Deliberately NOT the admission hook. `ByokCloudOptions.agentMessage.consume`
 * runs BEFORE a write and decides whether it happens; this runs AFTER one and
 * cannot decide anything: it returns `void`, it is called inside a `try`, and
 * a throw from it is swallowed with the outcome already fixed. An observer
 * that wants to refuse work has the admission hook; an observer here is
 * watching, not gating.
 *
 * Synchronous and cheap by contract — it runs inline on the request path.
 */
export interface ByokCloudObserver {
  /** Post-commit wake hint, including exact replays; durable receipts remain authoritative. */
  onAgentHomeProjectionCompleted?(readback: import('@byok-sdk/protocol').AgentHomeProjectionReadback): void;
  onMaintenance?(report: import('./maintenance.js').MaintenanceReport): void;
  onInboundCommitted(input: InboundCommitted): void;
  /**
   * One envelope the gate refused, with the reason. Same rules as
   * {@link onInboundCommitted}: synchronous, called inside a `try`, a throw is
   * swallowed, and it can never change the response (`rejected` is already
   * counted on the wire). `envelopeId` and `type` come from the device's own
   * envelope, so they are claims, not authority.
   */
  onInboundRefused?(input: InboundRefused): void;
}

/** One refused envelope, handed to {@link ByokCloudObserver.onInboundRefused}. */
export interface InboundRefused {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  readonly envelopeId: string;
  readonly type: MessageType;
  readonly reason: InboundRefusalReason;
}

export async function handleAgentMessagePublish(
  stores: TenantStores,
  deviceId: string,
  taskId: string,
  payload: AgentMessagePublishPayload,
  consumers: AgentMessageConsumers | undefined,
  alreadyDeduplicated: boolean,
): Promise<Refused | { readonly outcome: Exclude<InboundOutcome, 'rejected'>; readonly disposition?: AgentMessageDispositionPayload }> {
  const device = await stores.devices.get(deviceId);
  const attempt = await stores.tasks.get(taskId);
  const binding = await stores.receipts.get(`agent-message-offer:${deviceId}:${taskId}`);
  // #1045: the task's frozen sealing allows one form of its message. A sealed
  // message is refused first, as every sealed report of a task that does not
  // seal its category is.
  const sealing = attempt?.deviceId === deviceId
    ? await frozenOfferSealing(stores, deviceId, taskId, attempt.agentRef)
    : undefined;
  const sealsMessages = sealing !== 'redacted' && sealing?.categories.includes('agent-message') === true;
  if (payload.sealed !== undefined && !sealsMessages) return refuse('sealed_payload_unsupported');
  if (
    device === undefined || device.revoked ||
    !hasCapabilities(device.capabilities, [AGENT_MESSAGE_EGRESS_CAPABILITY])
  ) return refuse('device_not_eligible');
  if (attempt === undefined || attempt.deviceId !== deviceId) return refuse('task_not_found_for_device');
  if (binding === undefined) return refuse('agent_message_offer_binding_missing');
  if (isTaskRedactionTombstone(binding.body)) return refuse('agent_message_binding_mismatch');
  if (!sameAgentRef(attempt.agentRef, payload.agentRef)) {
    return refuse('agent_message_attempt_mismatch');
  }

  let frozen: { agentRef?: AgentRef; sessionRef?: string; requirement?: { contract?: string; contentType?: string; maxBytes?: number }; context?: AgentMessageServerContext };
  try { frozen = JSON.parse(binding.body) as typeof frozen; } catch { return refuse('agent_message_binding_corrupt'); }
  if (
    !sameAgentRef(frozen.agentRef!, payload.agentRef) ||
    frozen.context === undefined ||
    frozen.requirement?.contract !== payload.contract ||
    (frozen.sessionRef !== undefined && frozen.sessionRef !== payload.sessionRef) ||
    frozen.requirement.contentType !== payload.contentType ||
    typeof frozen.requirement.maxBytes !== 'number'
  ) return refuse('agent_message_binding_mismatch');
  if (payload.sealed === undefined && sealsMessages) return refuse('sealed_output_required');
  if (!agentMessageWithinLimit(payload, frozen.requirement.maxBytes)) return refuse('agent_message_too_large');
  // A sealed message above the inline limit names its ciphertext blob; every step so far only read.
  const ciphertextRef = sealedCiphertextRef(payload);
  if (ciphertextRef !== undefined && !(await sealedCiphertextCommitted(stores.objects, ciphertextRef))) {
    return refuse('sealed_ciphertext_invalid');
  }

  // Terminal receipt replay is intentionally before the live-state reservation:
  // an already-consumed side effect remains a replay even when the task has
  // subsequently become complete or cancellation-requested.
  const priorDisposition = await readAgentMessageDisposition(stores, deviceId, taskId, payload);
  if (priorDisposition !== undefined) {
    if (priorDisposition.outcome === 'refused') await stores.agentMessageDraft.delete(taskId);
    return { outcome: 'duplicate', disposition: priorDisposition };
  }

  if (alreadyDeduplicated) return refuse('agent_message_already_deduplicated');

  const payloadBody = JSON.stringify(payload);
  const reservation = await stores.tasks.reserveAgentMessage({
    taskId,
    deviceId,
    messageId: payload.messageId,
    payloadBody,
  });
  // Both a new reservation and an exact pending reservation may call the
  // product consumer. The consumer owns durable product idempotency under the
  // exact authenticated message identity; retrying it is what closes the
  // crash window where that product commit succeeded but our terminal CAS did
  // not. A conflicting or newly lifecycle-ineligible reservation still fails
  // closed in the store.
  if (reservation !== 'reserved' && reservation !== 'pending') return refuse('agent_message_reservation_conflict');
  // The task holds the blob of its admitted message while it lives.
  if (ciphertextRef !== undefined) await retainSealedCiphertext(stores.objects, taskId, ciphertextRef);

  const consume = messageConsumer(consumers, { tenant: stores.tenant, deviceId, taskId, context: frozen.context }, payload);
  let decision: AgentMessageDecision;
  if (consume === undefined) {
    if (reservation === 'pending') {
      throw new Error('Agent message consumer is unavailable while reconciling an exact pending admission.');
    }
    decision = { outcome: 'held', reasonCode: 'consumer_unavailable' };
  } else {
    // A throw cannot author a disposition: the product may have committed
    // immediately before the transport failed. Leave the exact reservation
    // pending so the same idempotent consume contract can reconcile it.
    decision = await consume();
  }
  const disposition = agentMessageDisposition(payload, decision);
  const admission = await stores.tasks.finalizeAgentMessage({
    taskId,
    deviceId,
    messageId: payload.messageId,
    payloadBody,
    terminalBody: JSON.stringify({ payload, disposition }),
  });
  // Only a redaction or archive that tombstoned the exact reservation fails
  // this CAS. Its reference release may have run before the retain above, so
  // the retain is undone here; a removal that commits later releases it itself.
  if (admission === undefined && ciphertextRef !== undefined) {
    await releaseSealedCiphertext(stores.objects, taskId, ciphertextRef);
  }
  const terminal = admission?.terminalBody === undefined
    ? undefined
    : parseAgentMessageDisposition(payload, admission.terminalBody);
  if (terminal?.outcome === 'refused') await stores.agentMessageDraft.delete(taskId);
  return terminal === undefined ? refuse('agent_message_admission_unconfirmed') : { outcome: 'accepted', disposition: terminal };
}

/** The consumer of the message's form: `consume` for plaintext, `consumeSealed` for a sealed message. */
function messageConsumer(
  consumers: AgentMessageConsumers | undefined,
  input: { readonly tenant: TenantStores['tenant']; readonly deviceId: string; readonly taskId: string; readonly context: AgentMessageServerContext },
  payload: AgentMessagePublishPayload,
): (() => Promise<AgentMessageDecision>) | undefined {
  if (payload.sealed === undefined) {
    const consume = consumers?.consume;
    return consume === undefined ? undefined : () => consume({ ...input, payload });
  }
  const consumeSealed = consumers?.consumeSealed;
  return consumeSealed === undefined ? undefined : () => consumeSealed({ ...input, payload });
}

function agentMessageDisposition(
  payload: AgentMessagePublishPayload,
  decision: AgentMessageDecision,
): AgentMessageDispositionPayload {
  return {
    agentRef: payload.agentRef,
    sessionRef: payload.sessionRef,
    contract: payload.contract,
    messageId: payload.messageId,
    cursor: payload.cursor,
    ...(payload.sealed === undefined ? { contentHash: payload.contentHash } : { contentMac: payload.sealed.contentMac }),
    outcome: decision.outcome,
    receiptId: crypto.randomUUID(),
    ...(decision.reasonCode === undefined ? {} : { reasonCode: decision.reasonCode }),
  };
}

/** Reads only a terminal immutable admission; pending rows have no disposition to acknowledge. */
export async function readAgentMessageDisposition(
  stores: TenantStores,
  deviceId: string,
  taskId: string,
  payload: AgentMessagePublishPayload,
): Promise<AgentMessageDispositionPayload | undefined> {
  const admission = await stores.tasks.readAgentMessage({
    taskId,
    deviceId,
    messageId: payload.messageId,
    payloadBody: JSON.stringify(payload),
  });
  return admission?.terminalBody === undefined ? undefined : parseAgentMessageDisposition(payload, admission.terminalBody);
}

function sameReliableEgress(
  expected: AgentEgressReliablePayload,
  actual: AgentEgressReliablePayload,
): boolean {
  return (
    sameAgentRef(expected.agentRef, actual.agentRef) &&
    expected.sessionRef === actual.sessionRef &&
    expected.policyRevision === actual.policyRevision &&
    expected.eventId === actual.eventId &&
    expected.cursor === actual.cursor &&
    expected.contentHash === actual.contentHash &&
    expected.byteCount === actual.byteCount &&
    JSON.stringify(expected.payload) === JSON.stringify(actual.payload)
  );
}

function contentReadCapability(surface: AgentContentReceiptPayload['surface']): string {
  switch (surface) {
    case 'workspace':
      return AGENT_CONTENT_WORKSPACE_READ_CAPABILITY;
    case 'transcript':
      return AGENT_CONTENT_TRANSCRIPT_READ_CAPABILITY;
    case 'artifact':
      return AGENT_CONTENT_ARTIFACT_READ_CAPABILITY;
  }
}

function hasCapabilities(capabilities: readonly string[] | undefined, required: readonly string[]): boolean {
  return capabilities !== undefined && required.every((capability) => capabilities.includes(capability));
}

function contentRequestReceiptKey(deviceId: string, agentRef: AgentRef, requestId: string): string {
  return agentReliabilityKey('agent-content-request', deviceId, agentRef, requestId);
}

function contentReceiptKey(deviceId: string, agentRef: AgentRef, requestId: string): string {
  return agentReliabilityKey('agent-content-receipt', deviceId, agentRef, requestId);
}

function matchesContentReadReceipt(request: AgentContentReadPayload, receipt: AgentContentReceiptPayload): boolean {
  return (
    request.requestId === receipt.requestId &&
    request.surface === receipt.surface &&
    request.actor.kind === receipt.actor.kind &&
    request.actor.id === receipt.actor.id &&
    sameAgentRef(request.agentRef, receipt.agentRef) &&
    request.sessionRef === receipt.sessionRef &&
    request.runtime === receipt.runtime &&
    request.cwd === receipt.cwd &&
    request.policyRevision === receipt.policyRevision &&
    request.target === receipt.target &&
    request.mimeType === receipt.mimeType &&
    request.decodeAs === receipt.decodeAs
  );
}

async function readContentRequest(
  stores: TenantStores,
  deviceId: string,
  agentRef: AgentRef,
  requestId: string,
): Promise<AgentContentReadPayload | undefined> {
  const stored = await stores.receipts.get(contentRequestReceiptKey(deviceId, agentRef, requestId));
  if (stored === undefined) return undefined;
  try {
    return AgentContentReadPayloadSchema.parse(JSON.parse(stored.body));
  } catch {
    return undefined;
  }
}

function inboundAgentRef(envelope: Envelope): AgentRef | undefined {
  switch (envelope.type) {
    case 'task.claim':
    case 'task.decline':
    case 'task.complete':
    case 'task.fail':
    case 'task.cancelled':
      return envelope.payload.agentRef;
    default:
      return undefined;
  }
}

const ATTEMPT_COMMAND_TYPES: readonly MessageType[] = [
  'task.claim',
  'task.started',
  'task.decline',
  'task.complete',
  'task.fail',
  'task.cancelled',
];

function refusalReasonFor(refusal: AttemptRefusal, type: Envelope['type']): InboundRefusalReason {
  switch (refusal) {
    case 'WrongInstallation':
      return 'task_not_found_for_device';
    case 'ExecutorMismatch':
      return type === 'task.claim' ? 'claim_executor_mismatch' : 'terminal_executor_mismatch';
    case 'NotClaimed':
      return 'task_not_claimed';
    case 'AlreadyClaimed':
      return 'attempt_already_claimed';
    case 'Cancelled':
      return 'attempt_cancelled';
    case 'AlreadySettled':
      return 'attempt_already_settled';
  }
}

function agentRefEchoRequired(envelope: Envelope): boolean {
  return envelope.type === 'task.claim' || TERMINAL_TYPES.includes(envelope.type);
}

const TERMINAL_TYPES: readonly MessageType[] = ['task.decline', 'task.complete', 'task.fail', 'task.cancelled'];
/** The types with a `task-output` sealed branch. */
const SEALED_OUTPUT_TYPES: readonly MessageType[] = (Object.keys(SEALED_SPLIT_TABLE) as (keyof typeof SEALED_SPLIT_TABLE)[])
  .filter((type) => SEALED_SPLIT_TABLE[type].category === 'task-output');

/**
 * The frozen `sealing` of a task, from its offer receipt, or `redacted` when
 * task redaction replaced that receipt. A task without a receipt has no
 * sealing.
 */
async function frozenOfferSealing(
  stores: TenantStores,
  deviceId: string,
  taskId: string,
  agentRef: AgentRef,
): Promise<Pick<TaskSealing, 'categories'> | 'redacted' | undefined> {
  const messageId = await taskOfferMessageId(stores.tenant, taskId, deviceId, agentRef, hashOfferBytes);
  const offer = await stores.receipts.get(`task-offer:${messageId}`);
  if (offer === undefined) return undefined;
  if (isTaskRedactionTombstone(offer.body)) return 'redacted';
  return (JSON.parse(offer.body) as { payload: { sealing?: TaskSealing } }).payload.sealing;
}

/**
 * The output rule of a task's frozen `sealing` (#654 12d). When the offer
 * sealed `task-output`, the device reports output sealed, or plaintext with
 * only the closed codes. Otherwise it reports no sealed output. A redacted
 * offer keeps no sealing, but a redacted task is terminal and stores nothing
 * new, so the rule has nothing to protect there.
 */
async function sealedOutputRefusal(
  stores: TenantStores,
  deviceId: string,
  taskId: string,
  agentRef: AgentRef,
  envelope: Envelope,
): Promise<Refused | undefined> {
  if (!SEALED_OUTPUT_TYPES.includes(envelope.type)) return undefined;
  const sealedType = isSealedPayload(envelope.type, envelope.payload);
  const sealing = await frozenOfferSealing(stores, deviceId, taskId, agentRef);
  if (sealing === 'redacted') return undefined;
  if (sealing === undefined || !sealing.categories.includes('task-output')) return sealedType ? refuse('sealed_payload_unsupported') : undefined;
  if (sealedType) return undefined;
  return isSealedTaskPlainOutput(envelope.type, envelope.payload, sealing.categories) ? undefined : refuse('sealed_output_required');
}

export async function handleInboundEnvelope(
  stores: TenantStores,
  deviceId: string,
  envelope: Envelope,
  activityBounds: ActivityBounds = DEFAULT_ACTIVITY_BOUNDS,
  agentMessageConsume?: Parameters<typeof handleAgentMessagePublish>[4],
  observer?: ByokCloudObserver,
  now: string = new Date().toISOString(),
): Promise<InboundResult> {
  // Everything that decides the outcome lives in a helper typed Promise<InboundResult>,
  // so a 'rejected' cannot reach the exit below without a reason for the observer.
  const result = await resolveInboundResult(stores, deviceId, envelope, activityBounds, agentMessageConsume, now);
  const { outcome } = result;
  // One notification per envelope, at the ONE exit the gate has. Firing from
  // the gate's own return points instead would have to be repeated at each of
  // them and would be one edit away from firing twice or not at all.
  if (observer !== undefined) {
    if (outcome === 'accepted') {
      try {
        observer.onInboundCommitted({ tenantId: stores.tenant, deviceId, envelope, outcome });
      } catch {
        // The write already committed. A relay that throws is the host's problem
        // to see in its own instrumentation; it cannot retract a durable fact, so
        // it does not get to change what this route answers either.
      }
    } else if (result.outcome === 'rejected') {
      try {
        observer.onInboundRefused?.({
          tenantId: stores.tenant,
          deviceId,
          envelopeId: envelope.id,
          type: envelope.type,
          reason: result.reason,
        });
      } catch {
        // Same contract: the answer is already fixed and counted on the wire.
      }
    }
  }
  return result;
}

async function resolveInboundResult(
  stores: TenantStores,
  deviceId: string,
  envelope: Envelope,
  activityBounds: ActivityBounds,
  agentMessageConsume: Parameters<typeof handleAgentMessagePublish>[4] | undefined,
  now: string,
): Promise<InboundResult> {
  // This exported entrypoint can be called without the HTTP schema boundary.
  // Refuse before reserving an envelope identity or mutating task lifecycle.
  if (envelope.v !== PROTOCOL_VERSION) return refuse('protocol_version_unsupported');
  return applyInboundGate(stores, deviceId, envelope, activityBounds, agentMessageConsume, now);
}

async function applyInboundGate(
  stores: TenantStores,
  deviceId: string,
  envelope: Envelope,
  activityBounds: ActivityBounds,
  agentMessageConsume: Parameters<typeof handleAgentMessagePublish>[4] | undefined,
  now: string,
): Promise<InboundResult> {
  // Long-poll has no live WS handshake. A bearer-authenticated conn.hello is
  // therefore accepted only as a capability snapshot for the same device
  // principal, and is persisted in the durable device row. This is the sole
  // cloud path that admits the target capability; presence is not consulted.
  if (envelope.type === 'conn.hello') {
    if (envelope.payload.deviceId !== deviceId) return refuse('hello_device_mismatch');
    if (!envelope.payload.protocolVersions.includes(PROTOCOL_VERSION)) return refuse('hello_protocol_version_unsupported');
    const device = await stores.devices.get(deviceId);
    if (device === undefined || device.revoked) return refuse('device_not_eligible');
    if (device.productId !== envelope.payload.productId) return refuse('hello_product_mismatch');
    if ((await stores.devices.recordCapabilities({ capabilities: envelope.payload.capabilities, harnesses: envelope.payload.harnesses })) === undefined) {
      return refuse('hello_capabilities_not_recorded');
    }
    return completeInboundEnvelope(stores, deviceId, envelope.id, undefined);
  }

  if (!(DAEMON_TO_SERVER_TYPES as readonly MessageType[]).includes(envelope.type)) return refuse('type_not_allowed');
  // Progress and approval rows expire and release nothing, so their sealed
  // forms are inline only (12e, the split table's `inlineOnly`).
  const ciphertextRef = sealedCiphertextRef(envelope.payload);
  if (ciphertextRef !== undefined && isSealableMessageType(envelope.type)
    && (SEALED_SPLIT_TABLE[envelope.type] as SealedSplitEntry).inlineOnly === true) return refuse('sealed_payload_unsupported');

  if (envelope.type === 'agent.message.draft') {
    const parsed = AgentMessageDraftPayloadSchema.safeParse(envelope.payload);
    if (!parsed.success) return refuse('agent_message_draft_invalid');
    let binding;
    try { binding = await readTaskAgentMessageBinding(stores, deviceId, envelope.task_id, parsed.data.agentRef); }
    catch { return refuse('agent_message_draft_invalid'); }
    // A draft is plaintext, so a task with any sealing streams none (#654 §6.1).
    if (binding === undefined
      || await stores.tasks.readTaskAgentMessage({ taskId: envelope.task_id, deviceId }) !== undefined
      || await stores.receipts.get(terminalReceiptKey(envelope.task_id)) !== undefined
      || await frozenOfferSealing(stores, deviceId, envelope.task_id, binding.attempt.agentRef) !== undefined) {
      return refuse('agent_message_draft_invalid');
    }
    const applied = await stores.agentMessageDraft.apply({ ...parsed.data, taskId: envelope.task_id, deviceId,
      maxBytes: binding.frozen.requirement.maxBytes, now });
    // A terminal or publish may commit while this ephemeral write is in flight.
    // Recheck after apply so that lifecycle deletion cannot leave a late row.
    if (await stores.receipts.get(terminalReceiptKey(envelope.task_id)) !== undefined
      || await stores.tasks.readTaskAgentMessage({ taskId: envelope.task_id, deviceId }) !== undefined) {
      await stores.agentMessageDraft.delete(envelope.task_id);
    } else if (applied === 'applied' && parsed.data.text.length > 0 && binding.attempt.ownerDeviceId !== undefined) {
      // Ownership read before the apply: a claim that commits after this draft
      // landed must not make the draft count as post-claim output.
      await stores.tasks.recordFirstOutput({ taskId: envelope.task_id, deviceId });
    }
    return completeInboundEnvelope(stores, deviceId, envelope.id, parsed.data.agentRef);
  }

  if (envelope.type === 'agent.message.publish') {
    const message = await handleAgentMessagePublish(
      stores,
      deviceId,
      envelope.task_id,
      envelope.payload,
      agentMessageConsume,
      false,
    );
    return message.outcome === 'rejected'
      ? message
      : completeInboundEnvelope(stores, deviceId, envelope.id, envelope.payload.agentRef);
  }

  if (envelope.type === 'agent.egress.reliable') {
    const device = await stores.devices.get(deviceId);
    if (
      device === undefined ||
      device.revoked ||
      !hasCapabilities(device.capabilities, [AGENT_EGRESS_POLICY_CAPABILITY, AGENT_EGRESS_RELIABLE_ACK_CAPABILITY])
    ) {
      return refuse('device_not_eligible');
    }
    const recorded = await stores.egress.record({
      deviceId,
      payload: envelope.payload,
      receiptId: crypto.randomUUID(),
    });
    if (!recorded.created && !sameReliableEgress(recorded.record.payload, envelope.payload)) return refuse('egress_conflict');
    return completeInboundEnvelope(stores, deviceId, envelope.id, envelope.payload.agentRef);
  }

  if (envelope.type === 'agent.content.receipt') {
    const device = await stores.devices.get(deviceId);
    if (device === undefined || device.revoked) return refuse('device_not_eligible');
    if (envelope.payload.eventId !== envelope.payload.requestId) return refuse('content_receipt_event_request_mismatch');
    if (!hasCapabilities(device.capabilities, [contentReadCapability(envelope.payload.surface), AGENT_EGRESS_RELIABLE_ACK_CAPABILITY])) {
      return refuse('device_not_eligible');
    }
    const request = await readContentRequest(stores, deviceId, envelope.payload.agentRef, envelope.payload.requestId);
    if (request === undefined) return refuse('content_receipt_request_unknown');
    if (!matchesContentReadReceipt(request, envelope.payload)) return refuse('content_receipt_request_mismatch');
    const key = contentReceiptKey(deviceId, envelope.payload.agentRef, envelope.payload.requestId);
    // The durable fact is the protocol-validated payload, not a transport
    // envelope whose id/timestamp changes when the Agent replays its spool.
    // Zod has already projected this to its canonical field order, so equal
    // protocol facts have one byte representation while a changed cursor or
    // BlobRef metadata is rejected as a conflicting second receipt.
    const body = JSON.stringify(envelope.payload);
    const receipt = await stores.receipts.record({ key, body });
    if (!receipt.created && receipt.receipt.body !== body) return refuse('content_receipt_conflict');
    return completeInboundEnvelope(stores, deviceId, envelope.id, envelope.payload.agentRef);
  }

  const taskId = envelope.task_id;
  // Every `DAEMON_TO_SERVER_TYPES` member requires `task_id` at the schema
  // level; this is the defensive restatement, not a second contract.
  if (taskId === undefined) return refuse('task_id_missing');

  const attempt = await stores.tasks.get(taskId);
  // The offered target is immutable for every execution kind. Attempt-lifecycle
  // commands (`task.claim`, `task.started`, terminals) defer phase/claim/executor
  // rules to `decideAttempt` inside one store transaction; non-command reports
  // (progress, artifact, approvals, steer_refused) remain fenced here.
  if (attempt === undefined || attempt.deviceId !== deviceId) return refuse('task_not_found_for_device');
  if (attempt.ownerDeviceId !== undefined && attempt.ownerDeviceId !== deviceId) return refuse('task_owned_by_other_device');
  if (!ATTEMPT_COMMAND_TYPES.includes(envelope.type)) {
    if (
      attempt.status === 'cancelled' && attempt.terminalCause !== undefined
      && await stores.receipts.get(terminalReceiptKey(taskId)) === undefined
    ) return refuse('task_settled_by_cloud');
    if (attempt.ownerDeviceId === undefined) return refuse('task_not_claimed');
  }
  if (envelope.type === 'task.claim' && envelope.payload.deviceId !== deviceId) return refuse('claim_device_mismatch');
  if (envelope.type === 'task.claim') {
    const rejected = await checkOfferBinding(stores, deviceId, attempt, envelope, 'claim_offer_mismatch');
    if (rejected !== undefined) return rejected;
  }
  if (envelope.type === 'task.fail' && envelope.payload.recovery !== undefined) {
    // Recovery reports a local decision interrupted across the claim boundary.
    // It cannot manufacture cloud execution ownership, nor loosen claimed identity.
    // An interruption is reported in plaintext with a closed code (#654 12d).
    if (envelope.payload.sealed !== undefined || envelope.payload.reason !== 'daemon_interrupted' || envelope.payload.retryable !== false) {
      return refuse('recovery_report_invalid');
    }
    const rejected = await checkOfferBinding(stores, deviceId, attempt, envelope, 'recovery_offer_mismatch');
    if (rejected !== undefined) return rejected;
  }

  // Agent identity is an exact-match boundary. A missing echo is a mismatch
  // just like a different id or profile revision; accepting it would let an
  // unrelated session write a terminal for the durable Agent attempt.
  if (
    agentRefEchoRequired(envelope) &&
    !sameAgentRef(attempt.agentRef, inboundAgentRef(envelope))
  ) {
    return refuse('agent_identity_mismatch');
  }
  // A redacted or archived terminal task has already deleted its ciphertext
  // blobs and holds no new references. Keep routing terminal envelopes through
  // `applyCommand` / `decideRedactedAttempt` (so tombstoned `absent`, wrong
  // type, and wrong executor refusals match inline terminals), skipping only
  // blob existence and retain/release checks.
  const contentRemovedTerminal =
    ciphertextRef !== undefined &&
    TERMINAL_TASK_STATUSES.includes(attempt.status) &&
    await taskContentRemoved(stores, attempt);
  const sealingRefusal = await sealedOutputRefusal(stores, deviceId, taskId, attempt.agentRef, envelope);
  if (sealingRefusal !== undefined) return sealingRefusal;
  // A sealed terminal or artifact above the inline limit names its ciphertext
  // blob, which the task then holds while it lives. Every step so far only
  // read, so a refusal here leaves no state.
  if (
    ciphertextRef !== undefined &&
    !contentRemovedTerminal &&
    !(await sealedCiphertextCommitted(stores.objects, ciphertextRef))
  ) {
    return refuse('sealed_ciphertext_invalid');
  }
  const activityBatch = activityBatchOf(taskId, envelope);
  if (activityBatch !== undefined) {
    try {
      validateActivityBatch(activityBatch, activityBounds);
    } catch (caught) {
      if (isCloudError(caught, 'activity_batch_too_large')) return refuse('activity_batch_too_large');
      if (isCloudError(caught, 'coordination_input_invalid')) return refuse('activity_batch_invalid');
      throw caught;
    }
  }

  const approvalInput = approvalTimelineAppendInput(taskId, envelope);
  if (approvalInput !== undefined) {
    try {
      validateApprovalTimelineAppend(approvalInput);
    } catch (caught) {
      if (isCloudError(caught, 'coordination_input_invalid')) return refuse('approval_event_invalid');
      throw caught;
    }
  }

  let settled: InboundResult | undefined;
  try {
    settled = await applyLifecycle(stores, deviceId, taskId, envelope, activityBounds, contentRemovedTerminal);
  } catch (caught) {
    if (isCloudError(caught, 'activity_batch_too_large')) return refuse('activity_batch_too_large');
    if (isCloudError(caught, 'activity_task_settled') || isCloudError(caught, 'approval_timeline_settled')) return refuse('task_settled_by_cloud');
    if (isCloudError(caught, 'activity_history_gap')) return refuse('task_settled_by_cloud');
    throw caught;
  }
  if (settled !== undefined) return settled;
  return completeInboundEnvelope(stores, deviceId, envelope.id, attempt.agentRef);
}

const TERMINAL_TASK_STATUSES: readonly string[] = ['complete', 'failed', 'cancelled'];

/** Marks an envelope complete only after all of its authoritative facts converged. */
async function completeInboundEnvelope(
  stores: TenantStores,
  deviceId: string,
  envelopeId: string,
  agentRef: AgentRef | undefined,
): Promise<InboundResult> {
  const duplicate = agentRef === undefined
    ? await stores.dedup.checkAndRecord(deviceId, envelopeId)
    : await stores.dedup.checkAndRecordAgent(deviceId, agentRef, envelopeId);
  return { outcome: duplicate ? 'duplicate' : 'accepted' };
}

/**
 * The lifecycle half. Deliberately thin: S3a records ownership, the coarse
 * attempt status, the terminal receipt, and bounded activity/approval
 * observations. Plaintext artifacts share the activity log; task results and
 * truth/board facts retain their existing authorities.
 */
async function applyLifecycle(
  stores: TenantStores,
  deviceId: string,
  taskId: string,
  envelope: Envelope,
  activityBounds: ActivityBounds,
  contentRemovedTerminal: boolean,
): Promise<InboundResult | undefined> {
  switch (envelope.type) {
    case 'task.claim': {
      // The claiming adapter's own self-report, carried straight through as
      // the write-once claim snapshot. Nothing is read from `DeviceRecord.capabilities`
      // (`conn.hello`), which describes a device build rather than this adapter.
      const applied = await stores.tasks.applyCommand({
        taskId,
        type: 'claim',
        by: deviceId,
        executor: envelope.payload.executor.id,
        ...(envelope.payload.capabilities === undefined
          ? {}
          : { capabilities: envelope.payload.capabilities }),
        parseTerminalReceipt: (storedBody) => parseCanonicalTerminalReceipt(taskId, storedBody),
      });
      if (applied === undefined) return refuse('task_not_found_for_device');
      if (applied.decision === 'corrupt_receipt') return refuse('terminal_receipt_not_canonical');
      if (applied.decision === 'refuse') return refuse(refusalReasonFor(applied.refusal, envelope.type));
      return undefined;
    }
    case 'task.started': {
      const applied = await stores.tasks.applyCommand({
        taskId,
        type: 'start',
        by: deviceId,
        parseTerminalReceipt: (storedBody) => parseCanonicalTerminalReceipt(taskId, storedBody),
      });
      if (applied === undefined) return refuse('task_not_found_for_device');
      if (applied.decision === 'corrupt_receipt') return refuse('terminal_receipt_not_canonical');
      if (applied.decision === 'refuse') return refuse(refusalReasonFor(applied.refusal, envelope.type));
      return undefined;
    }
    case 'task.decline':
      return recordTerminal(stores, deviceId, taskId, envelope, contentRemovedTerminal);
    case 'task.progress': {
      const batch = activityBatchOf(taskId, envelope);
      if (batch !== undefined) await appendActivityEvents(stores.activity, batch, activityBounds);
      return;
    }
    case 'task.await_approval':
      await stores.approvals.append(approvalTimelineAppendInput(taskId, envelope)!);
      return;
    case 'task.approval_resolved':
      await stores.approvals.append(approvalTimelineAppendInput(taskId, envelope)!);
      return;
    case 'task.complete':
      return recordTerminal(stores, deviceId, taskId, envelope, contentRemovedTerminal);
    case 'task.fail':
      return recordTerminal(stores, deviceId, taskId, envelope, contentRemovedTerminal);
    case 'task.cancelled':
      return recordTerminal(stores, deviceId, taskId, envelope, contentRemovedTerminal);
    case 'task.artifact': {
      const activity = activityBatchOf(taskId, envelope);
      if (activity !== undefined) await appendActivityEvents(stores.activity, activity, activityBounds);
      // Sealed artifacts remain outside the log until #1045 item 6; their existing blob hold is unchanged.
      const ref = envelope.payload.sealed === undefined ? undefined : sealedCiphertextRef(envelope.payload);
      if (ref === undefined) return;
      // One reference per (blob, task): a replay cannot tell its reference
      // from the one an earlier delivery added. So an artifact on a terminal
      // task changes no reference. A new one holds no blob, and a replay keeps
      // the earlier hold until redaction releases it.
      const before = await stores.tasks.get(taskId);
      if (before === undefined || TERMINAL_TASK_STATUSES.includes(before.status)) return;
      await retainSealedCiphertext(stores.objects, taskId, ref);
      // Redaction releases the task's references again after it commits, so
      // only a redaction that has already finished can miss this one.
      if (await stores.receipts.get(taskRedactionReceiptKey(taskId)) !== undefined) {
        await releaseSealedCiphertext(stores.objects, taskId, ref);
      }
      return;
    }
    case 'task.steer_refused':
      return recordSteerRefusal(stores, deviceId, taskId, envelope);
    default:
      return;
  }
}

/**
 * Wire v7 (#2009): the device's first answer to a steer it did not deliver.
 * It changes no task state and is taken in every state, terminal included.
 * A recorded refusal is answered before the mailbox is read, because the
 * steer's row may since have been dead-lettered or removed. Only the first
 * refusal must prove the cloud sent this steer to this device for this task.
 * The recorded refusal, not the bounded envelope dedup, makes a replay a
 * `duplicate`: the ring may have evicted the id, or never received it.
 */
async function recordSteerRefusal(
  stores: TenantStores,
  deviceId: string,
  taskId: string,
  envelope: Extract<Envelope, { type: 'task.steer_refused' }>,
): Promise<InboundResult | undefined> {
  const { steerMessageId, reason } = envelope.payload;
  if (envelope.id !== await steerRefusalEnvelopeId(steerMessageId)) return refuse('steer_refusal_id_mismatch');
  if (await stores.steerRefusals.get(taskId, steerMessageId) !== undefined) return { outcome: 'duplicate' };
  const steer = await stores.mailbox.readMessage({ deviceId, messageId: steerMessageId });
  if (steer === undefined || !namesSteerOf(steer.body, taskId)) return refuse('steer_refusal_unknown_steer');
  const { created } = await stores.steerRefusals.record({ taskId, steerMessageId, reason, deviceId });
  return created ? undefined : { outcome: 'duplicate' };
}

/** The mailbox row is the cloud's own encoded `task.steer` for this task; a tombstone or another type is not. */
function namesSteerOf(body: string, taskId: string): boolean {
  try {
    const row = JSON.parse(body) as { readonly type?: unknown; readonly task_id?: unknown };
    return row.type === 'task.steer' && row.task_id === taskId;
  } catch {
    return false;
  }
}

/** Every admitted progress envelope has an activity row, including empty batches. */
const activityEncoder = new TextEncoder();

function validateActivityEvents(
  events: readonly AgentEventOrUnknown[],
  dropped: number,
  bounds: ActivityBounds,
): void {
  if (!Number.isSafeInteger(dropped) || dropped < 0) {
    throw new ByokCloudError(
      'coordination_input_invalid',
      'Activity dropped must be a non-negative integer.',
    );
  }
  if (events.length > bounds.maxEvents) {
    throw new ByokCloudError(
      'activity_batch_too_large',
      `Activity batch must contain 0..${bounds.maxEvents} events.`,
    );
  }
  const encoded = JSON.stringify(events);
  if (activityEncoder.encode(encoded).length > bounds.maxBytes) {
    throw new ByokCloudError(
      'activity_batch_too_large',
      `Activity batch exceeds ${bounds.maxBytes} UTF-8 bytes.`,
    );
  }
}

type ActivityBatch = ActivityAppendInput extends infer Input
  ? Input extends ActivityAppendInput ? Omit<Input, 'ttlMs' | 'capacity'> : never
  : never;

function validateActivityBatch(input: ActivityBatch, bounds: ActivityBounds): void {
  if ('events' in input) validateActivityEvents(input.events, input.dropped, bounds);
  validateActivityAppend({ ...input, ttlMs: bounds.ttlMs, capacity: bounds.capacity });
}

async function appendActivityEvents(
  activity: TenantBoundActivity,
  input: ActivityBatch,
  bounds: ActivityBounds,
): Promise<ActivityTail> {
  validateActivityBatch(input, bounds);
  return activity.append({ ...input, ttlMs: bounds.ttlMs, capacity: bounds.capacity });
}

function activityBatchOf(taskId: string, envelope: Envelope): Parameters<typeof appendActivityEvents>[1] | undefined {
  const source = { taskId, sourceEnvelopeId: envelope.id, dropped: 0 };
  if (envelope.type === 'task.artifact' && envelope.payload.sealed === undefined) {
    return { taskId, sourceEnvelopeId: envelope.id, artifact: envelope.payload };
  }
  if (envelope.type !== 'task.progress') return undefined;
  if (envelope.payload.sealed !== undefined) return { ...source, batchSeq: envelope.payload.seq, sealed: envelope.payload.sealed };
  return { ...source, batchSeq: envelope.payload.seq, events: envelope.payload.events };
}

function approvalTimelineAppendInput(
  taskId: string,
  envelope: Envelope,
): ApprovalTimelineAppendInput | undefined {
  switch (envelope.type) {
    case 'task.await_approval':
      return {
        taskId,
        sourceEnvelopeId: envelope.id,
        event: envelope.payload.sealed === undefined
          ? { type: 'approval_requested', summary: envelope.payload.summary, approvalId: envelope.payload.approvalId }
          : { type: 'approval_requested', approvalId: envelope.payload.approvalId, sealed: envelope.payload.sealed },
      };
    case 'task.approval_resolved':
      return {
        taskId,
        sourceEnvelopeId: envelope.id,
        event: {
          type: 'approval_resolved',
          approvalId: envelope.payload.approvalId,
          decision: envelope.payload.decision,
          resolvedBy: envelope.payload.resolvedBy,
          at: envelope.payload.at,
        },
      };
    default:
      return undefined;
  }
}

/**
 * First terminal wins (§12.6.4: 不覆写第一份事实). A retried terminal — same
 * task, new envelope id, so dedup does not catch it — records nothing new and
 * leaves the attempt status where the first one put it.
 *
 * What gets stored is `encodeEnvelope(envelope)`: the canonical v1 encoding of
 * the envelope this gate already zod-parsed, NOT the device's original byte
 * sequence. The two are semantically identical by the frozen codec's own
 * round-trip guarantee, but they are not necessarily byte-identical (key
 * order, whitespace, and any field the schema drops are the parser's call, not
 * the device's) — so this receipt is evidence of the first terminal FACT, not
 * a byte-faithful capture of the first terminal REQUEST. S3b's local journal
 * is where the device's own bytes are kept.
 */
/**
 * Authoritative wire-layer check for stored terminal receipts passed into
 * store-layer `applyCommand` so `store` never imports `@byok-sdk/protocol`.
 */
function parseCanonicalTerminalReceipt(taskId: string, body: string): AttemptReport | undefined {
  let envelope: Envelope;
  try {
    envelope = decodeEnvelope(body);
  } catch {
    return undefined;
  }
  if (
    !TERMINAL_TYPES.includes(envelope.type) ||
    envelope.task_id !== taskId ||
    encodeEnvelope(envelope) !== body
  ) {
    return undefined;
  }
  return attemptReportFromEnvelopeJson(body, taskId);
}

async function recordTerminal(
  stores: TenantStores,
  deviceId: string,
  taskId: string,
  envelope: Extract<Envelope, { type: 'task.complete' | 'task.fail' | 'task.decline' | 'task.cancelled' }>,
  contentRemovedTerminal: boolean,
): Promise<Refused | undefined> {
  const body = encodeEnvelope(envelope);
  const report = attemptReportFromEnvelopeJson(body, taskId);
  if (report === undefined) return refuse('terminal_receipt_not_canonical');
  const [terminalBodySha256, reportSha256] = await Promise.all([
    hashOfferBytes(activityEncoder.encode(body)),
    hashOfferBytes(activityEncoder.encode(canonicalReportJson(report))),
  ]);
  const executor = envelope.type === 'task.decline' ? null : (envelope.payload.executor?.id ?? null);
  const cause = terminalCauseOf(envelope);
  // The task holds a sealed terminal's blob before any receipt names it,
  // except on a content-removed terminal task whose blobs were already deleted.
  const ciphertextRef = contentRemovedTerminal ? undefined : sealedCiphertextRef(envelope.payload);
  const heldBefore = ciphertextRef !== undefined && await sealedCiphertextHeld(stores.objects, ciphertextRef);
  if (ciphertextRef !== undefined) await retainSealedCiphertext(stores.objects, taskId, ciphertextRef);
  const applied = await stores.tasks.applyCommand({
    taskId,
    type: 'settle',
    by: deviceId,
    executor,
    report,
    terminalReceiptBody: body,
    ...(cause === undefined ? {} : { terminalCause: cause }),
    parseTerminalReceipt: (storedBody) => parseCanonicalTerminalReceipt(taskId, storedBody),
    terminalBodySha256,
    reportSha256,
  });
  if (applied === undefined) {
    if (ciphertextRef !== undefined) await releaseUnusedSealedCiphertext(stores, taskId, body, ciphertextRef, heldBefore);
    return refuse('task_not_found_for_device');
  }
  if (applied.decision === 'corrupt_receipt') {
    if (ciphertextRef !== undefined) await releaseUnusedSealedCiphertext(stores, taskId, body, ciphertextRef, heldBefore);
    return refuse('terminal_receipt_not_canonical');
  }
  if (applied.decision === 'refuse') {
    if (ciphertextRef !== undefined) await releaseUnusedSealedCiphertext(stores, taskId, body, ciphertextRef, heldBefore);
    return refuse(refusalReasonFor(applied.refusal, envelope.type));
  }
  if (applied.decision === 'replay') {
    const existing = await stores.receipts.get(terminalReceiptKey(taskId));
    if (ciphertextRef !== undefined) {
      await releaseUnusedSealedCiphertext(stores, taskId, body, ciphertextRef, heldBefore, existing);
    }
    if (existing !== undefined && isTaskRedactionTombstone(existing.body)) return;
  }
  await stores.agentMessageDraft.delete(taskId);
  if (applied.attempt.cancellation === undefined) {
    await projectTerminalToReview(stores.board, taskId);
  }
  return undefined;
}

/**
 * Releases a sealed terminal's blob hold when the terminal did not become the
 * stored receipt: after redaction a task holds nothing, while a losing retry
 * releases only a blob that nothing held before (leaving offer/steer holds intact).
 */
async function releaseUnusedSealedCiphertext(
  stores: TenantStores,
  taskId: string,
  body: string,
  ciphertextRef: BlobRef,
  heldBefore: boolean,
  loadedExisting?: { readonly body: string } | undefined,
): Promise<void> {
  const existing = loadedExisting === undefined
    ? await stores.receipts.get(terminalReceiptKey(taskId))
    : loadedExisting;
  if (
    existing === undefined
      ? !heldBefore
      : existing.body !== body &&
        storedCiphertextHash(existing.body) !== ciphertextRef.contentHash &&
        (isTaskRedactionTombstone(existing.body) || !heldBefore)
  ) {
    await releaseSealedCiphertext(stores.objects, taskId, ciphertextRef);
  }
}

/** The ciphertext blob hash a stored terminal names; none for a plaintext terminal or a tombstone. */
/** Redaction writes an audit receipt; the archive step (#1120) sets `archivedAt`. Either removed the task's content. */
async function taskContentRemoved(stores: TenantStores, attempt: TaskAttempt): Promise<boolean> {
  return attempt.archivedAt !== undefined || await taskRedacted(stores, attempt.taskId);
}

/** An explicit redaction's audit receipt; the archive writes none. */
async function taskRedacted(stores: TenantStores, taskId: string): Promise<boolean> {
  return await stores.receipts.get(taskRedactionReceiptKey(taskId)) !== undefined;
}

/**
 * Check a claim or recovery against its sealed offer, retaining each report's
 * missing-offer and archive rules. A claim's executor, and the executor an
 * unclaimed recovery names, must be one the offer's target allows; a claimed
 * recovery's executor is fenced by the caller.
 */
async function checkOfferBinding(
  stores: TenantStores,
  deviceId: string,
  attempt: TaskAttempt,
  envelope: Extract<Envelope, { type: 'task.claim' | 'task.fail' }>,
  reason: 'claim_offer_mismatch' | 'recovery_offer_mismatch',
): Promise<Refused | undefined> {
  const messageId = await taskOfferMessageId(stores.tenant, attempt.taskId, deviceId, attempt.agentRef, hashOfferBytes);
  if (envelope.type === 'task.fail' && envelope.payload.recovery?.offerId !== messageId) return refuse(reason);
  const offer = await stores.receipts.get(`task-offer:${messageId}`);
  if (offer === undefined) return refuse(reason);
  if (isTaskRedactionTombstone(offer.body)) {
    // Only an archive without explicit redaction permits replay. A claim
    // needs its immutable ownership snapshot; unclaimed recovery needs the
    // exact recorded terminal. Claimed harness identity is fenced by the caller.
    if (!(await archivedWithoutRedaction(stores, attempt))) return refuse(reason);
    if (attempt.ownerDeviceId === undefined) {
      if (envelope.type === 'task.claim') return refuse(reason);
      const terminal = await stores.receipts.get(terminalReceiptKey(attempt.taskId));
      if (terminal === undefined || !(await sameTaskBody(terminal.body, encodeEnvelope(envelope), { sha256: hashOfferBytes }))) {
        return refuse(reason);
      }
    }
    return;
  }
  const { target } = (JSON.parse(offer.body) as { payload: { target: ExecutionTarget } }).payload;
  if (envelope.type === 'task.claim') {
    const executor = envelope.payload.executor;
    if (!offerAllowsExecutor(target, executor)) return refuse(reason);
    if (attempt.status === 'offered') {
      const device = await stores.devices.get(deviceId);
      const harness = device?.harnesses?.find(harness => harness.id === executor.id);
      if (harness === undefined || !harnessSupportsTarget(harness, target)) {
        return refuse('claim_harness_unavailable');
      }
    }
    return;
  }
  // An unclaimed interruption may name the executor its device admitted. It is
  // compared against the offer target while the attempt has no claim (`offered`
  // or unclaimed `cancel_requested`); claimed and settled phases are decided by
  // `decideAttempt`.
  const reported = envelope.payload.executor;
  const unclaimedOpen =
    attempt.ownerDeviceId === undefined &&
    (attempt.status === 'offered' || attempt.status === 'cancel_requested');
  return !unclaimedOpen || reported === undefined || offerAllowsExecutor(target, reported)
    ? undefined : refuse('terminal_executor_mismatch');
}

/** A claim or unclaimed interruption must match the original offer's target. */
function offerAllowsExecutor(target: ExecutionTarget, executor: ClaimedExecutor): boolean {
  return target.lane === 'auto' || target.harnessId === executor.id;
}

/** The archive (#1120) removed the content, and no explicit redaction did: redaction's refusals take precedence. */
async function archivedWithoutRedaction(stores: TenantStores, attempt: TaskAttempt): Promise<boolean> {
  return attempt.archivedAt !== undefined && !(await taskRedacted(stores, attempt.taskId));
}

function storedCiphertextHash(body: string): string | undefined {
  try {
    return sealedCiphertextRef(decodeEnvelope(body).payload)?.contentHash;
  } catch {
    return undefined;
  }
}

function terminalCauseOf(
  envelope: Extract<Envelope, { type: 'task.complete' | 'task.fail' | 'task.decline' | 'task.cancelled' }>,
): string | undefined {
  if (envelope.type === 'task.complete') return undefined;
  if (envelope.payload.sealed === undefined) return envelope.payload.reason;
  return envelope.type === 'task.decline' ? envelope.payload.code : undefined;
}
