/**
 * `POST /byok/messages`: what a device says.
 *
 * Every entry has its own outcome. A device sends a batch again when it lost the answer. The kernel
 * recognizes a repeated report or refuses it, and neither changes anything.
 */
import { type AttemptId, type Executor, attemptId, executor, isCoreConflictError, isCoreError, runConclusion } from '@byok-sdk/kernel';
import type { Refusal as ApprovalRefusal } from '@byok-sdk/kernel/approval';
import { type Attempt, type AttemptAdmission, type Command, admits_calls, admits_output, decide, forgottenReport } from '@byok-sdk/kernel/attempt';
import { sha256Hex } from '@byok-sdk/kernel/internal';
import type { Refusal } from '@byok-sdk/kernel/run';
import {
  type ActivityBounds,
  type Applied,
  type Clock,
  type AgentMessageDraftStore,
  type CoreStores,
  type DeviceDirectory,
  ObjectNotHereError,
  RunRefusedError,
} from '@byok-sdk/store';
import {
  AGENT_EGRESS_POLICY_CAPABILITY,
  AGENT_EGRESS_RELIABLE_ACK_CAPABILITY,
  AGENT_MESSAGE_EGRESS_CAPABILITY,
  type AgentRef,
  type ClaimedExecutor,
  type Envelope,
  type ExecutionTarget,
  MAX_BODY,
  MessagesSendRequestSchema,
  type MessagesSendResponse,
  type TaskOfferPayload,
  VERSION,
} from '@byok-sdk/wire';
import {
  DAEMON_TO_SERVER_TYPES,
  EnvelopeSchema,
  MESSAGE_TYPES,
  SEALED_SPLIT_TABLE,
  harnessSupportsTarget,
  isSealedPayload,
  isSealedTaskPlainOutput,
  steerRefusalEnvelopeId,
} from '@byok-sdk/wire/internal';
import { readBoundedJsonBody } from '../handlers/shared.js';
import type { ByokCloudObserver } from '../observer.js';
import { type InboundRefusalReason, WIRE_REFUSAL_REASONS, refusalReasonFor } from '../refusals.js';
import type { CloudRouteHandler } from '../router/registry.js';
import { AgentMessageRefusedError } from '../runs/agent-messages.js';
import { ApprovalRefusedError } from '../runs/approvals.js';
import { contentReadCapability } from '../runs/egress.js';
import { sameAgentRef } from '../runs/rows.js';
import type { Runs } from '../runs/runs.js';
import { type DeviceTerminal, reportOf } from '../runs/terminal.js';
import { sealedCiphertextRef } from '../runs/work.js';
import { type AdmissionDeps, type Caller, type ContactDeps, authenticate, refuseRevoked, spend, unauthorized } from './admission.js';
import type { Live, LiveOutput } from './live.js';
import type { LiveDedup } from './live-dedup.js';
import { offerId } from './render.js';

export interface MessagesDeps extends AdmissionDeps, ContactDeps {
  readonly runs: Runs;
  readonly live: Live;
  readonly heard: LiveDedup;
  readonly devices: DeviceDirectory;
  readonly drafts: AgentMessageDraftStore;
  /** Has an item for a run under the id of the run, if the product put one there. */
  readonly board: CoreStores['board'];
  readonly clock: Clock;
  readonly activityBounds: ActivityBounds;
  readonly observer?: ByokCloudObserver;
}

type Claim = Extract<Envelope, { type: 'task.claim' }>;
type Result = { readonly outcome: 'accepted' | 'duplicate' } | { readonly outcome: 'rejected'; readonly reason: InboundRefusalReason };
type Outcome = NonNullable<MessagesSendResponse['outcomes']>[number];

const MAX_APPROVAL_ID = 200;
const MAX_SUMMARY_BYTES = 16 * 1024;

/** The messages whose sealed form is output of a task. */
const SEALED_OUTPUT_TYPES: readonly string[] = Object.entries(SEALED_SPLIT_TABLE)
  .filter(([, { category }]) => category === 'task-output')
  .map(([type]) => type);

/** Ends the handling of one entry. Everything before it only read. */
class Refused extends Error {
  constructor(readonly reason: InboundRefusalReason) {
    super(reason);
  }
}

export function messagesHandler(deps: MessagesDeps): CloudRouteHandler {
  return async (c) => {
    const caller = await authenticate(c, deps);
    if (caller === undefined) return unauthorized(c);
    const body = await readBoundedJsonBody(c, MAX_BODY);
    if (body.tooLarge) return c.json({ error: 'request body too large' }, 413);
    const batch = MessagesSendRequestSchema.safeParse(body.body);
    if (!batch.success) return c.json({ error: 'messages must be an array of envelopes with UUID ids' }, 400);
    // The whole batch or nothing: a batch that applied in part would spend the budget on its own duplicates.
    const limited = await spend(c, deps, caller, 'envelope', batch.data.messages.length);
    if (limited !== undefined) return limited;

    const outcomes: Outcome[] = [];
    let greeted = false;
    for (const entry of batch.data.messages) {
      const refusal = frameRefusal(entry);
      const decoded = refusal === undefined ? EnvelopeSchema.safeParse(entry) : undefined;
      if (!decoded?.success) {
        outcomes.push({ id: entry.id, outcome: 'rejected', reason: refusal ?? 'payload_invalid' });
        continue;
      }
      const envelope = decoded.data;
      let result: Result;
      try {
        result = await receive(deps, caller, envelope);
      } catch (error) {
        return refuseRevoked(c, deps, error);
      }
      // From the entry, because an observer can change the envelope that it is given.
      outcomes.push({
        id: entry.id,
        outcome: result.outcome,
        ...(result.outcome === 'rejected' ? { reason: WIRE_REFUSAL_REASONS[result.reason] } : {}),
      });
      if (entry.type === 'conn.hello' && result.outcome !== 'rejected') greeted = true;
      if (result.outcome === 'accepted') await deps.onContact?.(caller.tenant, caller.installation);
    }
    const rejected = outcomes.filter(({ outcome }) => outcome === 'rejected').length;
    return c.json({
      accepted: outcomes.length - rejected,
      outcomes,
      ...(rejected > 0 ? { rejected } : {}),
      ...(greeted
        ? { ingress: { activityMaxEvents: deps.activityBounds.maxEvents, activityMaxBytes: deps.activityBounds.maxBytes } }
        : {}),
    } satisfies MessagesSendResponse, 200);
  };
}

/**
 * Answers an entry of another version of the wire before it is decoded. A device of another version reads the first
 * answer and stops, and does not send a type again that the Host does not know. Both answers never change.
 */
function frameRefusal(entry: { readonly v: number; readonly [key: string]: unknown }): 'protocol_version_unsupported' | 'type_unsupported' | undefined {
  if (entry.v !== VERSION) return 'protocol_version_unsupported';
  return typeof entry.type === 'string' && !(MESSAGE_TYPES as readonly string[]).includes(entry.type) ? 'type_unsupported' : undefined;
}

async function receive(deps: MessagesDeps, caller: Caller, envelope: Envelope): Promise<Result> {
  let result: Result;
  try {
    result = { outcome: await handle(deps, caller, envelope) };
  } catch (error) {
    result = { outcome: 'rejected', reason: refusalOf(error, envelope) };
  }
  const told = { tenantId: caller.tenant, deviceId: caller.installation };
  try {
    if (result.outcome === 'accepted') deps.observer?.onInboundCommitted({ ...told, envelope });
    if (result.outcome === 'rejected') {
      deps.observer?.onInboundRefused?.({ ...told, envelopeId: envelope.id, type: envelope.type, reason: result.reason });
    }
  } catch {
    // The outcome is fixed. An observer that throws cannot change it.
  }
  return result;
}

/**
 * The reason of a refusal. Throws again what is no refusal, and then the device sends the whole batch
 * again. The work that a follower adds to a report can fail too, and the report is not to blame for it.
 */
function refusalOf(error: unknown, envelope: Envelope): InboundRefusalReason {
  if (error instanceof Refused) return error.reason;
  if (error instanceof ObjectNotHereError && error.hash === sealedCiphertextRef(envelope.payload)?.contentHash) {
    return 'sealed_ciphertext_invalid';
  }
  if (error instanceof RunRefusedError) return reasonOf(error.refusal, envelope, error);
  if (error instanceof ApprovalRefusedError) return approvalReason(error.refusal);
  if (error instanceof AgentMessageRefusedError) return error.reason;
  throw error;
}

function reasonOf(refusal: Refusal, envelope: Envelope, error: Error): InboundRefusalReason {
  // No report causes these.
  if (refusal === 'Ended' || refusal === 'AttemptMissing' || refusal === 'WaitTooLong') throw error;
  return refusalReasonFor(refusal, envelope.type);
}

function approvalReason(refusal: ApprovalRefusal): InboundRefusalReason {
  switch (refusal) {
    case 'AttemptClosed':
    case 'Closed':
      return 'attempt_already_settled';
    case 'AttemptNotRunning':
      return 'task_not_running';
    case 'AttemptNotClosing':
    case 'AlreadyWaiting':
    case 'NotWaiting':
    case 'Conflict':
      return 'approval_state_conflict';
  }
}

async function handle(deps: MessagesDeps, caller: Caller, envelope: Envelope): Promise<'accepted' | 'duplicate'> {
  const { tenant, installation } = caller;
  if (envelope.type === 'conn.hello') {
    await greet(deps, caller, envelope.payload);
    return 'accepted';
  }
  if (!(DAEMON_TO_SERVER_TYPES as readonly string[]).includes(envelope.type)) throw new Refused('type_not_allowed');
  const now = BigInt(deps.clock.now().getTime());
  if (envelope.type === 'agent.egress.reliable') {
    await assertAdvertises(deps, caller, [AGENT_EGRESS_POLICY_CAPABILITY, AGENT_EGRESS_RELIABLE_ACK_CAPABILITY]);
    const recorded = await deps.runs.recordEgress(tenant, installation, envelope.payload, now);
    if (recorded === 'conflict') throw new Refused('egress_conflict');
    return outcomeOf(recorded);
  }
  if (envelope.type === 'agent.content.receipt') {
    const { payload } = envelope;
    if (payload.eventId !== payload.requestId) throw new Refused('content_receipt_event_request_mismatch');
    await assertAdvertises(deps, caller, [contentReadCapability(payload.surface), AGENT_EGRESS_RELIABLE_ACK_CAPABILITY]);
    const recorded = await deps.runs.completeContentRead(tenant, installation, payload, now);
    if (recorded === 'unknown') throw new Refused('content_receipt_request_unknown');
    if (recorded === 'mismatch') throw new Refused('content_receipt_request_mismatch');
    if (recorded === 'conflict') throw new Refused('content_receipt_conflict');
    return outcomeOf(recorded);
  }
  if (envelope.task_id === undefined) throw new Refused('task_id_missing');
  const attempt = await deps.runs.attempt(tenant, attemptOf(envelope.task_id));
  if (attempt?.installation !== installation) throw new Refused('task_not_found_for_device');
  switch (envelope.type) {
    case 'task.claim':
      return report(deps, caller, attempt, await claimed(deps, caller, attempt, envelope), envelope);
    case 'task.started':
      return report(deps, caller, attempt, { type: 'start', by: installation }, envelope);
    case 'task.complete':
    case 'task.fail':
    case 'task.decline':
    case 'task.cancelled':
      return report(deps, caller, attempt, await settled(deps, caller, attempt, envelope), envelope);
    case 'task.progress': {
      assertAdmitted(admits_calls(attempt, installation), envelope);
      const { agentRef } = await checkOutput(deps, caller, attempt, envelope);
      assertWithinBounds(envelope.payload, deps.activityBounds);
      return output(deps, caller, attempt, agentRef, envelope);
    }
    case 'task.artifact': {
      const { payload } = envelope;
      if (payload.sealed === undefined) assertAdmitted(admits_calls(attempt, installation), envelope);
      // The device can repeat it after its last report, and then there is nothing more to keep.
      else if (isEndedByDevice(attempt)) return 'duplicate';
      else assertAdmitted(admits_output(attempt, installation), envelope);
      const { agentRef } = await checkOutput(deps, caller, attempt, envelope);
      const blob = sealedCiphertextRef(payload);
      if (blob !== undefined) await deps.runs.hold(tenant, attempt.id, blob);
      return output(deps, caller, attempt, agentRef, envelope);
    }
    case 'task.await_approval': {
      const admission = admits_output(attempt, installation);
      if (!admission.admitted && admission.refusal === 'NotClaimed') assertAdmitted(admission, envelope);
      await checkOutput(deps, caller, attempt, envelope);
      const { payload } = envelope;
      assertQuestion(payload);
      const asked = await deps.runs.awaitApproval(tenant, attempt.id, payload, now);
      deps.live.reported(tenant, attempt, false);
      return outcomeOf(asked);
    }
    case 'task.approval_resolved': {
      const admission = admits_output(attempt, installation);
      if (!admission.admitted && admission.refusal === 'NotClaimed') assertAdmitted(admission, envelope);
      const { approvalId, decision } = envelope.payload;
      const resolved = await deps.runs.resolveApproval(tenant, attempt.id, approvalId, { decision });
      deps.live.reported(tenant, attempt, false);
      return outcomeOf(resolved);
    }
    case 'task.steer_refused': {
      const { steerMessageId, reason } = envelope.payload;
      if (envelope.id !== await steerRefusalEnvelopeId(steerMessageId)) throw new Refused('steer_refusal_id_mismatch');
      const refused = await deps.runs.refuseSteer(tenant, attempt.id, steerMessageId, reason, now);
      if (refused === 'unknown') throw new Refused('steer_refusal_unknown_steer');
      return outcomeOf(refused);
    }
    case 'agent.message.publish': {
      await assertAdvertises(deps, caller, [AGENT_MESSAGE_EGRESS_CAPABILITY]);
      const { applied, outcome } = await deps.runs.publish(tenant, attempt, envelope.payload, now);
      // An accepted text stays for the view of the user until the work ends.
      if (outcome === 'refused') await deps.drafts.delete(tenant, attempt.id);
      deps.live.drafted(tenant, attempt.id);
      return outcomeOf(applied);
    }
    case 'agent.message.draft':
      return draft(deps, caller, attempt, envelope, now);
    default:
      throw new Refused('type_not_allowed');
  }
}

function assertQuestion(payload: Extract<Envelope, { type: 'task.await_approval' }>['payload']): void {
  const { approvalId } = payload;
  const summary = 'summary' in payload ? payload.summary : '';
  if (approvalId.trim() === '' || approvalId.length > MAX_APPROVAL_ID || new TextEncoder().encode(summary).length > MAX_SUMMARY_BYTES) {
    throw new Refused('approval_event_invalid');
  }
}

function assertWithinBounds(
  payload: Extract<Envelope, { type: 'task.progress' }>['payload'],
  { maxEvents, maxBytes }: ActivityBounds,
): void {
  const { seq } = payload;
  const events = 'events' in payload ? payload.events : undefined;
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Refused('activity_batch_invalid');
  if (events !== undefined && (events.length > maxEvents || new TextEncoder().encode(JSON.stringify(events)).length > maxBytes)) {
    throw new Refused('activity_batch_too_large');
  }
}

/** Refuses an id that no attempt can have. */
function attemptOf(id: string): AttemptId {
  return validId(() => attemptId(id));
}

function executorOf(id: string): Executor {
  return validId(() => executor(id));
}

function validId<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw isCoreError(error, 'id_invalid') ? new Refused('task_id_missing') : error;
  }
}

async function greet(
  { devices }: MessagesDeps,
  { tenant, installation, product }: Caller,
  hello: Extract<Envelope, { type: 'conn.hello' }>['payload'],
): Promise<void> {
  if (hello.deviceId !== installation) throw new Refused('hello_device_mismatch');
  if (!hello.protocolVersions.includes(VERSION)) throw new Refused('hello_protocol_version_unsupported');
  if (hello.productId !== product) throw new Refused('hello_product_mismatch');
  const kept = await devices.recordCapabilities(tenant, {
    deviceId: installation, capabilities: hello.capabilities, harnesses: hello.harnesses,
  });
  if (kept === undefined) throw new Refused('hello_capabilities_not_recorded');
}

function outcomeOf(applied: Applied): 'accepted' | 'duplicate' {
  return applied === 'replayed' ? 'duplicate' : 'accepted';
}

async function assertAdvertises({ devices }: MessagesDeps, { tenant, installation }: Caller, required: readonly string[]): Promise<void> {
  const capabilities = (await devices.get(tenant, installation))?.capabilities;
  if (!required.every((capability) => capabilities?.includes(capability))) throw new Refused('device_not_eligible');
}

function assertAdmitted(admission: AttemptAdmission, { type }: Envelope): void {
  if (!admission.admitted) throw new Refused(refusalReasonFor(admission.refusal, type));
}

function isEndedByDevice({ phase }: Attempt): boolean {
  if (phase.phase !== 'settled') return false;
  const { settlement } = phase;
  return settlement.by === 'installation' || (settlement.by === 'host' && 'report' in settlement.closed_by);
}

/** Checks output that is not a report. Only an artifact or a report can name a blob, because no run would hold another one. */
async function checkOutput({ runs }: MessagesDeps, { tenant }: Caller, attempt: Attempt, envelope: Envelope): Promise<TaskOfferPayload> {
  const offer = await runs.offer(tenant, attempt.id);
  if (offer === null) throw new Refused('attempt_already_settled');
  checkSealing(offer, envelope);
  if (envelope.type !== 'task.artifact' && sealedCiphertextRef(envelope.payload) !== undefined) throw new Refused('sealed_payload_unsupported');
  return offer;
}

/** Output that is not stored, for whoever watches the run. */
function output(deps: MessagesDeps, caller: Caller, attempt: Attempt, agent: AgentRef, said: LiveOutput): 'accepted' | 'duplicate' {
  const outcome = once(deps, caller, agent, said);
  if (outcome === 'accepted') deps.live.output(caller.tenant, attempt, said);
  return outcome;
}

/** Only this process knows that something was here before that is not stored. */
function once({ heard }: MessagesDeps, { tenant, installation }: Caller, agent: AgentRef, { id }: Envelope): 'accepted' | 'duplicate' {
  const scope = JSON.stringify([tenant, installation, agent.agentId, agent.profileRevision]);
  return heard.isNew(scope, id) ? 'accepted' : 'duplicate';
}

/** Text that the user sees while the agent still writes its message. It is plain, so sealed work has none. */
async function draft(
  deps: MessagesDeps,
  caller: Caller,
  attempt: Attempt,
  envelope: Extract<Envelope, { type: 'agent.message.draft' }>,
  now: bigint,
): Promise<'accepted' | 'duplicate'> {
  const { runs, drafts, clock } = deps;
  const { tenant, installation } = caller;
  const { payload } = envelope;
  const isOver = async () =>
    (await runs.attempt(tenant, attempt.id))?.phase.phase === 'settled' || await runs.agentMessage(tenant, attempt.id) !== null;
  const offer = await runs.offer(tenant, attempt.id);
  if (offer?.messageEgress === undefined || offer.sealing !== undefined || !sameAgentRef(offer.agentRef, payload.agentRef) || await isOver()) {
    throw new Refused('agent_message_draft_invalid');
  }
  const applied = await drafts.apply(tenant, {
    ...payload, taskId: attempt.id, deviceId: installation, maxBytes: offer.messageEgress.maxBytes, now: clock.now().toISOString(),
  });
  // The end of the work or the message can be committed between the check and the draft, and nothing would remove the draft.
  if (await isOver()) await drafts.delete(tenant, attempt.id);
  else if (applied === 'applied' && payload.text.length > 0 && attempt.phase.phase !== 'offered') await runs.firstOutput(tenant, attempt.id, now);
  deps.live.drafted(tenant, attempt.id);
  return once(deps, caller, offer.agentRef, envelope);
}

async function report(deps: MessagesDeps, { tenant }: Caller, attempt: Attempt, command: Command, said: Envelope): Promise<'accepted' | 'duplicate'> {
  const applied = await deps.runs.report(tenant, attempt.id, command, BigInt(deps.clock.now().getTime()), said);
  if (command.type === 'settle') {
    // Also after a replay, because the process can stop between the two commits.
    await deps.drafts.delete(tenant, attempt.id);
    await showForReview(deps, tenant, attempt);
    deps.live.drafted(tenant, attempt.id);
  }
  deps.live.reported(tenant, attempt, command.type === 'settle');
  return outcomeOf(applied);
}

/** Moves the board item of a run to review when the run ended with an answer of its device. */
async function showForReview({ runs, board }: MessagesDeps, tenant: Caller['tenant'], { id: attempt, run: id }: Attempt): Promise<void> {
  if (id === undefined) return;
  const run = await runs.get(tenant, id);
  const kind = run === null ? undefined : runConclusion(run)?.kind;
  const phase = (await runs.attempt(tenant, attempt))?.phase;
  // A run that the Host ended while it waited for a retry has such an attempt too.
  const isStoppedByDevice = kind === 'cancelled' && phase?.phase === 'settled'
    && phase.settlement.by === 'installation' && phase.settlement.report.kind === 'cancelled';
  if (kind !== 'completed' && kind !== 'failed' && kind !== 'declined' && !isStoppedByDevice) return;
  if ((await board.get(tenant, id))?.status !== 'in_progress') return;
  try {
    await board.updateStatus(tenant, { itemId: id, expectedStatus: 'in_progress', status: 'in_review' });
  } catch (error) {
    // Somebody moved the item in the meantime, and that counts.
    if (!isCoreConflictError(error)) throw error;
  }
}

async function claimed(deps: MessagesDeps, caller: Caller, attempt: Attempt, { payload }: Claim): Promise<Command> {
  const { tenant, installation } = caller;
  if (payload.deviceId !== installation) throw new Refused('claim_device_mismatch');
  const command: Command = { type: 'claim', by: installation, executor: executorOf(payload.executor.id) };
  const offer = await deps.runs.offer(tenant, attempt.id);
  if (offer === null) return repeated(attempt, command);
  if (!offerAllowsExecutor(offer.target, payload.executor)) throw new Refused('claim_offer_mismatch');
  if (!sameAgentRef(offer.agentRef, payload.agentRef)) throw new Refused('agent_identity_mismatch');
  if (attempt.phase.phase === 'offered') {
    const device = await deps.devices.get(tenant, installation);
    const harness = device?.harnesses?.find(({ id }) => id === payload.executor.id);
    if (harness === undefined || !harnessSupportsTarget(harness, offer.target)) throw new Refused('claim_harness_unavailable');
  }
  return command;
}

function offerAllowsExecutor(target: ExecutionTarget, { id }: ClaimedExecutor): boolean {
  return target.lane === 'auto' || target.harnessId === id;
}

async function settled(deps: MessagesDeps, caller: Caller, attempt: Attempt, envelope: DeviceTerminal['envelope']): Promise<Command> {
  const { tenant, installation } = caller;
  const { payload } = envelope;
  const said = reportOf(envelope);
  const echoed = envelope.type === 'task.decline' ? undefined : envelope.payload.executor;
  const command: Command = {
    type: 'settle',
    by: installation,
    executor: echoed === undefined ? null : executorOf(echoed.id),
    // The digest stays when the content of the run goes.
    report: said.kind === 'completed' ? { kind: 'completed', result: `sha256:${sha256Hex(said.result)}` } : said,
  };
  const recovery = envelope.type === 'task.fail' ? envelope.payload.recovery : undefined;
  if (recovery !== undefined && envelope.type === 'task.fail'
    && (envelope.payload.sealed !== undefined || envelope.payload.reason !== 'daemon_interrupted' || envelope.payload.retryable !== false)) {
    throw new Refused('recovery_report_invalid');
  }
  const offer = await deps.runs.offer(tenant, attempt.id);
  if (offer === null) return repeated(attempt, command);
  if (recovery !== undefined && recovery.offerId !== await offerId(tenant, installation, attempt.id, offer.agentRef)) {
    throw new Refused('recovery_offer_mismatch');
  }
  if (echoed !== undefined && !offerAllowsExecutor(offer.target, echoed)) throw new Refused('terminal_executor_mismatch');
  // Another Agent, or another revision of it, cannot speak for this work.
  if (!sameAgentRef(offer.agentRef, payload.agentRef)) throw new Refused('agent_identity_mismatch');
  checkSealing(offer, envelope);
  return command;
}

/** The run ended long ago and its offer is forgotten, so there is nothing to compare a new report with. */
function repeated(attempt: Attempt, command: Command): Command {
  const asKept: Command = command.type === 'settle' ? { ...command, report: forgottenReport(command.report) } : command;
  if (decide(attempt, asKept).decision === 'commit') throw new Refused('attempt_already_settled');
  return asKept;
}

/** Output is sealed when, and only when, the offer sealed it. The closed codes of a device may stay plain. */
function checkSealing({ sealing }: TaskOfferPayload, envelope: Envelope): void {
  if (!SEALED_OUTPUT_TYPES.includes(envelope.type)) return;
  const isSealed = isSealedPayload(envelope.type, envelope.payload);
  if (sealing?.categories.includes('task-output') !== true) {
    if (isSealed) throw new Refused('sealed_payload_unsupported');
  } else if (!isSealed && !isSealedTaskPlainOutput(envelope.type, envelope.payload, sealing.categories)) {
    throw new Refused('sealed_output_required');
  }
}
