/**
 * Renders a stored message from the state that it refers to. The same message has the same id and
 * bytes in every poll, so everything in it comes from the store.
 */
import { type AttemptId, type InstallationId, type TenantId } from '@byok-sdk/kernel';
import { outcome } from '@byok-sdk/kernel/attempt';
import type { Delivery } from '@byok-sdk/store';
import { type AgentRef, type Envelope, createEnvelope } from '@byok-sdk/wire';
import { uuidFromSha256 } from '@byok-sdk/wire/internal';
import { hashOfferBytes, taskOfferMessageId } from '../offer-identity.js';
import type { Runs } from '../runs/runs.js';
import type { Caller } from './admission.js';

/** The id of the offer of an attempt. An interrupted device names it in its report. */
export function offerId(tenant: TenantId, installation: InstallationId, attempt: AttemptId, agent: AgentRef): Promise<string> {
  return taskOfferMessageId(tenant, attempt, installation, agent, hashOfferBytes);
}

async function cancelId(tenant: TenantId, installation: InstallationId, attempt: AttemptId): Promise<string> {
  const identity = JSON.stringify({ domain: 'byok:task-cancel', tenant, taskId: attempt, deviceId: installation });
  return uuidFromSha256(await hashOfferBytes(new TextEncoder().encode(identity)));
}

/** `null` when the message asks nothing of the device any more. */
export async function render(runs: Runs, { tenant, installation }: Caller, { seq, mail }: Delivery): Promise<Envelope | null> {
  if (mail.kind === 'row') throw new Error(`No device gets a row of ${mail.area}`);
  const { message } = mail;
  const attempt = await runs.attempt(tenant, message.attempt);
  if (attempt?.run === undefined) throw new Error(`Message ${seq} has no attempt with a run`);
  const run = await runs.get(tenant, attempt.run);
  if (run === null) throw new Error(`Message ${seq} has no run`);
  const header = { taskId: message.attempt, seq, ts: new Date(Number(run.submitted)).toISOString() };
  if (message.type === 'cancel') {
    return createEnvelope('task.cancel', { reason: message.reason }, { ...header, id: await cancelId(tenant, installation, message.attempt) });
  }
  // A device that was away does not start work that the Host gave up.
  if (outcome(attempt)?.status === 'cancelled') return null;
  const offer = await runs.offer(tenant, message.attempt);
  // The run was forgotten after this page was read.
  if (offer === null) return null;
  return createEnvelope('task.offer', offer, { ...header, id: await offerId(tenant, installation, message.attempt, offer.agentRef) });
}
