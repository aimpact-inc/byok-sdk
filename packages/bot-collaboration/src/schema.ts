import type { HandoffPackBudgets } from '@byok-sdk/protocol';
import type { CollaborationState, Turn } from './model.js';
import type { BotRoutine } from './routines.js';
import * as rules from './rules/context.js';
import { HISTORY_MAX_BYTES, HISTORY_MAX_ITEMS } from './rules/history.js';

// K8 adapter for the pure schema and ContextPack rules in `rules/`. The device ledger is the history authority here.
export { applyDraftChoices, CONFIRMABLE_MAX, confirmableSpecOf, COORDINATOR_SYSTEM_PROMPT, DEFAULT_CONFIRMABLE, DEFAULT_TIME_ZONES, DRAFT_CHOICE_MAX_LENGTH,
  DRAFT_CHOICE_VALUES_MAX, EXECUTOR_SYSTEM_PROMPT, MAIN_ACTIONS, outcomeOffer, outcomeSchema, runDeadlineOf,
  SYSTEM_PROMPT, SYSTEM_PROMPT_MAX, TIME_ZONES_MAX, TURN_ACTIONS, turnRole, type CheckedOffer, type ConfirmableSpec, type DraftChoices, type MainAction,
  type OutcomeOffer, type PromptRole, type ProviderSummary, type TurnAction, type TurnRole } from './rules/schema.js';
export { backgroundThread, contextTurns, DEFAULT_CONTEXT_MAX_BYTES, DEFAULT_CONTEXT_TURN_LIMIT, DEFAULT_HANDOFF_BUDGETS, type ContextHistory,
  type ContextTurn, type CoordinatorContext, type InstructionLimits } from './rules/context.js';

/** Every stored Turn and its rows, in ledger order. */
function ledgerHistory(state: CollaborationState): rules.ContextHistory {
  return { turns: Object.values(state.turns), cards: Object.values(state.cards), questions: Object.values(state.questions), rejected: state.rejected };
}
/** The ContextPack of one Turn from the ledger's history. */
export function turnContext(state: CollaborationState, turn: Turn, turnLimit = HISTORY_MAX_ITEMS, maxBytes = HISTORY_MAX_BYTES,
  routines: readonly BotRoutine[] = [], handoff?: HandoffPackBudgets) {
  return rules.turnContext(state, rules.botHistory(state, turn), turn, turnLimit, maxBytes, routines, handoff);
}
/** Snapshot views include the candidate. Frozen turn views keep it in Request. */
export function contextPack<T extends object = Record<never, never>>(state: CollaborationState, turnLimit?: number, currentTurnId?: string,
  maxBytes?: number, separateRequest?: boolean, shared?: T, fit?: { leading?: unknown[][]; trimFirst?: readonly (() => boolean)[] }, routines: readonly BotRoutine[] = [],
  handoff?: HandoffPackBudgets) {
  return rules.contextPack(ledgerHistory(state), turnLimit, currentTurnId, maxBytes, separateRequest, shared, fit, routines, handoff);
}
