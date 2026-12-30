import type { AgentId, AttemptId, Digest, InstallationId, Lane, RunId } from '@byok-sdk/kernel';
import { readRules } from './rules-file';
import type { Command as AttemptCommand, Message, Phase as AttemptPhase, Refusal as AttemptRefusal } from './attempt-table';

/** The parts of `run.json`; its README in byok-rust explains them. */
export type RunHome =
  | { readonly access: 'writer' }
  | { readonly access: 'reader'; readonly lane: Lane };

export interface RunRetry {
  readonly delays: readonly bigint[];
  readonly failures: boolean;
}

export interface RunSubmission {
  readonly id: RunId;
  readonly installation: InstallationId;
  readonly agent: AgentId;
  readonly home: RunHome;
  readonly wait: bigint;
  readonly retry: RunRetry;
}

export type RunConclusion =
  | { readonly kind: 'completed'; readonly result: Digest }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'declined'; readonly reason: string }
  | { readonly kind: 'cancelled'; readonly reason: string | null }
  | { readonly kind: 'expired' };

export type RunPhase =
  | { readonly phase: 'queued' }
  | { readonly phase: 'waiting'; readonly until: bigint }
  | { readonly phase: 'offered' }
  | { readonly phase: 'working' }
  | { readonly phase: 'stopping' }
  | { readonly phase: 'ended'; readonly conclusion: RunConclusion };

export interface RunRecord {
  readonly submission: RunSubmission;
  readonly submitted: bigint;
  readonly position: bigint;
  readonly attempts: number;
  readonly phase: RunPhase;
  readonly ended: bigint | null;
  readonly forgotten: Digest | null;
}

export interface RunQueue {
  readonly holder: RunId | null;
  readonly last: bigint;
}

export interface RunAttempt {
  readonly id: AttemptId;
  readonly run?: RunId;
  readonly installation: InstallationId;
  readonly agent: AgentId;
  readonly phase: AttemptPhase;
}

export interface RunState {
  readonly queue: RunQueue;
  readonly run: RunRecord;
  readonly attempt: RunAttempt | null;
  readonly next: RunRecord | null;
}

export type RunRuleCommand =
  | { readonly type: 'wake' }
  | { readonly type: 'cancel'; readonly reason: string }
  | { readonly type: 'retire'; readonly cause: string }
  | { readonly type: 'report'; readonly command: AttemptCommand };

export type RunRefusal = AttemptRefusal | 'Ended' | 'AttemptMissing' | 'WaitTooLong';

/** Compact per-run diff recorded in `run.json` commits. */
export interface RunWritten {
  readonly id: RunId;
  readonly attempts: number;
  readonly phase: RunPhase;
  readonly ended: 'now' | null;
}

export type RunTableDecision =
  | {
      readonly decision: 'commit';
      readonly queue: RunQueue | null;
      readonly runs: readonly RunWritten[];
      readonly attempt: AttemptPhase | null;
      readonly started: RunAttempt | null;
      readonly messages: readonly Message[];
    }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: RunRefusal };

export interface RunStateRow {
  readonly queue: RunQueue;
  readonly run: RunRecord;
  readonly attempt: RunAttempt | null;
  readonly next: RunRecord | null;
  readonly wake: bigint | null;
  /** Applicable timestamps for this state (a non-empty suffix of `table.times`). */
  readonly times: readonly bigint[];
  /** Applicable command indices for this state (only `report` commands for a late attempt). */
  readonly asked: readonly number[];
  /** `decisions.get(now)?.get(commandIndex)`. */
  readonly decisions: ReadonlyMap<bigint, ReadonlyMap<number, RunTableDecision>>;
}

export interface RunSubmissionCase {
  readonly before: RunQueue;
  readonly now: bigint;
  readonly wait: bigint;
  readonly expected: Exclude<RunTableDecision, { readonly decision: 'replay' }>;
}

export interface RunForgetCase {
  readonly ended: bigint | null;
  readonly forgotten: Digest | null;
  readonly now: bigint;
  readonly keep: bigint;
  readonly content: Digest;
  readonly writes: Digest | null;
}

export interface RunTable {
  readonly maxTime: bigint;
  readonly walked: number;
  readonly times: readonly bigint[];
  readonly submission: RunSubmission;
  readonly submissions: readonly RunSubmissionCase[];
  readonly forgets: readonly RunForgetCase[];
  readonly commands: readonly RunRuleCommand[];
  readonly states: readonly RunStateRow[];
}

interface RawRunSubmission {
  readonly id: RunId;
  readonly installation: InstallationId;
  readonly agent: AgentId;
  readonly home: RunHome;
  readonly wait: number | string;
  readonly retry: { readonly delays: readonly (number | string)[]; readonly failures: boolean };
}

type RawRunPhase =
  | { readonly phase: 'queued' | 'offered' | 'working' | 'stopping' }
  | { readonly phase: 'waiting'; readonly until: number | string }
  | { readonly phase: 'ended'; readonly conclusion: RunConclusion };

interface RawRunRecord {
  readonly submission: RawRunSubmission;
  readonly submitted: number | string;
  readonly position: number | string;
  readonly attempts: number;
  readonly phase: RawRunPhase;
  readonly ended: number | string | null;
  readonly forgotten: Digest | null;
}

interface RawRunQueue {
  readonly holder: RunId | null;
  readonly last: number | string;
}

interface RawRunWritten {
  readonly id: RunId;
  readonly attempts: number;
  readonly phase: RawRunPhase;
  readonly ended: 'now' | null;
}

type RawDecision =
  | {
      readonly decision: 'commit';
      readonly queue: RawRunQueue | null;
      readonly runs: readonly RawRunWritten[];
      readonly attempt: AttemptPhase | null;
      readonly started: RunAttempt | null;
      readonly messages: readonly Message[];
    }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: RunRefusal };

interface RawRunJson {
  readonly format: number;
  readonly maxTime: string;
  readonly walked: number;
  readonly times: readonly number[];
  readonly submission: RawRunSubmission;
  readonly submissions: readonly (
    { readonly before: RawRunQueue; readonly now: number | string; readonly wait: string }
    & Exclude<RawDecision, { readonly decision: 'replay' }>
  )[];
  readonly forgets: readonly {
    readonly ended: number | string | null;
    readonly forgotten: Digest | null;
    readonly now: number | string;
    readonly keep: number | string;
    readonly content: Digest;
    readonly writes: Digest | null;
  }[];
  readonly commands: readonly RunRuleCommand[];
  readonly states: readonly {
    readonly queue: RawRunQueue;
    readonly run: RawRunRecord;
    readonly attempt: RunAttempt | null;
    readonly next: RawRunRecord | null;
    readonly wake: number | string | null;
    readonly on: readonly (RawDecision & {
      readonly now: readonly number[];
      readonly commands: readonly number[];
    })[];
  }[];
}

function toBigInt(value: number | string, label: string): bigint {
  if (typeof value === 'string') {
    if (!/^\d+$/.test(value)) throw new Error(`${label} is not an unsigned integer string: ${value}`);
    return BigInt(value);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} is not a non-negative safe integer: ${String(value)}`);
  }
  return BigInt(value);
}

function parsePhase(phase: RawRunPhase, label: string): RunPhase {
  if (phase.phase === 'waiting') {
    return { phase: 'waiting', until: toBigInt(phase.until, `${label}.until`) };
  }
  return phase;
}

function parseQueue(queue: RawRunQueue, label: string): RunQueue {
  return { holder: queue.holder, last: toBigInt(queue.last, `${label}.last`) };
}

function parseSubmission(submission: RawRunSubmission, label: string): RunSubmission {
  return {
    id: submission.id,
    installation: submission.installation,
    agent: submission.agent,
    home: submission.home,
    wait: toBigInt(submission.wait, `${label}.wait`),
    retry: {
      delays: submission.retry.delays.map((delay, i) => toBigInt(delay, `${label}.retry.delays[${i}]`)),
      failures: submission.retry.failures,
    },
  };
}

function parseRun(run: RawRunRecord, label: string): RunRecord {
  return {
    submission: parseSubmission(run.submission, `${label}.submission`),
    submitted: toBigInt(run.submitted, `${label}.submitted`),
    position: toBigInt(run.position, `${label}.position`),
    attempts: run.attempts,
    phase: parsePhase(run.phase, `${label}.phase`),
    ended: run.ended === null ? null : toBigInt(run.ended, `${label}.ended`),
    forgotten: run.forgotten,
  };
}

function parseWritten(written: RawRunWritten, label: string): RunWritten {
  return {
    id: written.id,
    attempts: written.attempts,
    phase: parsePhase(written.phase, `${label}.phase`),
    ended: written.ended,
  };
}

function parseDecision(decision: RawDecision, label: string): RunTableDecision {
  if (decision.decision !== 'commit') return decision;
  return {
    decision: 'commit',
    queue: decision.queue === null ? null : parseQueue(decision.queue, `${label}.queue`),
    runs: decision.runs.map((run, i) => parseWritten(run, `${label}.runs[${i}]`)),
    attempt: decision.attempt,
    started: decision.started,
    messages: decision.messages,
  };
}

export function readRunTable(): RunTable {
  const rules = readRules('run.json') as RawRunJson;
  const maxTime = toBigInt(rules.maxTime, 'maxTime');
  const times = rules.times.map((t, i) => toBigInt(t, `times[${i}]`));
  const timeSet = new Set(times);
  const submission = parseSubmission(rules.submission, 'submission');

  const submissions: RunSubmissionCase[] = rules.submissions.map((entry, s) => {
    const { before, now, wait, ...rawDecision } = entry;
    const expected = parseDecision(rawDecision, `submissions[${s}]`);
    if (expected.decision === 'replay') {
      throw new Error(`submissions[${s}] must not be a replay`);
    }
    return {
      before: parseQueue(before, `submissions[${s}].before`),
      now: toBigInt(now, `submissions[${s}].now`),
      wait: toBigInt(wait, `submissions[${s}].wait`),
      expected,
    };
  });

  const forgets: RunForgetCase[] = rules.forgets.map((entry, f) => ({
    ended: entry.ended === null ? null : toBigInt(entry.ended, `forgets[${f}].ended`),
    forgotten: entry.forgotten,
    now: toBigInt(entry.now, `forgets[${f}].now`),
    keep: toBigInt(entry.keep, `forgets[${f}].keep`),
    content: entry.content,
    writes: entry.writes,
  }));

  const states: RunStateRow[] = rules.states.map((rawState, s) => {
    const queue = parseQueue(rawState.queue, `states[${s}].queue`);
    const run = parseRun(rawState.run, `states[${s}].run`);
    const next = rawState.next === null ? null : parseRun(rawState.next, `states[${s}].next`);
    const wake = rawState.wake === null ? null : toBigInt(rawState.wake, `states[${s}].wake`);
    const decisions = new Map<bigint, Map<number, RunTableDecision>>();

    for (const [entryIndex, entry] of rawState.on.entries()) {
      const { now: nows, commands: indices, ...rawDecision } = entry;
      const decision = parseDecision(rawDecision, `states[${s}].on[${entryIndex}]`);
      for (const rawNow of nows) {
        const now = toBigInt(rawNow, `states[${s}].on[${entryIndex}].now`);
        if (!timeSet.has(now)) throw new Error(`run state ${s}: unknown time ${now}`);
        let byCommand = decisions.get(now);
        if (byCommand === undefined) {
          byCommand = new Map<number, RunTableDecision>();
          decisions.set(now, byCommand);
        }
        for (const c of indices) {
          if (rules.commands[c] === undefined || byCommand.has(c)) {
            throw new Error(`run state ${s}: command ${c} at ${now} is unknown or decided twice`);
          }
          byCommand.set(c, decision);
        }
      }
    }

    const latestAttemptId = `${run.submission.id}.${run.attempts}`;
    const isLateAttempt = rawState.attempt !== null && rawState.attempt.id !== latestAttemptId;
    const asked = rules.commands.flatMap((command, c) => (isLateAttempt && command.type !== 'report' ? [] : [c]));
    const found = times.filter((t) => decisions.has(t));
    if (found.length === 0 || found.some((t, i) => t !== times[times.length - found.length + i])) {
      throw new Error(`run state ${s}: times must be a non-empty suffix of table.times`);
    }
    for (const t of found) {
      const byCommand = decisions.get(t)!;
      if (byCommand.size !== asked.length) {
        throw new Error(`run state ${s} at ${t}: expected ${asked.length} command decisions, got ${byCommand.size}`);
      }
      for (const c of asked) {
        if (!byCommand.has(c)) throw new Error(`run state ${s} at ${t}: missing decision for command ${c}`);
      }
    }

    return { queue, run, attempt: rawState.attempt, next, wake, times: found, asked, decisions };
  });

  return { maxTime, walked: rules.walked, times, submission, submissions, forgets, commands: rules.commands, states };
}
