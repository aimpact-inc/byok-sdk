/** Goes through all states that some steps can reach, in every order of the steps. */
import assert from 'node:assert/strict';
import { canonical } from '@byok-sdk/kernel';
import type { Command, Decision, Refused } from '../../rules/index.js';
import { ask } from './asked.js';

/**
 * Visits each state once, and returns how many there are. `after` checks a state and gives those that one step from it
 * leads to. States with the same key are the same state.
 */
export function walk<State>(first: State, keyOf: (state: State) => string, after: (state: State) => Iterable<State>): number {
  const seen = new Set([keyOf(first)]);
  const open = [first];
  for (let state = open.pop(); state !== undefined; state = open.pop()) {
    for (const next of after(state)) {
      const key = keyOf(next);
      if (!seen.has(key)) open.push(next);
      seen.add(key);
    }
  }
  return seen.size;
}

const numbers = new Map<string, number>();
const known = new WeakMap<object, number>();

/**
 * A number for the content of a row, for the key of a state. Most states share most of their rows, so each row is read
 * once. It fails for a row that is not the same after a store wrote and read it.
 */
export function numberOf(row: object): number {
  const before = known.get(row);
  if (before !== undefined) return before;
  assert.deepEqual(JSON.parse(JSON.stringify(row)), row);
  const text = canonical(row);
  const number = numbers.get(text) ?? numbers.size;
  numbers.set(text, number);
  known.set(row, number);
  return number;
}

/** The answer of the rules, which cannot change the command. */
export function answerTo(command: Command, now: number): Decision | Refused {
  const { stackTraceLimit } = Error;
  // Most steps are refused, and to write down where costs more time than all rules.
  Error.stackTraceLimit = 0;
  try {
    return freeze(ask(freeze(command), now));
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
  }
}

/** The value, which nobody can change any more. */
export function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}
