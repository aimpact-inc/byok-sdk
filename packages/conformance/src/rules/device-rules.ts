/**
 * The device execution rules of byok-rust (`device.json`) against one
 * TypeScript decision function. Every `(state, command)` pair in the pinned
 * table must match with zero differences.
 */
import { isDeepStrictEqual as same } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  readDeviceTable,
  type DeviceRuleCommand,
  type DeviceRuleDecision,
  type DeviceRuleEffect,
  type DeviceRuleOffer,
  type DeviceRuleRefusal,
  type DeviceRuleState,
  type DeviceTable,
} from './device-table';

export type DeviceRuleObserved =
  | {
      readonly decision: 'commit';
      readonly next: DeviceRuleState;
      readonly effects: readonly DeviceRuleEffect[];
    }
  | { readonly decision: 'keep'; readonly effects: readonly DeviceRuleEffect[] }
  | {
      readonly decision: 'refuse';
      readonly refusal: DeviceRuleRefusal;
      readonly effects: readonly DeviceRuleEffect[];
    };

export type DeviceRuleDecide = (
  state: DeviceRuleState | null,
  command: DeviceRuleCommand,
) => DeviceRuleObserved;

interface DeviceComparison {
  readonly passed: number;
  readonly problems: readonly string[];
}

function offerOf(state: DeviceRuleState | null, command: DeviceRuleCommand): DeviceRuleOffer | null {
  if (state !== null) {
    return {
      attempt: state.attempt,
      agent: state.agent,
      seals_input: state.seals_input,
      seals_output: state.seals_output,
    };
  }
  return typeof command === 'object' && 'offer' in command ? command.offer : null;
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

function compareDeviceRules(table: DeviceTable, decide: DeviceRuleDecide): DeviceComparison {
  const problems: string[] = [];
  let passed = 0;

  for (const [s, state] of table.states.entries()) {
    deepFreeze(state);
    for (const [c, command] of table.commands.entries()) {
      deepFreeze(command);
      const expected = table.decisions[s]![c]!;
      const observed = decide(state, command);
      if (observed.decision === 'commit') {
        if (observed.effects[0] !== 'persist') {
          problems.push(`state ${s}, command ${c}: commit must start with persist effect`);
          continue;
        }
        const expectedOffer = offerOf(state, command);
        const actualOffer: DeviceRuleOffer = {
          attempt: observed.next.attempt,
          agent: observed.next.agent,
          seals_input: observed.next.seals_input,
          seals_output: observed.next.seals_output,
        };
        if (expectedOffer === null || !same(actualOffer, expectedOffer)) {
          problems.push(
            `state ${s}, command ${c}: commit changed offer: ${JSON.stringify({ expectedOffer, actualOffer })}`,
          );
          continue;
        }
        const projected: DeviceRuleDecision = {
          decision: 'commit',
          phase: observed.next.phase,
          said: observed.next.said ?? null,
          effects: observed.effects,
        };
        if (same(projected, expected)) passed += 1;
        else {
          problems.push(
            `state ${s}, command ${c}: ${JSON.stringify({ state, command, expected, observed: projected })}`,
          );
        }
      } else {
        if (observed.effects.includes('persist')) {
          problems.push(`state ${s}, command ${c}: ${observed.decision} must not emit persist effect`);
          continue;
        }
        if (same(observed, expected)) passed += 1;
        else {
          problems.push(
            `state ${s}, command ${c}: ${JSON.stringify({ state, command, expected, observed })}`,
          );
        }
      }
    }
  }

  return { passed, problems };
}

/**
 * Verifies a device state machine against every `(state, command)` pair in
 * `device.json` with zero differences, plus a negative mutation check so the
 * conformance check cannot silently pass on an altered table.
 */
export function runDeviceRulesConformance(
  name: string,
  decide: DeviceRuleDecide,
  print?: (summary: string) => void,
): void {
  describe(`device rules of byok-rust [${name}]`, () => {
    const table = readDeviceTable();
    const total = table.states.length * table.commands.length;

    it(`decides all ${total} cases identically to the pinned byok-rust device kernel`, () => {
      const compared = compareDeviceRules(table, decide);
      print?.(`device rules [${name}]: ${compared.passed}/${total} passed, ${compared.problems.length} differences`);
      expect(compared.problems).toEqual([]);
      expect(compared.passed).toBe(total);
    });

    it('fails when a pinned rule decision is mutated', () => {
      const offerIndex = table.commands.findIndex((command) => typeof command === 'object' && 'offer' in command);
      expect(offerIndex).toBeGreaterThanOrEqual(0);
      const mutated: DeviceTable = {
        ...table,
        decisions: table.decisions.map((row, s) =>
          row.map((decision, c): DeviceRuleDecision =>
            s === 0 && c === offerIndex ? { decision: 'keep', effects: [] } : decision,
          ),
        ),
      };
      expect(compareDeviceRules(mutated, decide).problems).toContainEqual(
        expect.stringMatching(`^state 0, command ${offerIndex}:`),
      );
    });
  });
}
