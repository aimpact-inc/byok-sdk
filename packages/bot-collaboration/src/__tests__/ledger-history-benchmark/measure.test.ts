import { describe, expect, it } from 'vitest';
import { measure, meetsEventLoopStopCondition } from './measure';

describe('ledger benchmark event-loop sampling (#3337)', () => {
  it('reports null when the measured window records no new samples and rejects it under the stop condition', async () => {
    const unsampled = await measure(1, () => 1 + 1, 0, {
      createLoop: () => ({ enable() {}, reset() {}, disable() {}, count: 0, max: 0 }),
    });
    const preOpOnly = await measure(1, () => 1 + 1, 0, {
      createLoop: () => {
        let count = 0;
        return { enable() {}, reset() { count = 2; }, disable() {}, get count() { return count; }, max: 5_000_000 };
      },
    });
    expect(unsampled.loopMaxMs).toBeNull();
    expect(preOpOnly.loopMaxMs).toBeNull();
    expect(meetsEventLoopStopCondition(null)).toBe(false);
    expect(meetsEventLoopStopCondition(99.9)).toBe(true);
    expect(meetsEventLoopStopCondition(100)).toBe(false);
  });

  it('detects a ~150 ms synchronous event-loop block as failing the 100 ms stop condition', async () => {
    const result = await measure(1, () => {
      const end = performance.now() + 150;
      while (performance.now() < end) {}
    }, 0);
    expect(result.loopMaxMs).not.toBeNull();
    expect(result.loopMaxMs!).toBeGreaterThanOrEqual(100);
    expect(meetsEventLoopStopCondition(result.loopMaxMs)).toBe(false);
  });

  it('returns a non-null loopMaxMs for a fast async tick operation', async () => {
    const result = await measure(2, () => new Promise(resolve => setTimeout(resolve, 5)), 0);
    expect(result.loopMaxMs).not.toBeNull();
    expect(result.loopMaxMs!).toBeGreaterThanOrEqual(0);
  });
});
