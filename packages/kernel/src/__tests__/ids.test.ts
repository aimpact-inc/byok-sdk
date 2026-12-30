import { describe, expect, it } from 'vitest';
import { deserializeRun, serializeRun, submitRun } from '../run';
import { type AttemptId, type Lane, agentId, attemptId, digest, executor, installationId, lane, runId } from '../ids';

describe('IDs', () => {
  // The limits of `byok_kernel::ids`: bytes, but UTF-16 code units for an installation.
  it.each([
    ['RunId', runId, '\u00e9'.repeat(240), 'a'],
    ['AgentId', agentId, '\u00e9'.repeat(80), 'a'],
    ['Executor', executor, '\u00e9'.repeat(64), 'a'],
    ['Lane', lane, '\u00e9'.repeat(64), 'a'],
    ['Digest', digest, `sha256:${'a'.repeat(64)}`, 'a'],
    ['InstallationId', installationId, '\u00e9'.repeat(64), 'a'],
  ] as const)('%s takes its longest value and refuses one more', (_, make, longest, more) => {
    expect(make(longest)).toBe(longest);
    expect(() => make(longest + more)).toThrow(expect.objectContaining({ code: 'id_invalid' }));
  });

  it('refuses an empty value and a NUL byte, and does not limit an AttemptId', () => {
    for (const make of [runId, attemptId, installationId, agentId, executor, lane, digest]) {
      expect(() => make('')).toThrow(expect.objectContaining({ code: 'id_invalid' }));
      expect(() => make('a\0b')).toThrow(expect.objectContaining({ code: 'id_invalid' }));
    }
    expect(attemptId('a'.repeat(10_000))).toHaveLength(10_000);
  });

  it('loads a stored run whose lane is longer than the limit', () => {
    const submitted = submitRun({
      id: runId('run-1'), installation: installationId('device-1'), agent: agentId('agent-1'),
      home: { access: 'reader', lane: 'a'.repeat(129) as Lane }, wait: 1_000n, retry: { delays: [], failures: false },
    }, { holder: null, last: 0n }, 1n);
    if (submitted.decision !== 'commit') throw new Error('the run was refused');
    const run = submitted.change.runs[0]!;
    expect(deserializeRun(serializeRun(run))).toEqual(run);
  });

  it('does not take one ID in the place of another', () => {
    // @ts-expect-error a RunId is no AttemptId
    const wrong: AttemptId = runId('run-1');
    // @ts-expect-error a string is no AttemptId
    const unchecked: AttemptId = 'run-1.1';
    expect([wrong, unchecked]).toEqual(['run-1', 'run-1.1']);
  });
});
