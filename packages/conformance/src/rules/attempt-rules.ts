/**
 * The attempt rules of byok-rust (`attempt.json`) against one store
 * composition of TypeScript.
 *
 * Every state is brought about by the shortest sequence of Host calls and device
 * messages that reaches it from the offer, and every command is sent to every
 * state that was reached. Most commands change nothing, so one prepared attempt
 * serves until a command changes it; only then the same sequence prepares a new
 * attempt in the same database. This keeps every case in the state it names,
 * needs no copy of a database file and no savepoint, which a store that opens
 * its own transactions could not run under, and is the same for every store.
 */
import { isDeepStrictEqual as same } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InboundRefusalReason } from '@byok-sdk/host';
import { executor, installationId } from '@byok-sdk/kernel';
import { DIFFERENCES, INVALID, UNREACHABLE, UNSENDABLE, type Difference, type Expected } from './attempt-differences';
import { AttemptHost, type AttemptRulesFactory, type Observed, type Offered, type Snapshot } from './attempt-host';
import { readAttemptTable, type AttemptTable, type Command, type Decision, type Refusal } from './attempt-table';

/** `observed[state][command]`. A state that was not reached has no row, and a command that was not sent has no entry. */
type Observations = ReadonlyMap<number, readonly (Observed | undefined)[]>;

/**
 * The refusals that say the same on both sides, and the reason on the wire that
 * both answer with. Rust maps its refusals in `byok-host/src/http/messages.rs`.
 * `claim_not_won` does not say whether the Host cancelled or the attempt ended.
 */
const SAME_REFUSAL: Readonly<Record<Refusal, { readonly answer: string; readonly reasons: readonly InboundRefusalReason[] }>> = {
  WrongInstallation: { answer: 'not_permitted', reasons: ['task_not_found_for_device'] },
  ExecutorMismatch: { answer: 'not_permitted', reasons: ['claim_executor_mismatch', 'terminal_executor_mismatch'] },
  NotClaimed: { answer: 'not_permitted', reasons: ['task_not_claimed'] },
  AlreadyClaimed: { answer: 'state_conflict', reasons: ['attempt_already_claimed'] },
  Cancelled: { answer: 'state_conflict', reasons: ['attempt_cancelled'] },
  AlreadySettled: { answer: 'state_conflict', reasons: ['attempt_already_settled', 'task_settled_by_cloud'] },
};

async function prepare(host: AttemptHost, table: AttemptTable, path: readonly number[]): Promise<{ offered: Offered; at: Snapshot }> {
  const offered = await host.offer();
  let at = await host.read(offered.taskId);
  for (const c of path) at = (await host.apply(offered, at, table.commands[c]!)).after;
  return { offered, at };
}

function stateOf(table: AttemptTable, { phase, outcome }: Snapshot): number {
  return table.states.findIndex((state) => same(state, { phase, outcome }));
}

/** Sends every command in every state, from the offer on. A state that no commit leads to stays out. */
async function observe(host: AttemptHost, table: AttemptTable): Promise<Observations> {
  const observations = new Map<number, (Observed | undefined)[]>();
  const paths = new Map<number, readonly number[]>([[table.offer.next, []]]);
  // Grows while it runs: breadth first, so that the first path to a state is a shortest one.
  for (const [state, path] of paths) {
    const row: (Observed | undefined)[] = [];
    let now = await prepare(host, table, path);
    for (const [c, command] of table.commands.entries()) {
      if (UNSENDABLE.when(command)) continue;
      const { observed, after } = await host.apply(now.offered, now.at, command);
      row[c] = observed;
      if (observed.decision !== 'commit') continue;
      const next = stateOf(table, after);
      if (next !== -1 && !paths.has(next)) paths.set(next, [...path, c]);
      now = await prepare(host, table, path);
    }
    observations.set(state, row);
  }
  return observations;
}

function expectedOf(table: AttemptTable, decision: Decision): Expected {
  if (decision.decision !== 'commit') return decision;
  const { phase, outcome } = table.states[decision.next]!;
  return { decision: 'commit', after: { phase, outcome, terminal: phase.phase === 'settled' }, messages: decision.messages };
}

/**
 * Compares decisions, not the word on the wire: Rust answers `duplicate` to a
 * replay, and TypeScript says that only for the same envelope ID.
 */
function agrees(expected: Expected, observed: Observed): boolean {
  if (expected.decision !== 'refuse') return same(expected, observed);
  const { answer, reasons } = SAME_REFUSAL[expected.refusal];
  return observed.decision === 'refuse' && observed.answer === answer && reasons.includes(observed.reason);
}

interface Comparison {
  readonly passed: number;
  readonly different: ReadonlyMap<Difference, number>;
  /** By reason. */
  readonly notAsked: ReadonlyMap<string, number>;
  /** Why the suite fails; empty when both sides agree but for the listed differences. */
  readonly problems: readonly string[];
}

function compare(table: AttemptTable, observations: Observations): Comparison {
  const problems: string[] = [];
  const different = new Map<Difference, number>(DIFFERENCES.map((difference) => [difference, 0]));
  const notAsked = new Map<string, number>();
  const count = <K>(counts: Map<K, number>, key: K, cases = 1) => counts.set(key, (counts.get(key) ?? 0) + cases);
  let passed = 0;

  for (const [s, { phase }] of table.states.entries()) {
    const row = observations.get(s);
    if (row === undefined) {
      const known = UNREACHABLE.filter((entry) => entry.when(phase));
      if (known.length === 1) count(notAsked, known[0]!.reason, table.commands.length);
      else problems.push(`state ${s} was not reached: ${JSON.stringify(phase)}`);
      continue;
    }
    for (const [c, command] of table.commands.entries()) {
      const observed = row[c];
      const expected = expectedOf(table, table.decisions[s]![c]!);
      if (observed === undefined && UNSENDABLE.when(command)) count(notAsked, UNSENDABLE.reason);
      else if (observed?.decision === 'invalid' && INVALID.when(command)) count(notAsked, INVALID.reason);
      else if (observed !== undefined && agrees(expected, observed)) passed += 1;
      else {
        const known = DIFFERENCES.filter((entry) => entry.when(phase, command)
          && same(entry.rust(phase, command), expected) && same(entry.ts(phase, command), observed));
        if (known.length === 1) count(different, known[0]!);
        else problems.push(`state ${s}, command ${c}: ${JSON.stringify({ phase, command, expected, observed, listed: known.map(({ id }) => id) })}`);
      }
    }
  }
  for (const { reason, states } of UNREACHABLE) {
    const cases = notAsked.get(reason) ?? 0;
    if (cases !== states * table.commands.length) problems.push(`${cases} cases, not those of ${states} states: ${reason}`);
  }
  for (const [{ id, cases }, seen] of different) {
    if (seen !== cases) problems.push(`the difference "${id}" has ${seen} cases, not ${cases}`);
  }
  return { passed, different, notAsked, problems };
}

function summary(name: string, { passed, different, notAsked }: Comparison): string {
  const sum = (counts: ReadonlyMap<unknown, number>) => [...counts.values()].reduce((total, cases) => total + cases, 0);
  return [
    `attempt rules [${name}]: ${passed} passed, ${sum(different)} different as listed, ${sum(notAsked)} not reachable or refused by the entry`,
    ...[...different].map(([{ id, defect }, cases]) => `  different ${cases}: ${id}${defect === true ? ' (looks like a defect)' : ''}`),
    ...[...notAsked].map(([reason, cases]) => `  not asked ${cases}: ${reason}`),
  ].join('\n');
}

/**
 * @param name Composition label, used only for test output.
 * @param factory Supplies a fresh composition.
 * @param print Takes the number of cases of each kind, once.
 */
export function runAttemptRulesConformance(name: string, factory: AttemptRulesFactory, print: (summary: string) => void): void {
  describe(`attempt rules of byok-rust [${name}]`, () => {
    const table = readAttemptTable();
    let host: AttemptHost;
    let observations: Observations;

    beforeAll(async () => {
      host = await AttemptHost.open(await factory(), table);
      observations = await observe(host, table);
    }, 300_000);
    afterAll(() => host?.close());

    it('decides every case as the kernel does, except the listed differences', () => {
      const compared = compare(table, observations);
      print(summary(name, compared));
      expect(compared.problems).toEqual([]);
    });

    it('sends the offer that the rules name', async () => {
      const { taskId, messages } = await host.offer();
      expect({ messages, state: stateOf(table, await host.read(taskId)) }).toEqual({ messages: table.offer.messages, state: table.offer.next });
    });

    // One case that agrees and one that is listed as different.
    it.each([
      ['an accepted claim', { type: 'claim', by: installationId('installation-1'), executor: executor('executor-a') }],
      ['a cancellation', { type: 'cancel', reason: 'cancel-a' }],
    ] satisfies [string, Command][])('fails when the rules change %s', (_, changed) => {
      const c = table.commands.findIndex((command) => same(command, changed));
      const decisions = table.decisions.map((row, s) => row.map((decision, i): Decision => (
        s === table.offer.next && i === c ? { decision: 'replay' } : decision)));
      expect(compare({ ...table, decisions }, observations).problems).toContainEqual(expect.stringMatching(`^state ${table.offer.next}, command ${c}:`));
    });

    // `retire` is `abandonTask` above, because a revoked device can send nothing more.
    it('ends an attempt by a revocation as abandonTask does', async () => {
      const revoked = await AttemptHost.open(await factory(), table);
      try {
        const claim = table.commands.findIndex((command) => command.type === 'claim');
        const cancel = table.commands.findIndex((command) => command.type === 'cancel');
        const retire: Command = { type: 'retire', cause: 'retire-a' };
        const pairs = [];
        for (const path of [[], [cancel], [claim], [claim, cancel]]) {
          const abandoned = await prepare(revoked, table, path);
          const { after } = await revoked.apply(abandoned.offered, abandoned.at, retire);
          pairs.push({ after, open: await prepare(revoked, table, path) });
        }
        await revoked.cloud.revokeDevice(revoked.tenant, revoked.deviceId(table.attempt.installation));
        for (const { after, open } of pairs) {
          const { phase, outcome, terminal } = await revoked.read(open.offered.taskId);
          expect({ phase, outcome, terminal }).toEqual({ phase: after.phase, outcome: after.outcome, terminal: after.terminal });
          await expect(revoked.apply(open.offered, open.at, { type: 'start', by: table.attempt.installation })).rejects.toThrow('HTTP 401');
        }
      } finally {
        await revoked.close();
      }
    });

    // Rust allows a `RunId` of 480 bytes of any characters but NUL, and names the attempt `<run>.<number>`.
    it.each([['ASCII', 'r'.repeat(480)], ['other characters', 'é'.repeat(240)]])('takes the longest run ID of Rust: %s', async (_, run) => {
      const [claim] = table.commands;
      const offered = await host.offer(`${run}.1`);
      const { observed } = await host.apply(offered, await host.read(offered.taskId), claim!);
      expect(observed).toMatchObject({ decision: 'commit', after: { phase: { phase: 'claimed' } } });
    });
  });
}
