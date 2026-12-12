import { BOT_TURN_OUTCOME_CONTRACT, validateResultOutcome, type AskUserAction, type BotTurnOutcome, type ResultSchema } from '@byok-sdk/protocol';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { json, type Card, type Json, type Question, type Turn } from './turn.js';
import { applyDelegate, arbitrateCancel, endChain, observeStart, type DelegationBot, type DelegationState, type IntentFacts, type Publish, type RootBudgetPolicy } from './delegation.js';
import { inactive, requireMain } from './team.js';
import { autonomyGate, observes, type Autonomy, type AutonomyState } from './autonomy.js';
import { isMainThread, ThreadError, type ThreadRuntimeFacts, type ThreadsState } from './threads.js';
import { addRoutineThread, applyBotForward, applyBotReact, applyMessageThread, applyOpenThread, applyResolveThread, applyRetargetThread,
  applyRetitleThread, refuseClosedThread, type ProviderAvailable } from './thread-actions.js';
import { isWatchAction, proposeWatch, WatchError, type WatchContext, type WatchesState } from './watches.js';
import { applyStandingRule, PROPOSE_RULE_ACTION, type MatchStandingRule } from './standing-rules.js';

/**
 * The outcome of one Bot Turn as pure rules (#739 D1): the frozen-schema check, the audit-only cases,
 * the management gate and the order of the actions. The Host gives the ports for its own stores:
 * team management, K4 routines and the channel outbox. Each port throws to refuse its action.
 */
export type Accept = (action: string, work: () => void) => void;
type Action<K extends 'create_routine' | 'update_routine' | 'cancel_routine'> = NonNullable<BotTurnOutcome[K]>[number];
export interface OutcomeState extends DelegationState, AutonomyState, ThreadsState {
  team: { bots: Readonly<Record<string, DelegationBot & { readonly mainBot: boolean; readonly autonomy?: Autonomy }>> };
  schemas: Record<string, ResultSchema>; cards: Record<string, Card>; questions: Record<string, Question>; sequence: number;
  watches?: WatchesState;
}
export interface OutcomePorts {
  /** The Host clock. Each action reads it when it runs. */
  now(): number;
  publish: Publish;
  /** The committed K4 intents, for a Main Bot cancel. */
  committed: Pick<IntentFacts, 'intent'>;
  /** Team management actions. Run each one through `managed`. */
  manage(turn: Turn, outcome: BotTurnOutcome, managed: Accept): void;
  /** Returns the new routine's id: the rules open its `routine` thread (ADR-057 D8). */
  createRoutine(turn: Turn, action: Action<'create_routine'>, index: number): string;
  updateRoutine(turn: Turn, action: Action<'update_routine'>): void;
  cancelRoutine(turn: Turn, action: Action<'cancel_routine'>): void;
  /** Capability: queue one channel message. Absent: skipped, the Host has no channel. */
  deliver?(turn: Turn, key: string, text: string): void;
  /** Return a Bot-facing refusal for a schema-checked Host card draft before it is staged. No I/O. */
  validateDraft?(action: string, draft: Json): string | undefined;
  /**
   * Capability: the Host's watch context (ADR-059 D9). A `watch_*` item passes its checks here and waits for its dry run, or
   * becomes a card. Absent: refused, the Host has no watches.
   */
  watch?: WatchContext;
  /**
   * ADR-057 D5 / ADR-064 D4: rechecks whether `providerKey` is currently available for `botId`. Absent or false refuses
   * `open_thread` and `retarget_thread` with `provider_unavailable` (never substitutes another provider).
   */
  providerAvailable?: ProviderAvailable;
  threadRuntime?(threadId: string): ThreadRuntimeFacts | undefined;
  /** User-adjustable per-root duration/cost budget policy (ADR-041 §6.2). Absent uses `DEFAULT_ROOT_BUDGET`. */
  rootBudget?: RootBudgetPolicy;
  /**
   * Synchronous standing-rule lookup (ADR-0084). When it returns a rule id for `(botId, action)`, the newly staged
   * `confirmable_action` card is confirmed immediately with `confirmedBy: 'rule'` and `confirmedRuleId`.
   * Never invoked for `propose_rule` cards.
   */
  matchStandingRule?: MatchStandingRule;
}
/** Formats an `ask_user` prompt for delivery, preserving `recommended`, `consequence`, `undoable` and `expires` on `single_choice` (ADR-057 D5/D10, ADR-0082). */
function formatAskUser(question: AskUserAction): string {
  if (question.answerKind !== 'single_choice') return question.question;
  const lines = question.options.map(option => {
    const rec = option.id === question.recommended ? ' (recommended)' : '';
    const consequence = option.consequence ? ` — ${option.consequence}` : '';
    return `- ${option.label}${rec}${consequence}`;
  });
  const notes: string[] = [];
  if (!question.undoable) notes.push('Note: this choice cannot be undone.');
  if (question.expires !== undefined) {
    const label = question.options.find(option => option.id === question.expires!.default)?.label ?? question.expires.default;
    notes.push(`Defaults to "${label}" after ${question.expires.minutes} min if unanswered.`);
  }
  return [question.question, ...lines, ...notes].join('\n');
}
export function recordAskUser(
  state: Pick<OutcomeState, 'questions'>, turn: Turn, id: string, question: AskUserAction,
  ports: Pick<OutcomePorts, 'now' | 'publish' | 'deliver'>,
): void {
  const expiresAt = question.answerKind === 'single_choice' && question.expires !== undefined
    ? ports.now() + question.expires.minutes * 60_000
    : undefined;
  state.questions[id] = {
    id,
    turnId: turn.id,
    value: question,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
  ports.publish(`question:${id}`, json(state.questions[id]));
  ports.deliver?.(turn, `question:${id}`, formatAskUser(question));
}

/** `turnId` is the Turn of the K4 intent key; `taskId` is the task of the terminal. A refused action goes to `rejected`. */
export function applyTurnOutcome(state: OutcomeState, turnId: string, taskId: string, document: unknown, ports: OutcomePorts): void {
  const turn = state.turns[turnId];
  if (!turn) throw new Error('Missing Bot turn');
  const schema = state.schemas[turn.id];
  if (!schema || !validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, document).ok) throw new Error('Outcome differs from the frozen schema');
  const delegation = turn.delegationId ? state.delegations[turn.delegationId] : undefined;
  // A cancelled or resolved chain never applies B's staged outcome (§8.3, §8.8).
  if (delegation && (delegation.verdict || delegation.cancel)) { state.audit.push(`Outcome audit only: ${taskId}`); return; }
  const outcome = document as BotTurnOutcome;
  turn.outcome = json(document);
  // A refused action is visible to the next Turn of the same thread only (ADR-057 D4). A thread refusal records its code.
  const reject = (action: string, reason: string) => {
    state.rejected.push({ botId: turn.botId, threadId: turn.threadId, taskId, action, reason });
  };
  const accept: Accept = (action, work) => {
    try { work(); } catch (error) {
      reject(action, error instanceof ThreadError ? error.code : error instanceof WatchError ? error.reason : String(error instanceof Error ? error.message : error));
    }
  };
  const bot = state.team.bots[turn.botId];
  if (inactive(bot)) {
    state.audit.push(`Outcome audit only: ${taskId}`); return;
  }
  // #1229: the rules build the gate from the state, so no Host adapter can leave it out. `ports.publish` is the
  // command layer's publish, so each would-do projection is also an outbox intent.
  const gate = autonomyGate(state, turn.id, taskId, ports.now, ports.publish);
  const main = isMainThread(state, turn.botId, turn.threadId);
  const managed: Accept = (kind, work) => accept(kind, () => {
    // Another Bot's request never drives management, at any depth (§6.1).
    if (turn.authority !== 'owner') throw new Error('Management needs owner authority');
    if (!main) throw new Error('Management requires the main thread');
    work();
  });
  ports.manage(turn, outcome, managed);
  // Delegator or Main Bot cancel (ADR-041 §8.8, ADR-057 D10): after management, before routines, in the same arbitration as cancelDelegation.
  outcome.cancel_delegation?.forEach(action => accept('cancel_delegation', () => {
    if (turn.source === 'watch') throw new Error('Watch hit Turns cannot cancel delegations');
    const d = state.delegations[action.delegationId];
    if (!d) throw new Error('Delegation not found');
    if (d.fromBotId === turn.botId) {
      if (!Object.hasOwn(state.turns, d.fromTurnId) || state.turns[d.fromTurnId]!.threadId !== turn.threadId) {
        throw new Error('Delegation belongs to another thread');
      }
      if (d.verdict) throw new Error('already_resolved');
      arbitrateCancel(state, ports.committed, d, ports.now(), ports.publish, 'initiator_cancelled', ports.rootBudget);
    } else {
      if (turn.authority !== 'owner') throw new Error('Management needs owner authority');
      if (!main) throw new Error('Main Bot team cancel requires the main thread');
      requireMain(state.team, turn.botId);
      if (d.verdict) throw new Error('already_resolved');
      arbitrateCancel(state, ports.committed, d, ports.now(), ports.publish, 'main_bot_cancelled', ports.rootBudget);
    }
  }));
  // K4 routine commands refuse before any write, so a rejected action changes no routine. Coordinator (`main`) only (ADR-057 D2).
  // #1229: an observing Bot records the routine it would have created. No routine row, wake or occurrence is written.
  outcome.create_routine?.forEach((action, index) => {
    if (!main || turn.source === 'watch') {
      accept('create_routine', () => { throw new ThreadError('not_main_thread', 'Only the main thread can manage routines'); });
      return;
    }
    if (observes(gate)) { gate.record('create_routine', index, json(action)); return; }
    accept('create_routine', () => addRoutineThread(state, turn.botId, ports.createRoutine(turn, action, index), action.prompt, ports.now()));
  });
  outcome.update_routine?.forEach(action => accept('update_routine', () => {
    if (!main || turn.source === 'watch') throw new ThreadError('not_main_thread', 'Only the main thread can manage routines');
    ports.updateRoutine(turn, action);
  }));
  outcome.cancel_routine?.forEach(action => accept('cancel_routine', () => {
    if (!main || turn.source === 'watch') throw new ThreadError('not_main_thread', 'Only the main thread can manage routines');
    ports.cancelRoutine(turn, action);
  }));
  // ADR-057 D4a: a Turn of a closed thread still finishes, but it opens no card, question, thread or forward there.
  // Only the thread refusal is a rejected action; a projection conflict still aborts the whole commit.
  const closed = (action: string) => {
    if (turn.threadId === undefined || state.threads[turn.threadId]?.state !== 'closed') return false;
    accept(action, () => refuseClosedThread(state, turn));
    return true;
  };
  outcome.confirmable_action?.forEach((action, index) => {
    if (main || turn.source === 'watch') {
      accept('confirmable_action', () => {
        throw new Error(main ? 'Coordinator main Turn cannot propose confirmable_action' : 'This Turn cannot propose confirmable_action');
      });
      return;
    }
    if (closed('confirmable_action')) return;
    const draft = json(action.draft);
    // ADR-059 D9: a watch item passes the config, limit and secret checks first; a create or update then waits for its dry run.
    if (isWatchAction(action.action)) {
      accept('confirmable_action', () => {
        const card = proposeWatch(state, turn, taskId, index, { action: action.action, summary: action.summary, draft }, ports.watch,
          ports.now(), ports.publish, ports.matchStandingRule);
        if (card && card.state === 'pending') ports.deliver?.(turn, `card:${card.id}`, action.summary);
      });
      return;
    }
    const refusal = ports.validateDraft?.(action.action, draft);
    if (refusal !== undefined) {
      reject('confirmable_action', refusal);
      return;
    }
    const id = hash([taskId, 'confirmable_action', index]);
    const card: Card = { id, turnId: turn.id, action: { action: action.action, summary: action.summary, draft },
      state: 'pending', expiresAt: ports.now() + 86_400_000 };
    applyStandingRule(card, turn.botId, ports.matchStandingRule, ports.now());
    state.cards[id] = card;
    ports.publish(`card:${id}`, json(card));
    if (card.state === 'pending') ports.deliver?.(turn, `card:${id}`, action.summary);
  });
  if (outcome.propose_rule) {
    if (main || turn.source === 'watch') {
      accept('propose_rule', () => {
        throw new Error(main ? 'Coordinator main Turn cannot propose a standing rule' : 'This Turn cannot propose a standing rule');
      });
    } else if (!closed('propose_rule')) {
      const proposal = outcome.propose_rule;
      const id = hash([taskId, 'propose_rule']);
      const draft = json({ botId: turn.botId, action: proposal.action, reason: proposal.reason });
      // Standing-rule proposals always require owner confirmation; never call matchStandingRule.
      const card: Card = { id, turnId: turn.id, action: { action: PROPOSE_RULE_ACTION, summary: proposal.reason, draft },
        state: 'pending', expiresAt: ports.now() + 86_400_000 };
      state.cards[id] = card;
      ports.publish(`card:${id}`, json(card));
      ports.deliver?.(turn, `card:${id}`, proposal.reason);
    }
  }
  if (outcome.ask_user && !closed('ask_user')) {
    recordAskUser(state, turn, hash([taskId, 'ask_user']), outcome.ask_user, ports);
  }
  // D5 / D7 / #2751: thread actions, reactions, the refused resolve_thread, then delegation.
  applyOpenThread(state, turn, taskId, outcome, ports.now(), accept, gate, ports.providerAvailable, ports.threadRuntime, ports.rootBudget);
  applyMessageThread(state, turn, taskId, outcome, accept, ports.now(), ports.rootBudget);
  applyBotForward(state, turn, outcome, accept, ports.now(), ports.rootBudget);
  applyRetitleThread(state, turn, outcome, accept);
  applyRetargetThread(state, turn, outcome, accept, ports.providerAvailable);
  applyBotReact(state, turn, outcome, accept);
  applyResolveThread(outcome, accept);
  const { successor } = applyDelegate(state, turn, taskId, outcome, ports.now(), ports.publish, accept, gate, ports.rootBudget);
  if (turn.delegationId) {
    // A device terminal proves that this chain Turn ran.
    observeStart(state, turn, ports.now(), ports.publish, taskId);
    if (!successor) endChain(state, turn, taskId, !!outcome.delegate?.some(action => action.to === turn.botId), ports.now(), ports.publish, ports.rootBudget);
  }
}
