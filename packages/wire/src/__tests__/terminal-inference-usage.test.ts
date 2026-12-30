import { describe, expect, it } from 'vitest';
import { parseMessage } from '../codec';
import { EnvelopeValidationError } from '../errors';
import { TERMINAL_INFERENCE_USAGE_MAX_STEPS } from '../messages-task-terminal';
import { tokensOfTerminalUsage } from '../terminal-usage';
import { VERSION } from '../version';

const HEADER = {
  v: VERSION,
  id: '00000000-0000-4000-8000-000000000201',
  ts: '2026-08-21T10:00:00.000Z',
  task_id: 'task-inference-usage',
};

const usage = {
  runtime: 'codex',
  provider: 'openai',
  model: 'gpt-5',
  promptTokens: 120,
  completionTokens: 45,
  cachedInputTokens: 100,
  reasoningTokens: 5,
  stepGranularity: 'turn_aggregate',
  steps: [{ scope: 'root', inputTokens: 120, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 45, reasoningTokens: 5, totalTokens: 165 }],
  stepsTruncated: true,
  durationMs: 2_500,
  clientVersion: '0.6.0',
  reportedAt: '2026-08-21T10:00:02.500Z',
};

function terminal(type: 'task.complete' | 'task.fail' | 'task.cancelled', terminalUsage: unknown) {
  const payload = type === 'task.complete'
    ? { executor: { id: 'codex' }, summary: 'done', sessionRef: 'session-1', usage: terminalUsage }
    : type === 'task.fail'
      ? { reason: 'runtime failed', retryable: false, usage: terminalUsage }
      : { reason: 'operator cancelled', usage: terminalUsage };
  return { ...HEADER, type, payload };
}

describe('TerminalInferenceUsage terminal payload contract', () => {
  it.each(['task.complete', 'task.fail', 'task.cancelled'] as const)(
    '%s round-trips the complete bounded observation unchanged',
    (type) => {
      const parsed = parseMessage(terminal(type, usage));
      expect(parsed.payload).toMatchObject({ usage });
    },
  );

  it.each(['task.complete', 'task.fail', 'task.cancelled'] as const)(
    '%s remains valid when a legacy daemon omits usage',
    (type) => {
      const source = terminal(type, undefined) as { payload: Record<string, unknown> };
      delete source.payload.usage;
      const parsed = parseMessage(source);
      expect(Object.hasOwn(parsed.payload, 'usage')).toBe(false);
    },
  );

  it.each([
    ['negative token count', { ...usage, promptTokens: -1 }],
    ['fractional token count', { ...usage, completionTokens: 1.5 }],
    ['unsafe token count', { ...usage, promptTokens: Number.MAX_SAFE_INTEGER }],
    ['oversized token count', { ...usage, promptTokens: 1_000_000_001 }],
    ['unknown step granularity', { ...usage, stepGranularity: 'estimate' }],
    ['unknown step scope', { ...usage, steps: [{ scope: 'child' }] }],
    ['invalid step cache-write count', { ...usage, steps: [{ scope: 'root', cacheWriteInputTokens: -1 }] }],
    ['too many steps', { ...usage, steps: Array.from({ length: TERMINAL_INFERENCE_USAGE_MAX_STEPS + 1 }, () => usage.steps[0]) }],
    ['false truncation marker', { ...usage, stepsTruncated: false }],
    ['oversized duration', { ...usage, durationMs: 604_800_001 }],
    ['oversized provider', { ...usage, provider: 'p'.repeat(161) }],
    ['oversized model', { ...usage, model: 'm'.repeat(161) }],
    ['oversized client version', { ...usage, clientVersion: 'v'.repeat(129) }],
    ['non-UTC timestamp', { ...usage, reportedAt: '2026-08-21T18:00:02.500+08:00' }],
    ['malformed timestamp', { ...usage, reportedAt: 'not-a-timestamp' }],
  ])('rejects %s on every terminal variant', (_label, invalidUsage) => {
    for (const type of ['task.complete', 'task.fail', 'task.cancelled'] as const) {
      expect(() => parseMessage(terminal(type, invalidUsage))).toThrow(EnvelopeValidationError);
    }
  });
});

describe('tokensOfTerminalUsage', () => {
  it('counts all tokens with the counter of each runtime', () => {
    const reportedAt = usage.reportedAt;
    // Claude: inputTokens is uncached input; cache read & write are additive.
    expect(tokensOfTerminalUsage({
      runtime: 'claude', clientVersion: '1.0.0', reportedAt,
      promptTokens: 2, cachedInputTokens: 7, completionTokens: 24, stepGranularity: 'turn_aggregate',
      steps: [{ scope: 'root', inputTokens: 2, cachedInputTokens: 7, cacheWriteInputTokens: 35649, outputTokens: 24 }],
    })).toBe(35682);

    // Codex: inputTokens already includes cachedInputTokens; outputTokens includes reasoningTokens.
    expect(tokensOfTerminalUsage({
      runtime: 'codex', clientVersion: '1.0.0', reportedAt,
      promptTokens: 100, cachedInputTokens: 60, completionTokens: 20, reasoningTokens: 5, stepGranularity: 'turn_aggregate',
      steps: [{ scope: 'root', inputTokens: 100, cachedInputTokens: 60, outputTokens: 20, reasoningTokens: 5 }],
    })).toBe(120);

    // Pi: per-call steps (inputTokens already includes cacheRead + cacheWrite).
    expect(tokensOfTerminalUsage({
      runtime: 'pi', clientVersion: '1.0.0', reportedAt, durationMs: 500,
      promptTokens: 200, completionTokens: 25, stepGranularity: 'step',
      steps: [
        { scope: 'root', inputTokens: 120, cachedInputTokens: 30, cacheWriteInputTokens: 0, outputTokens: 12, totalTokens: 132 },
        { scope: 'root', inputTokens: 200, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 25, totalTokens: 225 },
      ],
    })).toBe(357);

    // Fallback to top-level promptTokens + completionTokens when steps are absent.
    expect(tokensOfTerminalUsage({
      runtime: 'agy', clientVersion: '1.0.0', reportedAt,
      promptTokens: 80, completionTokens: 20,
    })).toBe(100);

    // No number at all.
    expect(tokensOfTerminalUsage({ runtime: 'pi', clientVersion: '1.0.0', reportedAt, steps: [{ scope: 'root' }] })).toBeUndefined();
  });
});
