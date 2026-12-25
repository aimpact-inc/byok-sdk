import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_MAX_COMMITS,
  attemptAdmitsCalls,
  attemptAdmitsOutput,
  attemptOutcome,
  decideAttempt,
  offerAttempt,
  type Attempt,
  type AttemptCommand,
  type AttemptMessage,
  type AttemptOutcome,
  type AttemptPhase,
  type AttemptRefusal,
} from '../attempt';

type TableDecision =
  | { readonly decision: 'commit'; readonly next: number; readonly messages: readonly AttemptMessage[] }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: AttemptRefusal };

interface AttemptRulesTable {
  readonly maxCommits: number;
  readonly attempt: { readonly id: string; readonly installation: string; readonly agent: string };
  readonly offer: Extract<TableDecision, { decision: 'commit' }>;
  readonly commands: readonly AttemptCommand[];
  readonly states: readonly {
    readonly phase: AttemptPhase;
    readonly outcome: AttemptOutcome | null;
    readonly on: readonly (TableDecision & { readonly commands: readonly number[] })[];
  }[];
}

const table = JSON.parse(
  readFileSync(new URL('../../../conformance/src/rules/attempt.json', import.meta.url), 'utf8'),
) as AttemptRulesTable;

function makeAttempt(phase: AttemptPhase): Attempt {
  return {
    id: table.attempt.id,
    installation: table.attempt.installation,
    agent: table.attempt.agent,
    phase,
  };
}

describe('attempt kernel against byok-rust attempt.json', () => {
  it('matches offerAttempt, ATTEMPT_MAX_COMMITS, and every state outcome', () => {
    expect(ATTEMPT_MAX_COMMITS).toBe(table.maxCommits);
    const offered = offerAttempt(table.attempt.id, table.attempt.installation, table.attempt.agent);
    expect(offered.messages).toEqual(table.offer.messages);
    expect(offered.attempt.phase).toEqual(table.states[table.offer.next]!.phase);
    expect(attemptOutcome(offered.attempt)).toEqual(table.states[table.offer.next]!.outcome);

    for (const state of table.states) {
      expect(attemptOutcome(makeAttempt(state.phase))).toEqual(state.outcome);
    }
  });

  it('matches every (state, command) pair in attempt.json with zero differences', () => {
    let checked = 0;
    for (const [s, state] of table.states.entries()) {
      const current = makeAttempt(state.phase);
      const expectedByCommand = new Map<number, TableDecision>();
      for (const { commands, ...decision } of state.on) {
        for (const c of commands) expectedByCommand.set(c, decision);
      }
      expect(expectedByCommand.size, `state ${s}`).toBe(table.commands.length);

      for (const [c, command] of table.commands.entries()) {
        const expected = expectedByCommand.get(c)!;
        const actual = decideAttempt(current, command);
        if (expected.decision === 'commit') {
          const target = table.states[expected.next]!;
          expect(actual, `state ${s}, command ${c}`).toEqual({
            decision: 'commit',
            next: makeAttempt(target.phase),
            messages: expected.messages,
          });
          if (actual.decision === 'commit') {
            expect(attemptOutcome(actual.next), `state ${s}, command ${c}`).toEqual(target.outcome);
          }
        } else {
          expect(actual, `state ${s}, command ${c}`).toEqual(expected);
        }
        checked += 1;
      }
    }
    expect(checked).toBe(table.states.length * table.commands.length);
  });

  it('enforces output and call admission across every phase', () => {
    const owner = table.attempt.installation;
    const stranger = 'installation-2';
    for (const state of table.states) {
      const attempt = makeAttempt(state.phase);
      expect(attemptAdmitsOutput(attempt, stranger)).toEqual({ admitted: false, refusal: 'WrongInstallation' });
      expect(attemptAdmitsCalls(attempt, stranger)).toEqual({ admitted: false, refusal: 'WrongInstallation' });

      switch (state.phase.phase) {
        case 'offered':
          expect(attemptAdmitsOutput(attempt, owner)).toEqual({ admitted: false, refusal: 'NotClaimed' });
          expect(attemptAdmitsCalls(attempt, owner)).toEqual({ admitted: false, refusal: 'NotClaimed' });
          break;
        case 'claimed':
        case 'running':
          expect(attemptAdmitsOutput(attempt, owner)).toEqual({ admitted: true });
          expect(attemptAdmitsCalls(attempt, owner)).toEqual({ admitted: true });
          break;
        case 'cancelling':
          if (state.phase.executor === null) {
            expect(attemptAdmitsOutput(attempt, owner)).toEqual({ admitted: false, refusal: 'NotClaimed' });
            expect(attemptAdmitsCalls(attempt, owner)).toEqual({ admitted: false, refusal: 'NotClaimed' });
          } else {
            expect(attemptAdmitsOutput(attempt, owner)).toEqual({ admitted: true });
            expect(attemptAdmitsCalls(attempt, owner)).toEqual({ admitted: false, refusal: 'Cancelled' });
          }
          break;
        case 'settled':
          expect(attemptAdmitsOutput(attempt, owner)).toEqual({ admitted: false, refusal: 'AlreadySettled' });
          expect(attemptAdmitsCalls(attempt, owner)).toEqual({ admitted: false, refusal: 'AlreadySettled' });
          break;
      }
    }
  });
});
