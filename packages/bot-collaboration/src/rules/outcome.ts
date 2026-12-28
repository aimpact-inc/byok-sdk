import { type AskUserAction, type BotTurnOutcome, ResultContract, ResultSchema, type ResultSchemaJson } from '@byok-sdk/wire';
import { CONTRACT } from '@byok-sdk/wire/internal';
import { hash } from '@byok-sdk/kernel';
import { json, THREAD_OPEN_ASKS_LIMIT, THREAD_QUEUE_LIMIT, threadQueueLoad, type Card, type Json, type PendingCard, type Publish, type Question, type Rejection, type Turn } from './turn.js';
import type { RootBudgetPolicy } from './budget.js';
import { botStoppedSince, inactive } from './team.js';
import { autonomyGate, observes, wouldDoId, type Autonomy, type AutonomyState } from './autonomy.js';
import { isMainThread, ThreadError, type ThreadRuntimeFacts } from './threads.js';
import { addRoutineThread, applyBotForward, applyBotReact, applyContinueThread, applyMessageThread, applyOpenThread, applyResolveThread,
  applyRetargetThread, applyRetitleThread, refuseClosedThread, type ResolveProvider, type ThreadActionState } from './thread-actions.js';
import {
  applyStandingRule,
  confirmableActionDigest,
  defaultActionDigest,
  isValidActionDigest,
  isValidStandingRuleTarget,
  NO_ACCOUNT_TARGET,
  PROPOSE_RULE_ACTION,
  resolveActiveStandingRuleId,
  type MatchStandingRule,
  type StandingRulesState,
  type StandingRuleTarget,
} from './standing-rules.js';

/**
 * The outcome of one Bot Turn as pure rules (#739 D1): the frozen-schema check, the audit-only cases,
 * the management gate and the order of the actions. The Host gives the ports for its own stores:
 * team management, K4 routines and the channel outbox. Each port throws to refuse its action.
 */
export type Accept = (action: string, work: () => void) => void;
type Action<K extends 'create_routine' | 'update_routine' | 'cancel_routine'> = NonNullable<BotTurnOutcome[K]>[number];
export interface OutcomeBot {
  readonly id: string; readonly name: string; readonly archived: boolean; readonly participation?: 'suspended';
  readonly stoppedAt?: number; readonly stopEpoch?: number;
  readonly mainBot: boolean; readonly autonomy?: Autonomy;
}
export interface OutcomeState extends ThreadActionState, AutonomyState, StandingRulesState {
  team: { bots: Readonly<Record<string, OutcomeBot>> };
  schemas: Record<string, ResultSchemaJson>; cards: Record<string, Card>; pendingCards?: Record<string, PendingCard>; questions: Record<string, Question>;
  rejected: Rejection[]; audit: string[]; sequence: number;
}
export interface OutcomePorts {
  /** The Host clock. Each action reads it when it runs. */
  now(): number;
  publish: Publish;
  /** Team management actions. Run each one through `managed`. */
  manage(turn: Turn, outcome: BotTurnOutcome, managed: Accept): void;
  /** Returns the new routine's id: the rules open its `routine` thread (ADR-057 D8). */
  createRoutine(turn: Turn, action: Action<'create_routine'>, index: number): string;
  updateRoutine(turn: Turn, action: Action<'update_routine'>): void;
  cancelRoutine(turn: Turn, action: Action<'cancel_routine'>): void;
  /** Capability: queue one channel message. Absent: skipped, the Host has no channel. */
  deliver?(turn: Turn, key: string, text: string): void;
  /** Return a Bot-facing refusal for a schema-checked Host card draft before it is staged. No I/O. */
  validateDraft?(action: string, draft: Json, botId?: string): string | undefined;
  /**
   * Return true when a schema-checked Host card draft requires asynchronous Host pre-staging
   * verification (`connector.prepareCard`) before becoming a visible `Card`. No I/O.
   */
  needsPrepare?(action: string, draft: Json, botId: string): boolean;
  /**
   * ADR-057 D5 / ADR-064 D4, D6: rechecks whether `providerKey` is currently available for `botId`. Absent or `undefined`
   * refuses `open_thread` and `retarget_thread` with `provider_unavailable` (never substitutes another provider); a
   * returned `fallback` is recorded on newly opened threads.
   */
  resolveProvider?: ResolveProvider;
  threadRuntime?(threadId: string): ThreadRuntimeFacts | undefined;
  /** User-adjustable per-root duration/cost/token budget policy (ADR-0083, ADR-0085). Absent uses `DEFAULT_ROOT_BUDGET`. */
  rootBudget?: RootBudgetPolicy;
  /**
   * Optional restrictive Host filter for standing auto-confirm rules (ADR-0084 §4, Settled #12).
   * Invoked only after canonical stored-rule matching finds an active rule in `state.standingRules`;
   * auto-confirmation requires the filter to return the exact validated stored rule id.
   * Never invoked for `propose_rule` cards or `'outside'` authority turns.
   */
  matchStandingRule?: MatchStandingRule;
  /** Owner principal id for matching standing rules stored inside the Bot row store. Default `'owner'`. */
  owner?: string;
  /**
   * Optional per-action contract resolver returning the live contract digest and account target (Settled #8/#12).
   * When omitted, falls back to the frozen Turn schema's branch draft digest and `NO_ACCOUNT_TARGET`.
   */
  resolveCardContract?: (
    action: string,
    draft: Json | undefined,
    botId: string,
  ) => { readonly actionDigest?: string; readonly target?: StandingRuleTarget } | undefined;
}
function draftSchemaFromOutcomeSchema(schema: ResultSchemaJson, action: string): ResultSchemaJson | undefined {
  const branches = schema.properties?.confirmable_action?.items?.oneOf;
  if (!Array.isArray(branches)) return undefined;
  for (const branch of branches) {
    if (branch?.properties?.action?.const === action) return branch.properties.draft;
  }
  return undefined;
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
  state: Pick<OutcomeState, 'questions'> & Partial<Pick<OutcomeState, 'team'>>, turn: Turn, id: string, question: AskUserAction,
  ports: Pick<OutcomePorts, 'now' | 'publish' | 'deliver'>,
): void {
  const now = ports.now();
  const expiresAt = question.answerKind === 'single_choice' && question.expires !== undefined
    ? now + question.expires.minutes * 60_000
    : undefined;
  const botEpoch = state.team?.bots[turn.botId]?.stopEpoch;
  state.questions[id] = {
    id,
    turnId: turn.id,
    value: question,
    ...(turn.authority === undefined ? {} : { authority: turn.authority }),
    createdAt: now,
    ...(botEpoch === undefined ? {} : { botEpoch }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
  ports.publish(`question:${id}`, json(state.questions[id]));
  ports.deliver?.(turn, `question:${id}`, formatAskUser(question));
}

function resolveValidatedCardContract(
  contract: { readonly actionDigest?: string; readonly target?: StandingRuleTarget } | undefined,
  action: string,
  schema: ResultSchemaJson,
): { readonly actionDigest: string; readonly target: StandingRuleTarget } | undefined {
  const schemaDraft = contract?.actionDigest === undefined ? draftSchemaFromOutcomeSchema(schema, action) : undefined;
  const actionDigest = contract?.actionDigest === undefined
    ? (schemaDraft !== undefined ? confirmableActionDigest({ action, draft: schemaDraft }) : defaultActionDigest(action))
    : contract.actionDigest;
  const target = contract?.target === undefined ? NO_ACCOUNT_TARGET : contract.target;
  if (!isValidActionDigest(actionDigest) || !isValidStandingRuleTarget(target)) {
    return undefined;
  }
  return { actionDigest, target };
}

/**
 * `turnId` is the Turn of the K4 intent key; `taskId` is the task of the terminal. A refused action goes to `rejected`.
 * Returns `'audit_only'` when the Bot is inactive or stopped since the Turn started (`GK4B4-003`).
 */
export function applyTurnOutcomeWithDisposition(
  state: OutcomeState,
  turnId: string,
  taskId: string,
  document: unknown,
  ports: OutcomePorts,
): 'applied' | 'audit_only' {
  const turn = state.turns[turnId];
  if (!turn) throw new Error('Missing Bot turn');
  const schema = state.schemas[turn.id];
  if (!schema || !new ResultContract(CONTRACT, new ResultSchema(schema)).admit(document).ok) throw new Error('Outcome differs from the frozen schema');
  const outcome = document as BotTurnOutcome;
  turn.outcome = json(document);
  // A refused action is visible to the next Turn of the same thread only (ADR-057 D4). A thread refusal records its code.
  const reject = (action: string, reason: string, detail?: Json) => {
    state.rejected.push({
      botId: turn.botId,
      threadId: turn.threadId,
      taskId,
      action,
      reason,
      ...(detail === undefined ? {} : { detail }),
      turnId: turn.id,
      at: ports.now(),
    });
  };
  const accept: Accept = (action, work) => {
    try { work(); } catch (error) {
      reject(action, error instanceof ThreadError ? error.code : String(error instanceof Error ? error.message : error));
    }
  };
  const bot = state.team.bots[turn.botId];
  if (inactive(bot) || botStoppedSince(bot, turn.createdAt, turn.botEpoch)) {
    state.audit.push(`Outcome audit only: ${taskId}`);
    return 'audit_only';
  }
  const canStageAsk = (action: string, detail?: Json): boolean => {
    const { openAsks, total } = threadQueueLoad(state, turn.threadId);
    if (openAsks >= THREAD_OPEN_ASKS_LIMIT) {
      reject(action, 'open_asks_limit', detail);
      return false;
    }
    if (total >= THREAD_QUEUE_LIMIT) {
      reject(action, 'queue_full', detail);
      return false;
    }
    return true;
  };
  const closed = (action: string) => {
    if (turn.threadId === undefined || state.threads[turn.threadId]?.state !== 'closed') return false;
    accept(action, () => refuseClosedThread(state, turn));
    return true;
  };
  // Settled #17: `'outside'` authority turns can ONLY reply or `ask_user`. Refuse ALL deeds, cards, and rules BEFORE checking any deed!
  if (turn.authority === 'outside') {
    const refuseAll = (action: string, items: readonly unknown[] | undefined) => {
      if (!items?.length) return;
      for (const item of items) reject(action, 'outside_authority', json(item));
    };
    refuseAll('create_routine', outcome.create_routine);
    refuseAll('update_routine', outcome.update_routine);
    refuseAll('cancel_routine', outcome.cancel_routine);
    refuseAll('confirmable_action', outcome.confirmable_action);
    if (outcome.propose_rule) reject('propose_rule', 'outside_authority', json(outcome.propose_rule));
    refuseAll('open_thread', outcome.open_thread);
    refuseAll('message_thread', outcome.message_thread);
    refuseAll('forward_to_thread', outcome.forward_to_thread);
    refuseAll('retitle_thread', outcome.retitle_thread);
    refuseAll('retarget_thread', outcome.retarget_thread);
    refuseAll('react', outcome.react);
    refuseAll('resolve_thread', outcome.resolve_thread);
    if (outcome.continue_thread) reject('continue_thread', 'outside_authority', json(outcome.continue_thread));
    if (outcome.ask_user && !closed('ask_user') && canStageAsk('ask_user', json(outcome.ask_user))) {
      recordAskUser(state, turn, hash([taskId, 'ask_user']), outcome.ask_user, ports);
    }
    return 'applied';
  }
  // #1229 + Improvement #16: observe gate writes both wouldDo projection AND merged TurnEnd rejection with full detail!
  const baseGate = autonomyGate(state, turn.id, taskId, ports.now, ports.publish);
  const gate = {
    autonomy: baseGate.autonomy,
    record: (action: 'create_routine' | 'open_thread', index: number, detail: Json) => {
      const id = wouldDoId(taskId, action, index);
      const alreadyRecorded = Boolean(state.wouldDo && Object.hasOwn(state.wouldDo, id));
      baseGate.record(action, index, detail);
      if (!alreadyRecorded) reject(action, 'observe', detail);
    },
  };
  const main = isMainThread(state, turn.botId, turn.threadId);
  const managed: Accept = (kind, work) => accept(kind, () => {
    // Another Bot's request never drives management, at any depth (§6.1).
    if (turn.authority !== 'owner') throw new Error('Management needs owner authority');
    if (!main) throw new Error('Management requires the main thread');
    work();
  });
  ports.manage(turn, outcome, managed);
  // K4 routine commands refuse before any write, so a rejected action changes no routine. Coordinator (`main`) only (ADR-057 D2).
  outcome.create_routine?.forEach((action, index) => {
    if (!main) {
      accept('create_routine', () => { throw new ThreadError('not_main_thread', 'Only the main thread can manage routines'); });
      return;
    }
    if (observes(gate)) { gate.record('create_routine', index, json(action)); return; }
    accept('create_routine', () => addRoutineThread(state, turn.botId, ports.createRoutine(turn, action, index), action.prompt, ports.now()));
  });
  outcome.update_routine?.forEach(action => accept('update_routine', () => {
    if (!main) throw new ThreadError('not_main_thread', 'Only the main thread can manage routines');
    ports.updateRoutine(turn, action);
  }));
  outcome.cancel_routine?.forEach(action => accept('cancel_routine', () => {
    if (!main) throw new ThreadError('not_main_thread', 'Only the main thread can manage routines');
    ports.cancelRoutine(turn, action);
  }));
  const ruleOwner = ports.owner ?? 'owner';
  const matchRule: MatchStandingRule = (botId, action, actionDigest, target) => (
    actionDigest !== undefined && target !== undefined
      ? resolveActiveStandingRuleId(state, {
          owner: ruleOwner,
          botId,
          action,
          actionDigest,
          target,
          ...(ports.matchStandingRule ? { matchStandingRule: ports.matchStandingRule } : {}),
        })
      : undefined
  );
  outcome.confirmable_action?.forEach((action, index) => {
    if (main) {
      accept('confirmable_action', () => {
        throw new Error('Coordinator main Turn cannot propose confirmable_action');
      });
      return;
    }
    if (closed('confirmable_action')) return;
    if (!canStageAsk('confirmable_action', json(action))) return;
    const draft = json(action.draft);
    const refusal = ports.validateDraft?.(action.action, draft, turn.botId);
    if (refusal !== undefined) {
      reject('confirmable_action', refusal, draft);
      return;
    }
    const id = hash([taskId, 'confirmable_action', index]);
    const resolvedContract = resolveValidatedCardContract(
      ports.resolveCardContract?.(action.action, draft, turn.botId),
      action.action,
      schema,
    );
    if (!resolvedContract) {
      reject('confirmable_action', 'invalid_card_contract', draft);
      return;
    }
    const { actionDigest, target } = resolvedContract;
    if (ports.needsPrepare?.(action.action, draft, turn.botId) === true) {
      const pending: PendingCard = {
        id, turnId: turn.id, botId: turn.botId, threadId: turn.threadId, taskId,
        action: { action: action.action, summary: action.summary, draft },
        actionDigest,
        target,
        createdAt: ports.now(),
      };
      (state.pendingCards ??= {})[id] = pending;
      return;
    }
    const card: Card = {
      id,
      turnId: turn.id,
      action: { action: action.action, summary: action.summary, draft },
      actionDigest,
      target,
      ...(bot?.stopEpoch === undefined ? {} : { botEpoch: bot.stopEpoch }),
      state: 'pending',
      expiresAt: ports.now() + 86_400_000,
    };
    applyStandingRule(card, turn.botId, matchRule, ports.now());
    state.cards[id] = card;
    ports.publish(`card:${id}`, json(card));
    if (card.state === 'pending') ports.deliver?.(turn, `card:${id}`, action.summary);
  });
  if (outcome.propose_rule) {
    if (main) {
      accept('propose_rule', () => {
        throw new Error('Coordinator main Turn cannot propose a standing rule');
      });
    } else if (!closed('propose_rule') && canStageAsk('propose_rule', json(outcome.propose_rule))) {
      const proposal = outcome.propose_rule;
      const id = hash([taskId, 'propose_rule']);
      const resolvedContract = resolveValidatedCardContract(
        ports.resolveCardContract?.(proposal.action, undefined, turn.botId),
        proposal.action,
        schema,
      );
      if (!resolvedContract) {
        reject('propose_rule', 'invalid_card_contract', json(proposal));
      } else {
        const { actionDigest, target } = resolvedContract;
        const draft = json({ botId: turn.botId, action: proposal.action, reason: proposal.reason, actionDigest, target });
        // Standing-rule proposals always require owner confirmation; never call matchStandingRule.
        const card: Card = {
          id,
          turnId: turn.id,
          action: { action: PROPOSE_RULE_ACTION, summary: proposal.reason, draft },
          actionDigest,
          target,
          ...(bot?.stopEpoch === undefined ? {} : { botEpoch: bot.stopEpoch }),
          state: 'pending',
          expiresAt: ports.now() + 86_400_000,
        };
        state.cards[id] = card;
        ports.publish(`card:${id}`, json(card));
        ports.deliver?.(turn, `card:${id}`, proposal.reason);
      }
    }
  }
  if (outcome.ask_user && !closed('ask_user') && canStageAsk('ask_user', json(outcome.ask_user))) {
    recordAskUser(state, turn, hash([taskId, 'ask_user']), outcome.ask_user, ports);
  }
  // D5 / D7 / #2751 / ADR-0083: thread actions, reactions, the refused resolve_thread (Correction #10), then continue_thread.
  applyOpenThread(state, turn, taskId, outcome, ports.now(), accept, gate, ports.resolveProvider, ports.threadRuntime, ports.rootBudget);
  applyMessageThread(state, turn, taskId, outcome, accept, ports.now(), ports.rootBudget);
  applyBotForward(state, turn, outcome, accept, ports.now(), ports.rootBudget);
  applyRetitleThread(state, turn, outcome, accept);
  applyRetargetThread(state, turn, outcome, accept, ports.resolveProvider);
  applyBotReact(state, turn, outcome, accept);
  applyResolveThread(outcome, accept);
  applyContinueThread(state, turn, taskId, outcome, ports.now(), accept, ports.rootBudget);
  return 'applied';
}

/** `turnId` is the Turn of the K4 intent key; `taskId` is the task of the terminal. A refused action goes to `rejected`. */
export function applyTurnOutcome(
  state: OutcomeState,
  turnId: string,
  taskId: string,
  document: unknown,
  ports: OutcomePorts,
): void {
  applyTurnOutcomeWithDisposition(state, turnId, taskId, document, ports);
}
