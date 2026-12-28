import { describe, expect, it } from 'vitest';
import { type AttemptId, agentId, attemptId, executor, installationId, lane, runId } from '../ids';

describe('IDs', () => {
  // The limits of `byok_kernel::ids`: bytes, but UTF-16 code units for an installation.
  it.each([
    ['RunId', runId, '\u00e9'.repeat(240), 'a'],
    ['AgentId', agentId, '\u00e9'.repeat(80), 'a'],
    ['Executor', executor, '\u00e9'.repeat(64), 'a'],
    ['Lane', lane, '\u00e9'.repeat(64), 'a'],
    ['InstallationId', installationId, '\u00e9'.repeat(64), 'a'],
  ] as const)('%s takes its longest value and refuses one more', (_, make, longest, more) => {
    expect(make(longest)).toBe(longest);
    expect(() => make(longest + more)).toThrow(expect.objectContaining({ code: 'id_invalid' }));
  });

  it('refuses an empty value and a NUL byte, and does not limit an AttemptId', () => {
    for (const make of [runId, attemptId, installationId, agentId, executor, lane]) {
      expect(() => make('')).toThrow(expect.objectContaining({ code: 'id_invalid' }));
      expect(() => make('a\0b')).toThrow(expect.objectContaining({ code: 'id_invalid' }));
    }
    expect(attemptId('a'.repeat(10_000))).toHaveLength(10_000);
  });

  it('does not take one ID in the place of another', () => {
    // @ts-expect-error a RunId is no AttemptId
    const wrong: AttemptId = runId('run-1');
    // @ts-expect-error a string is no AttemptId
    const unchecked: AttemptId = 'run-1.1';
    expect([wrong, unchecked]).toEqual(['run-1', 'run-1.1']);
  });
});
