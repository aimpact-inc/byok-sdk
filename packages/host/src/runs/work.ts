import { type AgentId, type Home, type InstallationId, type Retry, type RunId, type Submission, agentId } from '@byok-sdk/kernel';
import { isProviderProfileModelId } from '@byok-sdk/kernel/internal';
import type { DeviceRecord } from '@byok-sdk/store';
import { ByokCloudError, StoreNotRegisteredError } from '@byok-sdk/store';
import {
  type AgentMessageServerContext,
  AgentMessageServerContextSchema,
  type BlobRef,
  type HostOfferPlainPayload,
  type HostOfferSealedPayload,
  type TaskOfferPayload,
  requiredReceiverCapabilities,
} from '@byok-sdk/wire';
import {
  AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY,
  HostOfferPlainPayloadSchema,
  HostOfferSealedPayloadSchema,
  NATIVE_SESSIONS_CAPABILITY,
  TaskOfferPayloadSchema,
  harnessSelectionNeedsModel,
  harnessSupportsTarget,
} from '@byok-sdk/wire/internal';

/** A request of a user for a device. */
export interface Work {
  readonly run: RunId;
  readonly installation: InstallationId;
  /** Every attempt of the run offers this. Its Agent is the one whose home the run uses. */
  readonly offer: HostOfferPlainPayload | HostOfferSealedPayload;
  /** For the consumer of the agent message that the offer asks for. The device never sees it. */
  readonly messageContext?: AgentMessageServerContext;
  /** The `homeAccess` of the offer follows from it. */
  readonly home: Home;
  /** For how long after the submission a device can claim an attempt of the run, in ms. It does not limit an attempt that is claimed. */
  readonly wait: bigint;
  readonly retry: Retry;
}

/** A new run, ready for the store. */
export interface ReadyWork {
  readonly submission: Submission;
  readonly request: string;
  /** What `request` says. */
  readonly offer: TaskOfferPayload;
}

/** The content of a run, as the store keeps it. */
export interface RunRequest {
  readonly offer: TaskOfferPayload;
  readonly messageContext?: AgentMessageServerContext;
}

/** Reads what `RunStore.loadRequest` gives: the offer of every attempt of the run. A follower can do so within its step. */
export function readRequest(request: string): RunRequest {
  const { offer, ...rest } = JSON.parse(request) as RunRequest;
  return { ...rest, offer: TaskOfferPayloadSchema.parse(offer) };
}

/** Whether the offer says that its terms depend on what the device advertises. */
export function hasConditionalTerms({ offer }: Work): boolean {
  return offer.agentMemoryCommit === 'on-success-if-advertised' || offer.nativeSessions?.ifAdvertised === true;
}

/** `advertises` answers for the conditional terms of the offer only. */
export function readyWork(work: Work, advertises: (capability: string) => boolean): ReadyWork {
  const { home } = work;
  if (work.offer.homeAccess === 'memory-reader' && home.access === 'writer') {
    throw new ByokCloudError('coordination_input_invalid', 'An offer with homeAccess memory-reader needs the home of a reader.');
  }
  const { target } = work.offer;
  // Asked before the schema, which has no name for this mistake. A caller without types can leave the target out.
  if (target?.lane === 'harness' && target.selection?.mode === 'byok-profile'
    && target.selection.modelId !== undefined && !isProviderProfileModelId(target.selection.modelId)) {
    throw new ByokCloudError('invalid_request', 'invalid provider profile model ID');
  }
  // Asked of the object of the caller, because a copy loses keys that are inherited or not enumerable,
  // and then text that has to be sealed would go out as it is.
  const given: { readonly sealing?: unknown; readonly sealed?: unknown } = work.offer;
  const isSealed = given.sealing !== undefined || given.sealed !== undefined;
  const { agentMemoryCommit, nativeSessions, ...rest } = isSealed
    ? HostOfferSealedPayloadSchema.parse(work.offer)
    : HostOfferPlainPayloadSchema.parse(work.offer);
  const commit = agentMemoryCommit === 'on-success-if-advertised'
    ? (advertises(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY) ? 'on-success' as const : undefined)
    : agentMemoryCommit;
  const range = nativeSessions?.ifAdvertised === true && !advertises(NATIVE_SESSIONS_CAPABILITY)
    ? undefined
    : nativeSessions;
  const offer = TaskOfferPayloadSchema.parse({
    ...rest,
    ...(home.access === 'reader' ? { homeAccess: 'memory-reader' as const } : {}),
    ...(commit === undefined ? {} : { agentMemoryCommit: commit }),
    ...(range === undefined ? {} : { nativeSessions: { fromMs: range.fromMs, toMs: range.toMs } }),
  });
  if (isSealedForOneAttempt(offer) && (work.retry.delays.length > 0 || work.retry.failures)) {
    throw new ByokCloudError(
      'coordination_input_invalid',
      'Sealed task input is bound to the first attempt of its run, so the run cannot have a retry. Submit a new run with newly sealed content.',
    );
  }
  const messageContext = messageContextOf(work, offer);
  const agent: AgentId = agentId(offer.agentRef.agentId);
  return {
    submission: { id: work.run, installation: work.installation, agent, home, wait: work.wait, retry: work.retry },
    request: JSON.stringify({ offer, ...(messageContext === undefined ? {} : { messageContext }) } satisfies RunRequest),
    offer,
  };
}

function messageContextOf({ messageContext }: Work, { messageEgress }: TaskOfferPayload): AgentMessageServerContext | undefined {
  if (messageEgress === undefined && messageContext === undefined) return undefined;
  const parsed = AgentMessageServerContextSchema.safeParse(messageContext);
  if (messageEgress === undefined || !parsed.success) {
    throw new ByokCloudError('coordination_input_invalid', 'An offer with messageEgress needs a valid messageContext, and no other offer takes one.');
  }
  return parsed.data;
}

/** Sealed input names its task and its device. A routine template names its routine instead, so any attempt can use it. */
function isSealedForOneAttempt(offer: TaskOfferPayload): boolean {
  return offer.sealing !== undefined && offer.sealed !== undefined && offer.routineRef === undefined;
}

/** Refuses what needs a capability that the row of the device does not have. */
export function assertCapable(
  installation: InstallationId,
  device: DeviceRecord | undefined,
  required: readonly string[],
): asserts device is DeviceRecord {
  if (device === undefined) throw new StoreNotRegisteredError(installation);
  const missing = required.filter((capability) => !device.capabilities?.includes(capability));
  if (missing.length > 0) {
    throw new ByokCloudError('agent_capability_missing', `Device ${installation} lacks durable Agent capabilities (${missing.join(', ')}).`);
  }
}

/** Refuses an offer that this device cannot take. The device row is the durable authority, never presence. */
export function assertDeviceTakes(installation: InstallationId, device: DeviceRecord | undefined, offer: TaskOfferPayload): void {
  assertCapable(installation, device, requiredReceiverCapabilities('task.offer', offer));
  const { target } = offer;
  if (target.lane !== 'harness') return;
  const harness = device.harnesses?.find(({ id }) => id === target.harnessId);
  if (harness !== undefined && harnessSelectionNeedsModel(target.selection, harness.capabilities.defaultModelModes)) {
    throw new ByokCloudError('invalid_request', 'the requested harness selection requires a model ID');
  }
  if (harness === undefined || !harnessSupportsTarget(harness, target)) {
    const options = target.serviceTier === undefined ? 'effort' : 'effort and service tier options';
    throw new ByokCloudError('agent_capability_missing', `the device does not advertise the requested harness, selection mode and ${options}`);
  }
}

/** The blob with the bytes of a sealed member that is too long to be in the message itself. */
export function sealedCiphertextRef(payload: object): BlobRef | undefined {
  return (payload as { readonly sealed?: { readonly ciphertextRef?: BlobRef } }).sealed?.ciphertextRef;
}

/** The blobs that the device reads for this offer. */
export function offerBlobs(offer: TaskOfferPayload): readonly BlobRef[] {
  const sealed = sealedCiphertextRef(offer);
  return [
    ...(sealed === undefined ? [] : [sealed]),
    ...(typeof offer.instruction === 'object' ? [offer.instruction.blobRef] : []),
    ...(offer.images ?? []).map(({ blob }) => blob),
  ];
}
