/**
 * The run rules of byok-rust (`run.json`) against a pure TypeScript run kernel.
 *
 * Every `(state, now, command)` cell in `run.json`, every `wake` time, every
 * `submit` case (including `BigInt` `maxTime` / `WaitTooLong` boundaries), and
 * every `forget` case is executed directly with frozen inputs and compared
 * with zero allowed differences.
 */
import { type Digest, digest } from '@byok-sdk/kernel';
import { isDeepStrictEqual as same } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Command as AttemptCommand, Message } from './attempt-table';
import {
  readRunTable,
  type RunAttempt,
  type RunQueue,
  type RunRecord,
  type RunRefusal,
  type RunRuleCommand,
  type RunState,
  type RunSubmission,
  type RunTable,
  type RunTableDecision,
  type RunWritten,
} from './run-table';

/** Full commit payload returned by a run kernel (mirrors `byok_kernel::run::Change`). */
export interface RunKernelChange {
  readonly queue: RunQueue | null;
  readonly runs: readonly RunRecord[];
  readonly attempt: RunAttempt | null;
  readonly started: RunAttempt | null;
  readonly messages: readonly Message[];
}

export type RunKernelDecision =
  | { readonly decision: 'commit'; readonly change: RunKernelChange }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: RunRefusal };

export type RunSubmitDecision =
  | { readonly decision: 'commit'; readonly change: RunKernelChange }
  | { readonly decision: 'refuse'; readonly refusal: 'WaitTooLong' };

/** Pure run kernel surface verified against `run.json`. */
export interface RunRulesKernel {
  submit(submission: RunSubmission, queue: RunQueue, now: bigint): RunSubmitDecision;
  decide(state: RunState, command: Exclude<RunRuleCommand, { readonly type: 'report' }>, now: bigint): RunKernelDecision;
  report(state: RunState, command: AttemptCommand, now: bigint): RunKernelDecision;
  wake(run: RunRecord): bigint | null;
  forget(run: RunRecord, content: Digest, keepMs: bigint, now: bigint): RunRecord | null;
}

export interface RunRulesComparison {
  readonly cases: number;
  readonly problems: readonly string[];
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

/** Projects a kernel decision onto the compact `run.json` shape after checking immutable fields. */
function compareDecision(
  expected: RunTableDecision,
  observed: RunKernelDecision,
  now: bigint,
  knownRuns: ReadonlyMap<string, RunRecord>,
  priorAttempt: RunAttempt | null,
): string | null {
  if (expected.decision !== observed.decision) {
    return `decision ${observed.decision}, expected ${expected.decision}`;
  }
  if (expected.decision === 'replay') return null;
  if (expected.decision === 'refuse') {
    return observed.decision === 'refuse' && observed.refusal === expected.refusal
      ? null
      : `refusal ${observed.decision === 'refuse' ? observed.refusal : observed.decision}, expected ${expected.refusal}`;
  }
  if (observed.decision !== 'commit') return `decision ${observed.decision}, expected commit`;

  const { change } = observed;
  const projectedRuns: RunWritten[] = [];
  for (const written of change.runs) {
    const original = knownRuns.get(written.submission.id);
    if (original === undefined) {
      return `commit wrote unknown run ${written.submission.id}`;
    }
    if (
      !same(written.submission, original.submission)
      || written.submitted !== original.submitted
      || written.position !== original.position
      || written.forgotten !== original.forgotten
    ) {
      return `commit mutated immutable fields of run ${written.submission.id}`;
    }
    if (written.ended !== null && written.ended !== now) {
      return `commit set ended=${String(written.ended)}, expected null or now (${String(now)})`;
    }
    projectedRuns.push({
      id: written.submission.id,
      attempts: written.attempts,
      phase: written.phase,
      ended: written.ended === null ? null : 'now',
    });
  }

  if (change.attempt !== null) {
    if (priorAttempt === null) return 'commit wrote attempt when prior attempt was null';
    if (
      change.attempt.id !== priorAttempt.id
      || change.attempt.run !== priorAttempt.run
      || change.attempt.installation !== priorAttempt.installation
      || change.attempt.agent !== priorAttempt.agent
    ) {
      return 'commit mutated immutable fields of attempt';
    }
  }

  const projected: RunTableDecision = {
    decision: 'commit',
    queue: change.queue,
    runs: projectedRuns,
    attempt: change.attempt === null ? null : change.attempt.phase,
    started: change.started,
    messages: change.messages,
  };
  return same(projected, expected) ? null : `commit mismatch: observed=${stringify(projected)}, expected=${stringify(expected)}`;
}

function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? `${item}n` : item));
}

export function compareRunStates(table: RunTable, kernel: RunRulesKernel): RunRulesComparison {
  const problems: string[] = [];
  let cases = 0;

  for (const [s, row] of table.states.entries()) {
    const state: RunState = deepFreeze({
      queue: row.queue,
      run: row.run,
      attempt: row.attempt,
      next: row.next,
    });
    const knownRuns = new Map<string, RunRecord>([[row.run.submission.id, row.run]]);
    if (row.next !== null) knownRuns.set(row.next.submission.id, row.next);

    for (const now of row.times) {
      const byCommand = row.decisions.get(now)!;
      for (const c of row.asked) {
        cases += 1;
        const command = deepFreeze(table.commands[c]!);
        const expected = byCommand.get(c)!;
        const observed = command.type === 'report'
          ? kernel.report(state, command.command, now)
          : kernel.decide(state, command, now);
        const problem = compareDecision(expected, observed, now, knownRuns, row.attempt);
        if (problem !== null) {
          problems.push(`state ${s}, command ${c} at ${now}: ${problem}`);
        }
      }
    }
  }
  return { cases, problems };
}

export function compareRunWakes(table: RunTable, kernel: RunRulesKernel): RunRulesComparison {
  const problems: string[] = [];
  for (const [s, row] of table.states.entries()) {
    const observed = kernel.wake(deepFreeze(row.run));
    if (observed !== row.wake) {
      problems.push(`state ${s} wake: observed=${String(observed)}, expected=${String(row.wake)}`);
    }
  }
  return { cases: table.states.length, problems };
}

export function compareRunSubmissions(table: RunTable, kernel: RunRulesKernel): RunRulesComparison {
  const problems: string[] = [];
  for (const [index, entry] of table.submissions.entries()) {
    const submission: RunSubmission = deepFreeze({ ...table.submission, wait: entry.wait });
    const before = deepFreeze(entry.before);
    const observed = kernel.submit(submission, before, entry.now);
    const createdRun: RunRecord = {
      submission,
      submitted: entry.now,
      position: before.last + 1n,
      attempts: 0,
      phase: { phase: 'queued' },
      ended: null,
      forgotten: null,
    };
    const knownRuns = new Map<string, RunRecord>([[submission.id, createdRun]]);
    const problem = compareDecision(entry.expected, observed, entry.now, knownRuns, null);
    if (problem !== null) {
      problems.push(`submission ${index}: ${problem}`);
    }
  }
  return { cases: table.submissions.length, problems };
}

export function compareRunForgets(table: RunTable, kernel: RunRulesKernel): RunRulesComparison {
  const problems: string[] = [];
  for (const [index, entry] of table.forgets.entries()) {
    const run: RunRecord = deepFreeze({
      submission: table.submission,
      submitted: 10n,
      position: 1n,
      attempts: 1,
      phase: entry.ended === null
        ? { phase: 'offered' }
        : { phase: 'ended', conclusion: { kind: 'completed', result: digest('digest-a') } },
      ended: entry.ended,
      forgotten: entry.forgotten,
    });
    const observed = kernel.forget(run, entry.content, entry.keep, entry.now);
    const expected = entry.writes === null ? null : { ...run, forgotten: entry.writes };
    if (!same(observed, expected)) {
      problems.push(`forget ${index}: observed=${stringify(observed)}, expected=${stringify(expected)}`);
    }
  }
  return { cases: table.forgets.length, problems };
}

/**
 * Verifies a pure run kernel against 100% of `byok-rust`'s pinned `run.json`.
 *
 * @param name Implementation label, used only for test output.
 * @param kernel Pure run kernel functions (`submit`, `decide`, `report`, `wake`, `forget`).
 * @param print Optional callback that receives a single summary line.
 */
export function runRunRulesConformance(
  name: string,
  kernel: RunRulesKernel,
  print?: (summary: string) => void,
): void {
  describe(`run rules of byok-rust [${name}]`, () => {
    const table = readRunTable();

    it('decides every (state, now, command) case identically to run.json with zero differences', () => {
      const compared = compareRunStates(table, kernel);
      print?.(`run rules [${name}]: ${compared.cases} state/time/command cases, ${table.states.length} wakes, ${table.submissions.length} submissions, ${table.forgets.length} forgets — 0 differences`);
      expect(compared.cases).toBeGreaterThan(0);
      expect(compared.problems).toEqual([]);
    });

    it('computes every state wake time identically to run.json', () => {
      const compared = compareRunWakes(table, kernel);
      expect(compared.problems).toEqual([]);
    });

    it('decides every submission identically to run.json, including BigInt maxTime bounds', () => {
      const compared = compareRunSubmissions(table, kernel);
      expect(compared.problems).toEqual([]);
    });

    it('decides every forget identically to run.json', () => {
      const compared = compareRunForgets(table, kernel);
      expect(compared.problems).toEqual([]);
    });

    it('fails when a state decision in the rules table is mutated', () => {
      const s = table.states.findIndex((row) =>
        row.times.some((t) => row.asked.some((c) => row.decisions.get(t)?.get(c)?.decision === 'commit')));
      expect(s).toBeGreaterThanOrEqual(0);
      const targetRow = table.states[s]!;
      const t = targetRow.times.find((time) =>
        targetRow.asked.some((c) => targetRow.decisions.get(time)?.get(c)?.decision === 'commit'))!;
      const c = targetRow.asked.find((idx) => targetRow.decisions.get(t)?.get(idx)?.decision === 'commit')!;

      const mutatedDecisions = new Map(targetRow.decisions);
      const mutatedByCommand = new Map(targetRow.decisions.get(t)!);
      mutatedByCommand.set(c, { decision: 'replay' });
      mutatedDecisions.set(t, mutatedByCommand);
      const mutatedTable: RunTable = {
        ...table,
        states: table.states.map((row, idx) => (idx === s ? { ...row, decisions: mutatedDecisions } : row)),
      };
      expect(compareRunStates(mutatedTable, kernel).problems).toContainEqual(
        expect.stringMatching(`^state ${s}, command ${c} at ${t}:`),
      );
    });

    it('fails when a submission, wake, or forget expectation in the rules table is mutated', () => {
      const refusedIndex = table.submissions.findIndex((entry) => entry.expected.decision === 'refuse');
      expect(refusedIndex).toBeGreaterThanOrEqual(0);
      const mutatedSubmissions: RunTable = {
        ...table,
        submissions: table.submissions.map((entry, idx) => (
          idx === refusedIndex ? { ...entry, expected: { decision: 'refuse', refusal: 'Ended' } } : entry
        )),
      };
      expect(compareRunSubmissions(mutatedSubmissions, kernel).problems).toContainEqual(
        expect.stringMatching(`^submission ${refusedIndex}:`),
      );

      const wakeState = table.states.findIndex((row) => row.wake !== null);
      expect(wakeState).toBeGreaterThanOrEqual(0);
      const mutatedWakes: RunTable = {
        ...table,
        states: table.states.map((row, idx) => (idx === wakeState ? { ...row, wake: row.wake! + 1n } : row)),
      };
      expect(compareRunWakes(mutatedWakes, kernel).problems).toContainEqual(
        expect.stringMatching(`^state ${wakeState} wake:`),
      );

      const forgetIndex = table.forgets.findIndex((entry) => entry.writes !== null);
      expect(forgetIndex).toBeGreaterThanOrEqual(0);
      const mutatedForgets: RunTable = {
        ...table,
        forgets: table.forgets.map((entry, idx) => (idx === forgetIndex ? { ...entry, writes: null } : entry)),
      };
      expect(compareRunForgets(mutatedForgets, kernel).problems).toContainEqual(
        expect.stringMatching(`^forget ${forgetIndex}:`),
      );
    });
  });
}
