import type { ResultSchemaJson } from '@byok-sdk/wire';
import { emptyTeam, type TeamState } from './team-model.js';
import type { Json, LedgerState } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import type { ChannelState } from './delivery-routing.js';
import type { InputBatch, UserInput } from './rules/coalesce.js';
import { json, turnIntentKey, type AcceptedReply, type ActiveBudgetRun, type Budget, type Card, type PendingCard, type Question, type Rejection, type Turn, type TurnFailure } from './rules/turn.js';
import type { RootBudgetPolicy } from './rules/budget.js';
import type { CommandRecord } from './rules/commit.js';
import type { DeviceTopology } from './topology.js';
import type { SwitchExportMark } from './migration.js';
import type { SwitchImport } from './switch.js';
import type { AutonomyState, WouldDo } from './rules/autonomy.js';
import type { DreamState } from './dream.js';
import type { MailboxState, ThreadReport } from './rules/mailbox.js';
import type { ThreadsState } from './rules/threads.js';
import type { StandingRulesState, StoredStandingRule } from './rules/standing-rules.js';
import type { ProviderLedger } from './providers.js';

export type { Authority, InputBatch, SealReason, UserInput } from './rules/coalesce.js';
export { addBatchTurns, addTurn, json } from './rules/turn.js';
export type {
  AcceptedReply,
  ActiveBudgetRun,
  Budget,
  Card,
  CardConfirmer,
  MessageRef,
  Outcome,
  PendingCard,
  Question,
  Rejection,
  Turn,
  TurnFailure,
  TurnFields,
  TurnSource,
} from './rules/turn.js';
export type { Thread, ThreadCleanupIntent, ThreadOrigin } from './rules/threads.js';
export type { StandingRulesState, StoredStandingRule } from './rules/standing-rules.js';

/** Read the live K4 intent for a K8 Turn, or the original key for a Host intent. */
export function intentKeyFor(s: Pick<LedgerState, 'application'>, id: string): string {
  const turns = (s.application.collaboration as unknown as CollaborationState | undefined)?.turns;
  const turn = turns && Object.hasOwn(turns, id) ? turns[id] : undefined;
  return turn ? turnIntentKey(turn) : id;
}

export function intentFor(s: Pick<LedgerState, 'application' | 'intents'>, id: string) {
  return s.intents[hash(intentKeyFor(s, id))];
}
export type { RootBudgetPolicy } from './rules/budget.js';
export type { MailboxState, ThreadReport } from './rules/mailbox.js';

/**
 * The K8 state. A Host ledger keeps it in its application body, and the ledger's `k8` format row (`botLedgerOptions`) is
 * its format.
 * Retention keeps settled rows in K4 application rows (#798). Bot routines are K4 routines with the `bot-routine`
 * occurrence hook.
 */
export interface CollaborationState extends AutonomyState, ThreadsState, StandingRulesState {
  providers?: ProviderLedger;
  team: TeamState; turns: Record<string, Turn>; budgets: Record<string, Budget>;
  replies: Record<string, AcceptedReply>;
  schemas: Record<string, ResultSchemaJson>; questions: Record<string, Question>; cards: Record<string, Card>;
  rejected: Rejection[]; audit: string[]; sequence: number;
  /** Input coalescing. Both appear at the first coalesced input. */
  inputs?: Record<string, UserInput>; inputBatches?: Record<string, InputBatch>;
  /** ADR-057 D6: per-root executor-to-`main` mailbox reports. Appears at the first report. */
  mailbox?: MailboxState;
  /** Host-only routes and final-content outbox. Never included in ContextPack or projections. */
  channel?: ChannelState;
  /**
   * Commit contract (#739 D1). Both appear at the first commit; a state without them is at revision 0.
   * `commands` holds the dedup evidence of owner commands. K4 deduplicates terminals and messages itself.
   */
  revision?: number; commands?: Record<string, CommandRecord>;
  /**
   * Host intents (#882): the handler name of each Host-owned K4 intent, by intent key. A record lives as long as K4
   * keeps its intent. It appears at the first Host intent, so an older ledger reads an empty table.
   */
  hostIntents?: Record<string, { handler: string }>;
  /**
   * L owner records by device id (#957, §4.1), from `topology.ts`. A device appears at its first switch step, so an older
   * ledger reads every device as L at revision 0. Never in ContextPack or projections.
   */
  topology?: Record<string, DeviceTopology>;
  /**
   * L switch records (#975), from `switch.ts`. `switchExport` appears at the export of an old owner and stays; while it is
   * here the Host writes nothing. `switchImport` is here from the load of a new owner until its commit toward L. Neither
   * moves in an export, and neither is in ContextPack or projections.
   */
  switchExport?: SwitchExportMark; switchImport?: SwitchImport;
  /**
   * Would-do rows of observing Bots (#1229), keyed by `wouldDoId(taskId, action, index)`. They appear at the first
   * observed action, so an older ledger reads none. They are Host UI history, never part of the Bot's ContextPack or wire.
   */
  wouldDo?: Record<string, WouldDo>;
  /**
   * Confirmable action proposals awaiting asynchronous Host pre-staging checks (`connector.prepareCard`).
   * Appears only when `connector.needsPrepare` defers staging, so older ledgers omit it.
   */
  pendingCards?: Record<string, PendingCard>;
  /**
   * Dreaming (#1475), from `dream.ts`: the owner of each dream intent and the last result of each Bot. It appears at the first
   * dream routine, so an older ledger reads none. Never in ContextPack or projections.
   */
  dreams?: DreamState;
}
/** The K8 state of an application body, created empty at its first use. */
export function stateOf(application: Record<string, Json>): CollaborationState {
  if (application.collaboration === undefined) application.collaboration = json({
    team: emptyTeam(), threads: {}, threadViews: {}, reactions: {}, turns: {}, budgets: {}, replies: {}, schemas: {}, questions: {}, cards: {},
    rejected: [], audit: [], sequence: 0,
  });
  // SAFETY: The store that holds this body admitted its format when it opened (a Host ledger's `k8` row), so the value is
  // the state this build writes.
  return application.collaboration as unknown as CollaborationState;
}
