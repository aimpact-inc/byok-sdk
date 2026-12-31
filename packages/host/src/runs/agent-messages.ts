/**
 * The one message that the agent of an attempt sends to the product.
 *
 * Its row pins the exact payload before the product sees it. The decision and the message that tells
 * the device about it are one commit.
 */
import type { AttemptId, InstallationId, RunId, TenantId } from '@byok-sdk/kernel';
import { type Attempt, admits_calls } from '@byok-sdk/kernel/attempt';
import { type Applied, type BlobHold, type RunStore, StoreConflictError, tellExtensionRow } from '@byok-sdk/store';
import {
  type AgentMessageDispositionPayload,
  AgentMessageDispositionPayloadSchema,
  type AgentMessagePublishPayload,
  type AgentMessagePublishPlainPayload,
  type AgentMessagePublishSealedPayload,
  type TaskOfferPayload,
  sealedAgentMessageMaxContentLength,
} from '@byok-sdk/wire';
import { sealedPayloadPaddedLength } from '@byok-sdk/wire/internal';
import type { InboundRefusalReason } from '../refusals.js';
import { changedFacts, loadFacts } from './facts.js';
import { loadAttempt, readRow, sameAgentRef, untilWritten } from './rows.js';

export const AGENT_MESSAGES = 'agent-messages';

/** What the product decided about a message. */
export interface AgentMessageDecision {
  readonly outcome: 'accepted' | 'held' | 'refused';
  /** 1 to 160 characters: ASCII letters, digits and `._:-`, with a letter or a digit first. */
  readonly reasonCode?: string;
}

/** Authenticated binding plus untrusted device content. Only the run, never the sender's body, identifies the destination. */
export interface AgentMessageInput<Payload> {
  readonly tenant: TenantId;
  readonly installation: InstallationId;
  readonly run: RunId;
  readonly attempt: AttemptId;
  readonly payload: Payload;
}

/** Who takes the messages of agents. Only a member can open a sealed one, so it goes to `consumeSealed` alone. */
export interface AgentMessageConsumers {
  consume?(input: AgentMessageInput<AgentMessagePublishPlainPayload>): Promise<AgentMessageDecision>;
  consumeSealed?(input: AgentMessageInput<AgentMessagePublishSealedPayload>): Promise<AgentMessageDecision>;
}

export interface AgentMessage {
  /** What the device sent. Nothing in it says for whom it is: only the run does. */
  readonly payload: AgentMessagePublishPayload;
  /** Absent until the product decided. */
  readonly disposition?: AgentMessageDispositionPayload;
}

export class AgentMessageRefusedError extends Error {
  constructor(readonly reason: InboundRefusalReason) {
    super(`The agent message was refused: ${reason}`);
    this.name = 'AgentMessageRefusedError';
  }
}

export interface PublishedMessage {
  readonly attempt: Attempt;
  readonly offer: TaskOfferPayload;
  readonly payload: AgentMessagePublishPayload;
  readonly holds: readonly BlobHold[];
  readonly at: string;
}

interface StoredAgentMessage extends AgentMessage {
  readonly decidedAt?: string;
}

export async function loadAgentMessageRecord(store: RunStore, tenant: TenantId, attempt: Attempt['id']): Promise<StoredAgentMessage | null> {
  const row = await readRow<StoredAgentMessage>(store, tenant, AGENT_MESSAGES, attempt);
  return row === null || row.value === 'forgotten' ? null : row.value;
}

export async function loadAgentMessage(store: RunStore, tenant: TenantId, attempt: Attempt['id']): Promise<AgentMessage | null> {
  const stored = await loadAgentMessageRecord(store, tenant, attempt);
  if (stored === null) return null;
  return { payload: stored.payload, ...(stored.disposition === undefined ? {} : { disposition: stored.disposition }) };
}

/** The offer froze which message the attempt may send. */
function assertOffered({ offer, payload }: PublishedMessage): void {
  const refuse = (reason: InboundRefusalReason): never => { throw new AgentMessageRefusedError(reason); };
  const requirement = offer.messageEgress;
  const isSealed = offer.sealing?.categories.includes('agent-message') === true;
  if (payload.sealed !== undefined && !isSealed) refuse('sealed_payload_unsupported');
  if (requirement === undefined) return refuse('agent_message_offer_binding_missing');
  if (!sameAgentRef(offer.agentRef, payload.agentRef)) refuse('agent_message_attempt_mismatch');
  if (requirement.contract !== payload.contract || requirement.contentType !== payload.contentType
    || (offer.session.mode === 'resume' && offer.session.sessionRef !== payload.sessionRef)) {
    refuse('agent_message_binding_mismatch');
  }
  if (payload.sealed === undefined && isSealed) refuse('sealed_output_required');
  if (!isWithin(requirement.maxBytes, payload)) refuse('agent_message_too_large');
}

/** Padding hides the length of a sealed text, so it counts as the longest one that it can hide. */
function isWithin(maxBytes: number, payload: AgentMessagePublishPayload): boolean {
  return payload.sealed === undefined
    ? payload.byteCount <= maxBytes
    : payload.sealed.paddedLength <= sealedPayloadPaddedLength(4 + sealedAgentMessageMaxContentLength(maxBytes));
}

/**
 * Gives the message to the product, and stores what the product decided. The product can see the same
 * message again after a failure, so it recognizes it by tenant, attempt and message id. When it throws
 * or its decision is not valid, the message stays without a decision, and the device sends it again.
 */
export async function publishAgentMessage(
  store: RunStore,
  consumers: AgentMessageConsumers | undefined,
  tenant: TenantId,
  message: PublishedMessage,
): Promise<{ readonly applied: Applied; readonly outcome: AgentMessageDispositionPayload['outcome'] }> {
  assertOffered(message);
  const { attempt, payload } = message;
  const isTaken = (payload.sealed === undefined ? consumers?.consume : consumers?.consumeSealed) !== undefined;
  const { applied, revision, stored } = await reserve(store, tenant, message, isTaken);
  if (stored.disposition !== undefined) return { applied, outcome: stored.disposition.outcome };
  const consume = consumer(consumers, tenant, message);
  // An earlier consumer can have taken it.
  if (consume === undefined) throw new Error('An agent message waits for a decision, and there is no consumer for it.');
  const decided = decide(message, await consume());
  try {
    await tellExtensionRow(
      store,
      tenant,
      attempt.installation,
      { area: AGENT_MESSAGES, key: attempt.id, expected: revision, body: JSON.stringify(decided) },
      { version: decided.disposition.receiptId, attempt: attempt.id },
    );
    return { applied: 'committed', outcome: decided.disposition.outcome };
  } catch (error) {
    // Another request decided about the same message, or `clean` removed it.
    const winner = error instanceof StoreConflictError ? await loadAgentMessage(store, tenant, attempt.id) : null;
    if (winner?.disposition === undefined) throw error;
    return { applied: 'replayed', outcome: winner.disposition.outcome };
  }
}

/** Refuses a decision that the device could not read, because its message would hold up every later one. */
function decide({ payload, at }: PublishedMessage, decision: AgentMessageDecision | undefined): Required<StoredAgentMessage> {
  const isPlain = payload.sealed === undefined;
  const checked = AgentMessageDispositionPayloadSchema.options[isPlain ? 0 : 1].safeParse({
    agentRef: payload.agentRef,
    sessionRef: payload.sessionRef,
    contract: payload.contract,
    messageId: payload.messageId,
    cursor: payload.cursor,
    ...(isPlain ? { contentHash: payload.contentHash } : { contentMac: payload.sealed.contentMac }),
    outcome: decision?.outcome,
    receiptId: crypto.randomUUID(),
    ...(decision?.reasonCode === undefined ? {} : { reasonCode: decision.reasonCode }),
  });
  if (!checked.success) {
    const wrong = checked.error.issues.map(({ path, message: text }) => [...path, text].join(': ')).join('; ');
    throw new Error(`agentMessage.${isPlain ? 'consume' : 'consumeSealed'} returned an invalid decision. ${wrong}`);
  }
  return { payload, disposition: checked.data, decidedAt: at };
}

/**
 * The first message of an attempt wins. An exact repetition gets the row of the first, whatever became of the attempt.
 * A message that nobody takes is decided in the same commit, because a later request cannot know whether a consumer had it.
 */
async function reserve(
  store: RunStore,
  tenant: TenantId,
  message: PublishedMessage,
  isTaken: boolean,
): Promise<{ readonly applied: Applied; readonly revision: number; readonly stored: AgentMessage }> {
  const { attempt: { id, installation }, payload, holds, at } = message;
  const refused = new AgentMessageRefusedError('agent_message_reservation_conflict');
  const pinned = JSON.stringify(payload);
  return untilWritten(async () => {
    const row = await readRow<AgentMessage>(store, tenant, AGENT_MESSAGES, id);
    if (row !== null) {
      if (row.value === 'forgotten' || JSON.stringify(row.value.payload) !== pinned) throw refused;
      return { revision: row.revision, stored: row.value, applied: 'replayed' };
    }
    const { attempt, unchanged } = await loadAttempt(store, tenant, id);
    if (!admits_calls(attempt, installation).admitted) throw refused;
    const facts = await loadFacts(store, tenant, id);
    const stored: AgentMessage = isTaken ? { payload } : decide(message, { outcome: 'held', reasonCode: 'consumer_unavailable' });
    await store.commit(tenant, {
      runs: [],
      checks: [unchanged],
      rows: [
        { area: AGENT_MESSAGES, key: id, expected: null, body: JSON.stringify(stored) },
        ...(facts.value.firstOutputAt === undefined ? [changedFacts(id, facts, { firstOutputAt: at })] : []),
      ],
      holds,
      ...(stored.disposition === undefined
        ? {}
        : { mail: { installation, mail: { area: AGENT_MESSAGES, key: id, version: stored.disposition.receiptId, attempt: id } } }),
    });
    return { revision: 1, stored, applied: 'committed' };
  });
}

/** The consumer gets a copy, because the decision and the row are made from the payload after it. */
function consumer(
  consumers: AgentMessageConsumers | undefined,
  tenant: TenantId,
  { attempt, payload }: PublishedMessage,
): (() => Promise<AgentMessageDecision>) | undefined {
  if (attempt.run === undefined) throw new Error(`Attempt ${attempt.id} has no run`);
  const input = { tenant, installation: attempt.installation, run: attempt.run, attempt: attempt.id };
  if (payload.sealed === undefined) {
    const consume = consumers?.consume;
    return consume === undefined ? undefined : () => consume({ ...input, payload: structuredClone(payload) });
  }
  const consumeSealed = consumers?.consumeSealed;
  return consumeSealed === undefined ? undefined : () => consumeSealed({ ...input, payload: structuredClone(payload) });
}
