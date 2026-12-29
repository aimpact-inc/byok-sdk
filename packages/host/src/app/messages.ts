/**
 * `POST /byok/messages`: what a device says.
 *
 * Every entry has its own outcome. A device sends a batch again when it lost the answer. The kernel
 * recognizes a repeated report or refuses it, and neither changes anything.
 */
import { type AttemptId, type Executor, type TenantId, attemptId, executor, isCoreError } from '@byok-sdk/kernel';
import { type Attempt, type Command, admits_calls, decide, forgottenReport } from '@byok-sdk/kernel/attempt';
import { sha256Hex } from '@byok-sdk/kernel/internal';
import type { Refusal } from '@byok-sdk/kernel/run';
import {
  type ActivityBounds,
  type Clock,
  type DeviceDirectory,
  ObjectNotHereError,
  RunRefusedError,
} from '@byok-sdk/store';
import {
  type Envelope,
  MAX_BODY,
  MessagesSendRequestSchema,
  type MessagesSendResponse,
  type TaskOfferPayload,
  VERSION,
} from '@byok-sdk/wire';
import {
  DAEMON_TO_SERVER_TYPES,
  EnvelopeSchema,
  harnessSupportsTarget,
  isSealedPayload,
  isSealedTaskPlainOutput,
} from '@byok-sdk/wire/internal';
import { sameAgentRef } from '../agent-message-disposition.js';
import { WIRE_REFUSAL_REASONS, frameRefusal } from '../handlers/messages.js';
import { readBoundedJsonBody } from '../handlers/shared.js';
import {
  type ByokCloudObserver,
  type InboundRefusalReason,
  type InboundResult,
  SEALED_OUTPUT_TYPES,
  offerAllowsExecutor,
  refusalReasonFor,
  validateProgressEnvelope,
} from '../inbound.js';
import type { CloudRouteHandler } from '../router/registry.js';
import type { Runs } from '../runs/runs.js';
import { sealedCiphertextRef } from '../sealed-ciphertext.js';
import { type DeviceTerminal, reportFromDeviceTerminal } from '../terminal-result.js';
import { type AdmissionDeps, type Caller, authenticate, spend, unauthorized } from './admission.js';
import { offerId } from './render.js';

export interface MessagesDeps extends AdmissionDeps {
  readonly runs: Runs;
  readonly devices: DeviceDirectory;
  readonly clock: Clock;
  readonly activityBounds: ActivityBounds;
  readonly observer?: ByokCloudObserver;
}

type Claim = Extract<Envelope, { type: 'task.claim' }>;
type Outcome = NonNullable<MessagesSendResponse['outcomes']>[number];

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
      const result = await receive(deps, caller, envelope);
      outcomes.push({
        id: envelope.id,
        outcome: result.outcome,
        ...(result.outcome === 'rejected' ? { reason: WIRE_REFUSAL_REASONS[result.reason] } : {}),
      });
      if (envelope.type === 'conn.hello' && result.outcome !== 'rejected') greeted = true;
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

async function receive(deps: MessagesDeps, caller: Caller, envelope: Envelope): Promise<InboundResult> {
  let result: InboundResult;
  try {
    result = { outcome: await handle(deps, caller, envelope) };
  } catch (error) {
    result = { outcome: 'rejected', reason: refusalOf(error, envelope) };
  }
  const told = { tenantId: caller.tenant, deviceId: caller.installation };
  try {
    if (result.outcome === 'accepted') deps.observer?.onInboundCommitted({ ...told, envelope, outcome: 'accepted' });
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
  throw error;
}

function reasonOf(refusal: Refusal, envelope: Envelope, error: Error): InboundRefusalReason {
  // No report causes these.
  if (refusal === 'Ended' || refusal === 'AttemptMissing' || refusal === 'WaitTooLong') throw error;
  return refusalReasonFor(refusal, envelope.type);
}

async function handle(deps: MessagesDeps, caller: Caller, envelope: Envelope): Promise<'accepted' | 'duplicate'> {
  const { tenant, installation } = caller;
  if (envelope.type === 'conn.hello') {
    await greet(deps, caller, envelope.payload);
    return 'accepted';
  }
  if (!(DAEMON_TO_SERVER_TYPES as readonly string[]).includes(envelope.type)) throw new Refused('type_not_allowed');
  if (envelope.task_id === undefined) throw new Refused('task_id_missing');
  const attempt = await deps.runs.attempt(tenant, attemptOf(envelope.task_id));
  if (attempt?.installation !== installation) throw new Refused('task_not_found_for_device');
  switch (envelope.type) {
    case 'task.claim':
      return report(deps, tenant, attempt, await claimed(deps, caller, attempt, envelope), envelope);
    case 'task.started':
      return report(deps, tenant, attempt, { type: 'start', by: installation }, envelope);
    case 'task.complete':
    case 'task.fail':
    case 'task.decline':
    case 'task.cancelled':
      return report(deps, tenant, attempt, await settled(deps, caller, attempt, envelope), envelope);
    case 'task.progress': {
      const admission = admits_calls(attempt, installation);
      if (!admission.admitted) throw new Refused(refusalReasonFor(admission.refusal, envelope.type));
      const offer = await deps.runs.offer(tenant, attempt.id);
      if (offer === null) throw new Refused('attempt_already_settled');
      checkSealing(offer, envelope);
      // Progress is not stored, so nothing would hold its blob.
      if (sealedCiphertextRef(envelope.payload) !== undefined) throw new Refused('sealed_payload_unsupported');
      const invalid = validateProgressEnvelope(envelope, deps.activityBounds);
      if (invalid !== undefined) throw new Refused(invalid.reason);
      return 'accepted';
    }
    default:
      throw new Refused('type_not_allowed');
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

async function report(deps: MessagesDeps, tenant: TenantId, attempt: Attempt, command: Command, said: Envelope): Promise<'accepted' | 'duplicate'> {
  const applied = await deps.runs.report(tenant, attempt.id, command, BigInt(deps.clock.now().getTime()), said);
  return applied === 'replayed' ? 'duplicate' : 'accepted';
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

async function settled(deps: MessagesDeps, caller: Caller, attempt: Attempt, envelope: DeviceTerminal['envelope']): Promise<Command> {
  const { tenant, installation } = caller;
  const { payload } = envelope;
  const said = reportFromDeviceTerminal(envelope);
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
