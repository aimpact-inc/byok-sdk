import type { Json } from '@byok-sdk/server/execution-core';
import { addBatchTurns, addTurn, json, type CollaborationState } from './model.js';
import * as rules from './rules/coalesce.js';
import { THREAD_QUEUE_LIMIT, threadQueueLoad } from './rules/turn.js';

// K8 adapter for the pure coalescing rules in `rules/coalesce.ts`, and the input batch projection.
export { COALESCE_DEFAULTS, batchRequest, coalescePolicy, type CoalescePolicy, type InputFields } from './rules/coalesce.js';

/** Per-(Bot, thread) coalescing facts from the team and Turns (ADR-057 D3, D7). `main`'s busy looks only at `main`. */
function threadCoalesceFacts(state: CollaborationState, botId: string, threadId: string): rules.BotFacts | undefined {
  const bot = state.team.bots[botId];
  return bot && {
    busy: Object.values(state.turns).some(turn => turn.botId === botId && turn.threadId === threadId && !turn.conclusion && turn.status !== 'blocked'),
    configKey: [bot.revision, bot.model],
    archived: bot.archived,
    ...(bot.stoppedAt === undefined ? {} : { stoppedAt: bot.stoppedAt }),
    ...(bot.stopEpoch === undefined ? {} : { stopEpoch: bot.stopEpoch }),
  };
}
/** Runs first in each Host sync. The window counts from the first input; later inputs never extend it. */
export function sealDueBatches(state: CollaborationState, policy: rules.CoalescePolicy | undefined, now: number): void {
  addBatchTurns(state, rules.sealDueBatches(state, (botId, threadId) => threadCoalesceFacts(state, botId, threadId), policy, now));
}

/**
 * Runs last in each Host sync, so it sees every seal of that pass and of earlier transactions.
 * Revision 1 shows the batch at its first projection while open. A batch that seals before then projects only revision 2.
 */
export function projectInputBatches(state: CollaborationState, emit: (key: string, value: Json) => void): void {
  for (const batch of Object.values(state.inputBatches ?? {})) {
    const revision = batch.state === 'open' ? 1 : 2;
    if ((batch.revision ?? 0) >= revision) continue;
    batch.revision = revision;
    emit(`input-batch:${batch.id}:${revision}`, json({ owner: batch.botId, threadId: batch.threadId, id: batch.id, revision, state: batch.state, sealReason: batch.sealReason,
      inputIds: batch.inputIds, openedAt: batch.openedAt, sealAt: batch.sealAt }));
  }
}

/**
 * Admit one user input before K4 enqueue. Returns the id of the Turn that answers it: the batch id.
 * Without a policy, each input keeps its own Turn, as before coalescing.
 */
export function admitUserInput(state: CollaborationState, input: rules.InputFields, policy: rules.CoalescePolicy | undefined, now: number,
  options?: { readonly coalesce?: false }): string {
  const fields = rules.validateInputImages(input);
  const queueSlots = { used: threadQueueLoad(state, fields.threadId).total, limit: THREAD_QUEUE_LIMIT };
  const admission = rules.admitUserInput(
    state,
    fields,
    { bot: threadCoalesceFacts(state, fields.botId, fields.threadId), turn: state.turns[fields.id], queueSlots },
    policy,
    now,
    options,
  );
  addBatchTurns(state, admission.sealed);
  if (admission.turn) {
    const { id, request, botId, threadId, authority, images } = fields;
    addTurn(state, { id, root: id, source: 'user', request, botId, threadId, authority, ...(images === undefined ? {} : { images }) });
  }
  return admission.id;
}
/** `cancelTurn` accepts a batch id or a member input id. An open batch seals first, so the whole batch cancels. */
export function sealBatchForCancel(state: CollaborationState, id: string): string {
  const { id: target, sealed } = rules.sealBatchForCancel(state, id);
  if (sealed) addBatchTurns(state, [sealed]);
  return target;
}
