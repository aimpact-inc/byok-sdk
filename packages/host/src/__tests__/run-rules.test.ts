import { runRunRulesConformance } from '@byok-sdk/conformance';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEEP,
  type Run,
  type Submission,
  agentId,
  digest,
  forgetRun,
  installationId,
  keep,
  lane,
  runConclusion,
  runId,
  runQueueKey,
  runWake,
  submitRun,
} from '@byok-sdk/kernel';
import {
  decideRun,
  reportRun,
  runAttemptId,
  runAttemptIds,
  runQueuedAt,
} from '@byok-sdk/kernel/internal';
import { DEFAULT_RUN_RETRY, MAX_RUN_TIME } from '@byok-sdk/kernel/run';

runRunRulesConformance(
  'kernel',
  {
    submit: submitRun,
    decide: decideRun,
    report: reportRun,
    wake: runWake,
    forget: (run, content, keepMs, now) => forgetRun(run as Run, digest(content), keep(keepMs), now),
  },
  console.info,
);

describe('run-decide helpers and domain bounds', () => {
  const baseSubmission: Submission = {
    id: runId('run-1'),
    installation: installationId('installation-1'),
    agent: agentId('agent-1'),
    home: { access: 'reader', lane: lane('lane-a') },
    wait: 1000n,
    retry: DEFAULT_RUN_RETRY,
  };

  it('derives queue key, attempt IDs, conclusion, and queued position faithfully', () => {
    expect(runQueueKey(baseSubmission)).toEqual({
      installation: 'installation-1',
      agent: 'agent-1',
      home: { access: 'reader', lane: 'lane-a' },
    });

    const queued: Run = {
      submission: baseSubmission,
      submitted: 10n,
      position: 7n,
      attempts: 0,
      phase: { phase: 'queued' },
      ended: null,
      forgotten: null,
    };
    expect(runQueuedAt(queued)).toBe(7n);
    expect(runAttemptId(queued)).toBeNull();
    expect(runAttemptIds(queued)).toEqual([]);
    expect(runConclusion(queued)).toBeNull();

    const offered: Run = { ...queued, attempts: 2, phase: { phase: 'offered' } };
    expect(runQueuedAt(offered)).toBeNull();
    expect(runAttemptId(offered)).toBe('run-1.2');
    expect(runAttemptIds(offered)).toEqual(['run-1.1', 'run-1.2']);

    const ended: Run = {
      ...offered,
      phase: { phase: 'ended', conclusion: { kind: 'completed', result: digest('digest-a') } },
      ended: 50n,
    };
    expect(runAttemptId(ended)).toBeNull();
    expect(runConclusion(ended)).toEqual({ kind: 'completed', result: 'digest-a' });
  });

  it('fails closed on invalid Keep or u64 bounds', () => {
    const submitted = submitRun(baseSubmission, { holder: null, last: 0n }, 10n);
    expect(submitted.decision).toBe('commit');
    if (submitted.decision !== 'commit') return;
    const ended: Run = { ...submitted.change.runs[0]!, phase: { phase: 'ended', conclusion: { kind: 'expired' } }, ended: 20n };
    expect(() => keep(DEFAULT_KEEP - 1n)).toThrow(RangeError);
    expect(() => forgetRun(ended, digest('digest-a'), DEFAULT_KEEP, -1n)).toThrow(RangeError);
    expect(() => submitRun(baseSubmission, { holder: null, last: 0n }, -1n)).toThrow(RangeError);
    expect(submitRun({ ...baseSubmission, wait: MAX_RUN_TIME }, { holder: null, last: 0n }, 0n).decision).toBe('commit');
    expect(submitRun({ ...baseSubmission, wait: MAX_RUN_TIME }, { holder: null, last: 0n }, 1n)).toEqual({
      decision: 'refuse',
      refusal: 'WaitTooLong',
    });
  });
});
