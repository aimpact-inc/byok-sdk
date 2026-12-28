import { createEnvelope } from '@byok-sdk/wire';
import { expect, it } from 'vitest';
import { failureOfTerminal, memoryWarningOfTerminal, tokensOfTerminalUsage, usageOfExecution } from './terminal-facts.js';

const taskId = 'task', claimedAt = '2026-12-01T00:00:00.000Z', terminalAt = '2026-12-01T00:00:03.000Z';

it('reads quota evidence and normalizes an unrecognized failure class through the protocol', () => {
  const quota = createEnvelope('task.fail', { reason: 'Rate limited', failure: { class: 'quota', resetsAt: terminalAt, scope: 'account' } }, { taskId });
  const unknown = createEnvelope('task.fail', { reason: 'Runtime failed', failure: { class: 'new_runtime_failure' } }, { taskId });
  expect(failureOfTerminal(quota)).toEqual({ class: 'quota', reason: 'Rate limited', resetsAt: terminalAt, scope: 'account' });
  expect(failureOfTerminal(unknown)).toEqual({ class: 'unknown', reason: 'Runtime failed' });
});

it('reports reader-attributed memory paths and uses reported duration ahead of attempt timing', () => {
  const terminal = createEnvelope('task.fail', {
    reason: 'Runtime failed',
    agentHomeMemoryChange: { outcome: 'reader-attributed', paths: ['MEMORY.md'] },
    usage: { runtime: 'pi', clientVersion: '1.0.0', reportedAt: terminalAt, durationMs: 2000 },
  }, { taskId });
  expect(memoryWarningOfTerminal(terminal)).toEqual(['MEMORY.md']);
  expect(usageOfExecution(taskId, true, { claimedAt, terminalAt }, terminal)).toEqual({
    taskId, startedAt: Date.parse(claimedAt), endedAt: Date.parse(terminalAt), durationMs: 2000,
  });
});

it('uses attempt timing when a run lacks reported duration and omits a decline before claim', () => {
  const decline = createEnvelope('task.decline', { code: 'reader_session_unavailable', reason: 'Session missing', retryable: false }, { taskId });
  const attempt = { claimedAt, terminalAt };
  expect(usageOfExecution(taskId, true, attempt, undefined)).toEqual({
    taskId, startedAt: Date.parse(claimedAt), endedAt: Date.parse(terminalAt), durationMs: 3000,
  });
  expect(usageOfExecution(taskId, false, { terminalAt }, decline)).toBeUndefined();
});

it('extracts total tokens per runtime semantics without double-counting cache', () => {
  // Pi: per-call steps (inputTokens already includes cacheRead + cacheWrite).
  const piTerminal = createEnvelope('task.complete', {
    executor: { id: 'pi' }, summary: 'ok', sessionRef: 's1',
    usage: {
      runtime: 'pi', clientVersion: '1.0.0', reportedAt: terminalAt, durationMs: 500,
      promptTokens: 200, completionTokens: 25, stepGranularity: 'step',
      steps: [
        { scope: 'root', inputTokens: 120, cachedInputTokens: 30, cacheWriteInputTokens: 0, outputTokens: 12, totalTokens: 132 },
        { scope: 'root', inputTokens: 200, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 25, totalTokens: 225 },
      ],
    },
  }, { taskId });
  expect(usageOfExecution(taskId, true, { claimedAt, terminalAt }, piTerminal)?.tokens).toBe(357);

  // Claude: inputTokens is uncached input; cache read & write are additive.
  expect(tokensOfTerminalUsage({
    runtime: 'claude', clientVersion: '1.0.0', reportedAt: terminalAt,
    promptTokens: 2, cachedInputTokens: 7, completionTokens: 24, stepGranularity: 'turn_aggregate',
    steps: [{ scope: 'root', inputTokens: 2, cachedInputTokens: 7, cacheWriteInputTokens: 35649, outputTokens: 24 }],
  })).toBe(35682);

  // Codex: inputTokens already includes cachedInputTokens; outputTokens includes reasoningTokens.
  expect(tokensOfTerminalUsage({
    runtime: 'codex', clientVersion: '1.0.0', reportedAt: terminalAt,
    promptTokens: 100, cachedInputTokens: 60, completionTokens: 20, reasoningTokens: 5, stepGranularity: 'turn_aggregate',
    steps: [{ scope: 'root', inputTokens: 100, cachedInputTokens: 60, outputTokens: 20, reasoningTokens: 5 }],
  })).toBe(120);

  // Fallback to top-level promptTokens + completionTokens when steps are absent.
  expect(tokensOfTerminalUsage({
    runtime: 'agy', clientVersion: '1.0.0', reportedAt: terminalAt,
    promptTokens: 80, completionTokens: 20,
  })).toBe(100);
});
