import type { PoolClient } from 'pg';
import type { AgentMessageConsumers } from '@byok-sdk/host';
import type { TenantId } from '@byok-sdk/kernel';
import { canonical } from '@byok-sdk/kernel';
import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import {
  CommitConflict,
  type CommitResult,
  type MessageDisposition,
  revisionOf,
  turnForIntent,
  turnIntentKey,
} from '@byok-sdk/bot-collaboration/host-kit';
import { hostMessageDisposition } from '@byok-sdk/bot-collaboration/rules';
import { earlierIntent, frozenIntent } from './intents';
import { storedKey } from './layout';
import { acceptedReply, commitStored } from './retention';
import type { Decision, HostedCollaborationStore, Publish, StorePorts } from './store';

/** The SDK admission hook that H installs (#793 D2c). */
/** This Host dispatches no sealed task, so it consumes plaintext messages only. */
export type AgentMessageConsumer = Required<Pick<AgentMessageConsumers, 'consume'>>;
export type AgentMessageInput = Parameters<AgentMessageConsumer['consume']>[0];
/** H never holds a message: each decision is final. */
export type MessageDecision = { outcome: 'accepted' } | { outcome: 'refused'; reasonCode: string };

/** The consume transaction of a Host intent message (#1362), as `HostedIntentTransaction` with no terminal. */
export interface HostedIntentMessageTransaction {
  readonly intent: { readonly key: string; readonly taskId: string };
  publish: Publish;
}
/**
 * Decides an Agent message of a Host intent (#1362). Synchronous: a throw, a thenable or
 * another result than a disposition throws, and the consume transaction writes nothing.
 */
export type HostedIntentMessageHandler = (input: AgentMessageInput, transaction: HostedIntentMessageTransaction) => MessageDisposition;

/** The command id of an Agent message, as L keys it. */
export const messageCommandId = (input: AgentMessageInput): string => `${input.taskId}:${input.payload.messageId}`;

/**
 * Decides one Agent message in the consume transaction, in the order of K4 `consumeMessage`. The checks before the commit
 * write nothing. They stay stable for a replay, because the frozen input never changes and an accepted reply stays.
 */
export async function decideMessage(client: PoolClient, scope: string, state: CollaborationState, input: AgentMessageInput,
  ports: StorePorts, channel: boolean, messageHandlers: ReadonlyMap<string, HostedIntentMessageHandler>): Promise<Decision<MessageDecision>> {
  const refuse = (reasonCode: string): Decision<MessageDecision> => ({ value: { outcome: 'refused', reasonCode }, outbox: [] });
  const frozen = await frozenIntent(client, scope, input.taskId);
  if (!frozen) return decideEarlier(client, scope, state, input);
  if (input.deviceId !== frozen.input.deviceId || canonical(input.payload.agentRef) !== canonical(frozen.input.payload.agentRef)
    || canonical(input.context) !== canonical(frozen.input.agentMessageContext)) return refuse('binding_mismatch');
  // One accepted message per task, as the K4 receipt. The command record keys one message, so it cannot see another one.
  // Retention moves the reply with its Turn and keeps it, so an exact replay is accepted after its record expires (#651).
  const reply = await acceptedReply(client, storedKey(scope), state, input.taskId);
  if (reply && (reply.messageId !== input.payload.messageId || reply.contentHash !== input.payload.contentHash)) return refuse('message_conflict');
  if (reply) return { value: { outcome: 'accepted' }, outbox: [] };
  const turn = turnForIntent(state.turns, frozen.turnId);
  if (frozen.handler === null && turn && turnIntentKey(turn) !== frozen.turnId) return refuse('stale_generation');
  const head = revisionOf(state), { manage: _manage, resolveProvider: _resolveProvider, rootBudget: _rootBudget, ...base } = ports;
  // A Host intent's message goes to the Host's message handler of the same name (#1362). Without one, K8 refuses it with
  // `binding_mismatch`, unless its execution has message egress: L refuses to open with such an open intent, and H has no
  // startup check over every scope, so the consume fails closed here and writes nothing.
  const handler = frozen.handler === null ? undefined : messageHandlers.get(frozen.handler);
  if (frozen.handler !== null && !handler && frozen.input.payload.messageEgress) {
    throw new Error(`An open Host intent needs the message handler ${frozen.handler}`);
  }
  const transaction: HostedIntentMessageTransaction = { intent: { key: frozen.turnId, taskId: input.taskId }, publish: base.publish };
  let result: CommitResult;
  try {
    result = await commitStored(client, scope, state, { scope, commandId: messageCommandId(input),
      command: { kind: 'message', turnId: frozen.handler === null ? turn?.id ?? frozen.turnId : frozen.turnId, message: { taskId: input.taskId, payload: input.payload } } },
    { ...base, ...(handler ? { hostMessage: () => hostMessageDisposition(handler(input, transaction)) } : {}) }, channel);
  } catch (cause) {
    // Other content for the id of a refused message: the refusal that K4 gives for an accepted one.
    if (cause instanceof CommitConflict && cause.code === 'identity_conflict') return refuse('message_conflict');
    throw cause;
  }
  const value: MessageDecision = result.disposition.outcome === 'accepted' ? { outcome: 'accepted' }
    : { outcome: 'refused', reasonCode: result.disposition.reasonCode };
  return { value, outbox: result.revision === head + 1 ? result.outbox : [], now: base.now() };
}

/**
 * A message for the task of an earlier generation of an imported intent (#975 D1), answered from
 * that generation's execution: the binding check, then its receipt (the K8 accepted reply of the task), else
 * `stale_generation`. A task that no generation has is `unknown_task`. It writes nothing.
 */
async function decideEarlier(client: PoolClient, scope: string, state: CollaborationState, input: AgentMessageInput): Promise<Decision<MessageDecision>> {
  const refuse = (reasonCode: string): Decision<MessageDecision> => ({ value: { outcome: 'refused', reasonCode }, outbox: [] });
  const earlier = await earlierIntent(client, scope, input.taskId);
  if (!earlier) return refuse('unknown_task');
  if (input.deviceId !== earlier.input.deviceId || canonical(input.payload.agentRef) !== canonical(earlier.input.payload.agentRef)
    || canonical(input.context) !== canonical(earlier.input.agentMessageContext)) return refuse('binding_mismatch');
  const reply = await acceptedReply(client, storedKey(scope), state, input.taskId);
  if (!reply) return refuse('stale_generation');
  return reply.messageId === input.payload.messageId && reply.contentHash === input.payload.contentHash
    ? { value: { outcome: 'accepted' }, outbox: [] } : refuse('message_conflict');
}

export interface MessageConsumerOptions {
  /**
   * The H scope of an SDK tenant. It must map each tenant to its own scope, and it must be the inverse of the submitter's
   * `port(scope)`, which submits the tasks of a scope as one tenant. The frozen input has no tenant field, so H cannot
   * repeat K4's tenant check: this mapping is the tenant check.
   */
  scopeOf(tenant: TenantId): string;
  /** The Host clock of the consume transaction. Default `Date.now`. The store builds the command ports. */
  now?: () => number;
}
/** The `agentMessage` option of `createByokCloud` for an H store. */
export function hostedMessageConsumer(store: HostedCollaborationStore, options: MessageConsumerOptions): AgentMessageConsumer {
  const now = options.now ?? Date.now;
  return { consume: input => store.consume(options.scopeOf(input.tenant), input, now) };
}
