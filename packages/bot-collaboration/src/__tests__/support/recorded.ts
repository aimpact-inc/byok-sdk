/**
 * The recorded cases of `tests/rule-cases/rule-cases.ndjson`: what the earlier rules of Bots answered to 813
 * questions. The file is fixed data. These types say as much about its tables as the comparison reads.
 */
import type { InputImageBlobRef } from '@byok-sdk/wire';
import { readFileSync } from 'node:fs';
import type { Replaced, Reset } from '../../rules/index.js';

/** One call of an earlier rule, with the tables before and after it. */
export interface Recorded<Args = unknown, Result = unknown> {
  /** The line in the file, from 1. */
  readonly line: number;
  readonly rule: string;
  readonly args: Args;
  readonly before: State;
  readonly after: State;
  readonly result: Result;
  /** What it threw, instead of `result`. */
  readonly error?: string;
}

/** One case in the same words for both sides. A rule is asked only when its words are. */
export interface Comparison {
  readonly recorded: () => string;
  readonly here: () => string;
}

/** Why there is nothing to compare: see `NOT_PORTED`. */
export interface NotPorted {
  readonly notPorted: string;
}

/** Takes the case of its own rule. The name of the rule says which arguments a case has. */
export type Compare = (recorded: Recorded<never, never>) => Comparison | NotPorted;

export type Table<Row> = Readonly<Record<string, Row>>;

export interface State {
  readonly threads?: Table<ThreadRow>;
  readonly turns?: Table<TurnRow>;
  readonly threadViews?: Table<{ readonly owner: number }>;
  readonly inputs?: Table<InputRow>;
  readonly inputBatches?: Table<BatchRow>;
  readonly cards?: Table<CardRow>;
  readonly questions?: Table<QuestionRow>;
  readonly budgets?: Table<BudgetRow>;
  readonly threadCleanups?: Table<CleanupRow>;
  readonly rejected?: Table<{ readonly action: string; readonly reason: string }>;
  /** By turn, then by message. */
  readonly reactions?: Table<Table<readonly string[]>>;
  /** Of the root of the turn, in the cases of one deed. */
  readonly budget?: BudgetRow;
  /** What became of each deed, in the cases of one deed. */
  readonly notes?: readonly string[];
  readonly reports?: readonly ReportRow[];
  /** In the cases of one card. */
  readonly card?: CardRow;
}

export interface ThreadRow {
  readonly id: string;
  readonly botId: string;
  readonly title: string;
  readonly origin: 'bot' | 'main' | 'owner' | 'routine' | 'watch';
  readonly state: 'closed' | 'open';
  readonly createdAt: number;
  readonly lastTurnOrdinal: number;
  readonly provider?: string;
  readonly reason?: string;
  readonly providerFallback?: Replaced;
  readonly session?: { readonly provider: string; readonly sessionRef?: string };
  readonly closedAt?: number;
  readonly idleFrom?: number;
  readonly reopened?: boolean;
}

export interface TurnRow {
  readonly id: string;
  readonly botId: string;
  readonly threadId: string;
  readonly root: string;
  readonly ordinal: number;
  readonly authority: 'bot' | 'owner';
  readonly source: string;
  readonly request?: string;
  readonly images?: readonly InputImageBlobRef[];
  readonly forwardedFrom?: { readonly turnId: string; readonly inputId?: string };
  readonly sealedRoutine?: object;
  readonly blockedReason?: string;
  /** Absent while the turn is open. */
  readonly conclusion?: 'cancelled' | 'expired' | 'failed' | 'succeeded';
  readonly cancelReason?: string;
  readonly failure?: FailureRow;
  readonly endedAt?: number;
  /** The order in which turns ended. */
  readonly endSeq?: number;
  readonly statusNote?: string;
  readonly sessionReset?: Reset;
  readonly memoryWarning?: readonly string[];
}

export interface FailureRow {
  readonly class: string;
  readonly reason?: string;
  readonly resetsAt?: string;
  readonly scope?: string;
}

/** A message of a person. */
export interface InputRow {
  readonly id: string;
  readonly key: string;
  readonly threadId: string;
  readonly sender: string;
  readonly request: string;
  readonly authority?: 'bot' | 'owner';
  readonly images?: readonly InputImageBlobRef[];
  readonly batchId?: string;
  readonly receivedAt?: number;
}

/** Messages that became one turn when the batch was sealed. A turn that can still be joined is its counterpart. */
export interface BatchRow {
  readonly id: string;
  readonly threadId: string;
  readonly inputIds: readonly string[];
  readonly state: 'open' | 'sealed';
  readonly openedAt: number;
  readonly sealAt: number;
  readonly sealReason?: string;
}

export interface CardRow {
  readonly id: string;
  readonly turnId: string;
  readonly state: 'confirmed' | 'expired' | 'pending' | 'rejected';
  readonly action: { readonly action: string; readonly summary: string; readonly draft: object };
  readonly expiresAt: number;
  readonly decidedAt?: number;
  readonly confirmedBy?: 'owner' | 'rule';
  readonly run?: { readonly deadlineAt: number };
  readonly runEnd?: 'cancelled' | 'deadline' | 'restart';
  readonly result?: object;
  readonly error?: string;
  readonly decisionReported?: boolean;
}

export interface QuestionRow {
  readonly id: string;
  readonly turnId: string;
  readonly value: AskedRow;
  readonly expiresAt?: number;
  readonly closed?: boolean;
  readonly answer?: string;
  readonly answeredBy?: 'expiry' | 'owner';
}

/** A question as the agent wrote it, so its choices can be wrong. */
export interface AskedRow {
  readonly answerKind: 'single_choice' | 'text';
  readonly question: string;
  readonly options?: readonly { readonly id: string; readonly label: string; readonly consequence?: string }[];
  readonly recommended?: string;
  readonly undoable?: boolean;
  readonly expires?: { readonly default: string; readonly minutes: number };
}

export interface BudgetRow {
  readonly spentDurationMs: number;
  readonly spentTokens: number;
  readonly thread: number;
  readonly threadMessage: number;
  /** Of the whole root. */
  readonly continuation: number;
  readonly threadContinuations?: Table<number>;
  readonly active?: Table<{ readonly startedAt: number }>;
  readonly policy?: PolicyRow;
}

export interface PolicyRow {
  readonly maxDurationMs?: number;
  readonly maxTokens?: number;
  readonly maxCost?: number;
}

/** A session that a device can remove once `status` is `ready`. */
export interface CleanupRow {
  readonly id: string;
  readonly status: 'ready' | 'waiting_turn';
  readonly session?: { readonly sessionRef: string };
}

/** The result of a turn, for the main thread. `consumedBy` is the turn that told it. */
export interface ReportRow {
  readonly turnId: string;
  readonly root: string;
  readonly authority: 'bot' | 'owner';
  readonly createdAt: number;
  readonly consumedBy?: string;
}

/** A turn whose messages a deed or a forward can name. */
export interface SaidRow extends Pick<TurnRow, 'id' | 'threadId' | 'authority' | 'source' | 'forwardedFrom'> {
  readonly messages: readonly { readonly id: string; readonly text: string }[];
}

/** The file is a copy of `crates/byok-bot-collaboration/tests/ts/rule-cases.ndjson` of byok-rust. */
export const recordedFile = (): string => readFileSync(new URL('../../../tests/rule-cases/rule-cases.ndjson', import.meta.url), 'utf8');

export function recordedCases(): readonly Recorded<never, never>[] {
  return recordedFile().trimEnd().split('\n').map((text, index) => ({ before: {}, after: {}, ...JSON.parse(text), line: index + 1 }));
}

export function rowsOf<Row>(table: Table<Row> | undefined): readonly Row[] {
  return Object.values(table ?? {});
}

/** The row that a case has to hold. */
export function rowOf<Row>(table: Table<Row> | undefined, id: string): Row {
  const row = table?.[id];
  if (row === undefined) throw new Error(`the case has no row ${id}`);
  return row;
}

/** Joins the parts of one side. A string stands as it is, everything else as JSON, and what is missing as `null`. */
export function words(...parts: readonly unknown[]): string {
  return parts.map(part => typeof part === 'string' ? part : JSON.stringify(part) ?? 'null').join(' ');
}
