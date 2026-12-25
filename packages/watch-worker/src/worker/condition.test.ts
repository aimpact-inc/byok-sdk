import { describe, expect, it } from 'vitest';
import { initialConditionState, satisfiedOnce, stepCondition } from '../contract.js';
import { conditionVectors } from './condition-vectors.test-support';

const T0 = Date.UTC(2026, 11, 24, 2, 0);

describe('ADR-059 D2 condition vectors', () => {
  for (const vector of conditionVectors) {
    it(vector.name, () => {
      let state = initialConditionState(vector.condition);
      for (const [i, step] of vector.steps.entries()) {
        const out = stepCondition(vector, state, step.value, T0 + step.minute * 60_000, step.date ?? null);
        expect(out.hit, `step ${i} (minute ${step.minute}, value ${step.value})`).toEqual(step.hit);
        state = out.state;
      }
    });
  }

  it('starts crosses disarmed and every other condition armed', () => {
    expect(initialConditionState({ op: 'crosses', value: 1, direction: 'up' }).armed).toBe(false);
    expect(initialConditionState({ op: 'changes', minDelta: 1 }).armed).toBe(true);
  });

  it('dry-run satisfaction holds only for threshold conditions on one reading', () => {
    expect(satisfiedOnce({ op: 'lt', value: 10 }, 9)).toBe(true);
    expect(satisfiedOnce({ op: 'gte', value: 10 }, 9)).toBe(false);
    expect(satisfiedOnce({ op: 'crosses', value: 10, direction: 'down' }, 9)).toBe(false);
    expect(satisfiedOnce({ op: 'changes', minDelta: 1 }, 9)).toBe(false);
    expect(satisfiedOnce({ op: 'pctMove', pct: 1, window: 'day' }, 9)).toBe(false);
  });
});
