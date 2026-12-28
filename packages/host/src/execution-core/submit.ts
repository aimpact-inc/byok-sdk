import type { AgentExecutionInput } from '../agent-execution.js';
import type { EnqueuedOffer, TaskOfferReadback } from '../cloud.js';
import { isInputImageRefError } from '../input-image-ref-error.js';
import { canonical, isSealed, type FrozenExecutionInput, type SealedAgentExecutionInput } from './model.js';

/**
 * The SDK calls that one frozen submit uses. L binds them to its `ByokServer`; H binds them to its cloud tenant.
 * `submitSealed` is the cloud's `submitSealedAgentExecution`. A port without it cannot dispatch a sealed input.
 */
export interface FrozenSubmitPort {
  submit: (input: AgentExecutionInput) => Promise<EnqueuedOffer>;
  submitSealed?: (input: SealedAgentExecutionInput) => Promise<EnqueuedOffer>;
  offer: (taskId: string) => Promise<TaskOfferReadback | undefined>;
}
/** A plain frozen input. The frozen-submit functions also take a sealed one (`FrozenExecutionInput`). */
export type FrozenInput = AgentExecutionInput;
export type FrozenOffer = NonNullable<Awaited<ReturnType<FrozenSubmitPort['offer']>>>;

/**
 * The recorded offer is the frozen input: the same task, device, offer type and canonical payload. The plain and the
 * sealed lane share the `task.offer` type. A plain offer never
 * matches a sealed input, nor the reverse: the sealed payload carries `sealing`, the plain one does not. The Host resubmits its frozen bytes, so a sealed payload compares exactly.
 */
export function sameFrozenOffer(offer: FrozenOffer, input: FrozenExecutionInput): boolean {
  // Conditional policy accepts the recorded resolution, never today's device declaration.
  let payload = input.payload.agentMemoryCommit === 'on-success-if-advertised'
    ? { ...input.payload, agentMemoryCommit: offer.payload.agentMemoryCommit } : input.payload;
  if (payload.nativeSessions?.ifAdvertised === true) {
    const { nativeSessions, ...rest } = payload;
    payload = offer.payload.nativeSessions === undefined ? rest
      : { ...rest, nativeSessions: { fromMs: nativeSessions.fromMs, toMs: nativeSessions.toMs } };
  }
  return offer.taskId === input.taskId && offer.deviceId === input.deviceId && offer.type === 'task.offer'
    && canonical(offer.payload) === canonical(payload);
}

/** The recorded offer of the task is not the frozen input. The submit must stop, and an operator must look at it. */
export class FrozenOfferMismatchError extends Error {
  readonly code = 'frozen_offer_mismatch';
  constructor() { super('Offer differs from the frozen input'); this.name = 'FrozenOfferMismatchError'; }
}

/** The input is sealed and the port has no sealed lane (`submitSealed`). Nothing was submitted. */
export class SealedDispatchUnavailableError extends Error {
  readonly code = 'sealed_dispatch_unavailable';
  constructor() { super('This Host has no sealed dispatch'); this.name = 'SealedDispatchUnavailableError'; }
}

/** Reads the offer of the frozen task back. A different recorded offer throws `FrozenOfferMismatchError`; `delivered: false` is not a proof of no append. */
export async function frozenDelivered(port: Pick<FrozenSubmitPort, 'offer'>, input: FrozenExecutionInput): Promise<boolean> {
  const offer = await port.offer(input.taskId);
  if (!offer) return false;
  if (!sameFrozenOffer(offer, input)) throw new FrozenOfferMismatchError();
  return offer.delivered;
}

/**
 * Submits one frozen input under its own task id. It reads back first. `beforeSubmit` runs only when the readback
 * is not delivered, and returns false to stop with no submit (for example at `waitUntil`). A definitive image refusal
 * propagates directly. After other submit errors, a delivered readback resolves the uncertainty; otherwise the error
 * propagates. A sealed input on a port without `submitSealed` throws `SealedDispatchUnavailableError` before readback.
 */
export async function submitFrozen(port: FrozenSubmitPort, input: FrozenExecutionInput, beforeSubmit: () => boolean | Promise<boolean>): Promise<'delivered' | 'stopped'> {
  const send = dispatcher(port, input);
  if (await frozenDelivered(port, input)) return 'delivered';
  if (!await beforeSubmit()) return 'stopped';
  try { await send(); }
  catch (error) { if (isInputImageRefError(error) || !await frozenDelivered(port, input)) throw error; }
  return 'delivered';
}
function dispatcher(port: FrozenSubmitPort, input: FrozenExecutionInput): () => Promise<unknown> {
  if (!isSealed(input)) return () => port.submit(input);
  if (!port.submitSealed) throw new SealedDispatchUnavailableError();
  return () => port.submitSealed!(input);
}
