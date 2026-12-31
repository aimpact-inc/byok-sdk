/**
 * Renders a stored message from the state that it refers to. The same message has the same id and
 * bytes in every poll, so everything in it comes from the store.
 */
import { type AttemptId, type InstallationId, type TenantId } from '@byok-sdk/kernel';
import { outcome } from '@byok-sdk/kernel/attempt';
import type { Delivery } from '@byok-sdk/store';
import { type AgentRef, type Envelope, type MessageType, createEnvelope } from '@byok-sdk/wire';
import { hashedId } from '../message-id.js';
import { AGENT_MESSAGES, loadAgentMessageRecord } from '../runs/agent-messages.js';
import { APPROVALS, storedVerdict } from '../runs/approvals.js';
import { ACK, CONTENT_READS, type ContentRecord, EGRESS, type EgressRecord, ackOf, loadReport } from '../runs/egress.js';
import { HOMES, loadHome } from '../runs/homes.js';
import { KEY_PACKAGES, type KeyPackageNotice } from '../runs/key-packages.js';
import { PREPARATIONS, loadPreparation } from '../runs/preparations.js';
import type { PayloadOf } from '../runs/rows.js';
import type { Runs } from '../runs/runs.js';
import { STEERS, loadSteer } from '../runs/steers.js';
import type { Caller } from './admission.js';

/** The id of the offer of an attempt. An interrupted device names it in its report. */
export function offerId(tenant: TenantId, installation: InstallationId, attempt: AttemptId, agent: AgentRef): Promise<string> {
  return hashedId({ domain: 'byok:task-offer', tenant, taskId: attempt, deviceId: installation, agentRef: agent });
}

/** `null` when the message asks nothing of the device any more. */
export async function render(runs: Runs, { tenant, installation }: Caller, { seq, mail }: Delivery): Promise<Envelope | null> {
  if (mail.kind === 'row') return renderRow(runs, { tenant, installation }, seq, mail);
  const { message } = mail;
  const attempt = await runs.attempt(tenant, message.attempt);
  if (attempt?.run === undefined) throw new Error(`Message ${seq} has no attempt with a run`);
  const run = await runs.get(tenant, attempt.run);
  if (run === null) throw new Error(`Message ${seq} has no run`);
  const header = { taskId: message.attempt, seq, ts: new Date(Number(run.submitted)).toISOString() };
  if (message.type === 'cancel') {
    return createEnvelope('task.cancel', { reason: message.reason }, {
      ...header, id: await hashedId({ domain: 'byok:task-cancel', tenant, taskId: message.attempt, deviceId: installation }),
    });
  }
  // A device that was away does not start work that the Host gave up.
  if (outcome(attempt)?.status === 'cancelled') return null;
  const offer = await runs.offer(tenant, message.attempt);
  // The run was forgotten after this page was read.
  if (offer === null) return null;
  return createEnvelope('task.offer', offer, { ...header, id: await offerId(tenant, installation, message.attempt, offer.agentRef) });
}

type RowDelivery = Extract<Delivery['mail'], { kind: 'row' }>;

/** A message about a row counts only while the row still says what the message is about. */
async function renderRow(
  { store }: Runs,
  { tenant, installation }: Pick<Caller, 'tenant' | 'installation'>,
  seq: number,
  { area, key, version, attempt }: RowDelivery,
): Promise<Envelope | null> {
  const say = <T extends MessageType>(type: T, payload: PayloadOf<T>, id: string, ts: string): Envelope =>
    createEnvelope(type, payload as never, { id, ts, seq, ...(attempt === undefined ? {} : { taskId: attempt }) } as never) as Envelope;
  const missing = (): never => { throw new Error(`Message ${seq} has no row ${area}/${key}`); };
  const about = attempt ?? '' as AttemptId;
  switch (area) {
    case APPROVALS: {
      // The end of the work takes the decision back.
      const stored = await storedVerdict(store, tenant, about, version);
      if (stored === undefined) return null;
      const { verdict } = stored;
      const id = await hashedId({ domain: 'byok:approval-decision', tenant, taskId: about, deviceId: installation, approvalId: version });
      return verdict.decision === 'approve'
        ? say('task.approve', { approvalId: version }, id, stored.decidedAt)
        : say('task.reject', { approvalId: version, ...(verdict.reason === undefined ? {} : { reason: verdict.reason }) }, id, stored.decidedAt);
    }
    case STEERS: {
      const steer = await loadSteer(store, tenant, about, version) ?? missing();
      return steer.payload === undefined ? null : say('task.steer', steer.payload, version, steer.at);
    }
    case AGENT_MESSAGES: {
      const message = await loadAgentMessageRecord(store, tenant, about);
      return message?.disposition === undefined || message.decidedAt === undefined
        ? null
        : say('agent.message.disposition', message.disposition, version, message.decidedAt);
    }
    case HOMES: {
      const home = (await loadHome(store, tenant, key))?.value;
      // A newer text has a message of its own, and what has an answer asks nothing.
      if (home?.request.requestId !== version || home.completion !== undefined) return null;
      return say('agent.home.projection', home.request, await askId('byok:agent-home-projection', home.request), home.at);
    }
    case PREPARATIONS: {
      const preparation = (await loadPreparation(store, tenant, key))?.value;
      if (preparation === undefined || preparation.completion !== undefined) return null;
      return say('agent.input.preparation', preparation.request, await askId('byok:agent-input-preparation', preparation.request), preparation.at);
    }
    case CONTENT_READS: {
      const read = await loadReport<ContentRecord>(store, tenant, area, key) ?? missing();
      if (version === ACK) {
        const { receipt, receivedAt } = read;
        return receipt === undefined || receivedAt === undefined
          ? missing()
          : say('agent.egress.ack', ackOf(receipt, receipt.requestId), receipt.requestId, receivedAt);
      }
      return read.request === undefined ? null : say('agent.content.read', read.request, await askId('byok:agent-content-read', read.request), read.at);
    }
    case EGRESS: {
      const { payload, receiptId, recordedAt } = await loadReport<EgressRecord>(store, tenant, area, key) ?? missing();
      return say('agent.egress.ack', ackOf(payload, receiptId), receiptId, recordedAt);
    }
    case KEY_PACKAGES: {
      const { payload, at } = await loadReport<KeyPackageNotice>(store, tenant, area, key) ?? missing();
      const { scopeId, epoch } = payload;
      const id = await hashedId({ domain: 'byok:e2ee-key-package-notice', tenant, deviceId: installation, scopeId, epoch });
      return say('e2ee.key_package.available', payload, id, at);
    }
    default:
      throw new Error(`No device gets a row of ${area}`);
  }

  function askId(domain: string, request: { readonly agentRef: AgentRef; readonly requestId: string }): Promise<string> {
    return hashedId({ domain, tenant, deviceId: installation, agentRef: request.agentRef, logicalRequestId: request.requestId });
  }
}
