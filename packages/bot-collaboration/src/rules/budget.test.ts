import { runId } from '@byok-sdk/kernel';
import { expect, it } from 'vitest';
import { turnId } from '../ids.js';
import { type Limits, claimRun, isExhausted, newRoot, settleRun, spentBy, toLimits } from './budget.js';
import { DIRECT_OWNER } from './messaging.js';

const root = newRoot(turnId('root'), true, DIRECT_OWNER);
const run = runId('run');
const none: Limits = { ms: null, tokens: null };

it.each([
  ['the time since a device took it', { ms: null, tokens: 3 }, { ms: 50, tokens: 3 }],
  ['what it reports', { ms: 60, tokens: 3 }, { ms: 60, tokens: 3 }],
  ['nothing when it never worked', null, { ms: 0, tokens: 0 }],
])('charges a run for %s', (_, usage, spent) => {
  const claimed = claimRun(root, run, 1_000);
  expect(spentBy(claimed, 1_050).ms).toBe(50);
  expect(spentBy(settleRun(claimed, run, usage, 1_050), 1_100)).toEqual(spent);
});

it('takes no time from a root when the clock of the Host is behind', () => {
  expect(spentBy(claimRun(root, run, 1_000), 990).ms).toBe(0);
});

it.each<[Limits, Limits, boolean]>([
  [none, none, false],
  [none, { ms: 10, tokens: null }, true],
  [none, { ms: null, tokens: 10 }, true],
  [none, { ms: 11, tokens: null }, false],
  // The word of the owner counts for its own limit only.
  [{ ms: 11, tokens: null }, { ms: 10, tokens: null }, false],
  [{ ms: 10, tokens: null }, { ms: 11, tokens: null }, true],
  [{ ms: null, tokens: 11 }, { ms: null, tokens: 10 }, false],
  [{ ms: null, tokens: 11 }, { ms: 10, tokens: null }, true],
])('limits %j of the owner and %j of the Host', (limits, defaults, exhausted) => {
  expect(isExhausted({ ...root, limits, spent: { ms: 10, tokens: 10 } }, defaults, 0)).toBe(exhausted);
});

it('allows a limit of 0 tokens and not one of 0 milliseconds', () => {
  expect(isExhausted(root, toLimits({ ms: null, tokens: 0 }), 0)).toBe(true);
  expect(() => toLimits({ ms: 0, tokens: null })).toThrow('ms is out of range');
});
