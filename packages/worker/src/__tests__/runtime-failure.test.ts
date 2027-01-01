import { describe, expect, it } from 'vitest';
import {
  BrainExecutionFailure,
  isBrainExecutionFailure,
  projectBrainBoundaryFailure,
} from '@byok-sdk/brain/internal';
import {
  BRAIN_ADAPTER_CONTRACT_VIOLATION_REASON,
  projectBrainExecutionFailure,
} from '../../../brain/src/runtime-failure.js';
import type { BrainFailurePhase } from '@byok-sdk/brain/internal';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { oarStartClassifier, brainStartFailure } from '../adapters/runtime-start-failure';
import {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from '@botiverse/oar/browser';

const teardownIsNotExecutionPhase = (): BrainFailurePhase => {
  // @ts-expect-error teardown evidence belongs to Sprint Row 3, not the execution failure union.
  return 'teardown';
};
void teardownIsNotExecutionPhase;

describe('BrainExecutionFailure', () => {
  it('projects the explicit retry disposition without inferring from reason text', () => {
    const failure = new BrainExecutionFailure({
      phase: 'run',
      retry: 'non-retryable',
      reason: 'temporary network words are diagnostic text only',
    });

    expect(isBrainExecutionFailure(failure)).toBe(true);
    expect(projectBrainExecutionFailure(failure)).toEqual({
      reason: 'temporary network words are diagnostic text only',
      retryable: false,
      failure: { class: 'unknown' },
    });
  });

  it('fails closed for a bare throw without copying or parsing its message', () => {
    const projection = projectBrainBoundaryFailure(new Error('spawn ENOENT retry me'), 'start');
    expect(projection).toEqual({
      reason: BRAIN_ADAPTER_CONTRACT_VIOLATION_REASON.start,
      retryable: false,
      failure: { class: 'unknown' },
      contractViolation: true,
    });
  });

  it('fails closed when a typed failure crosses the wrong lifecycle phase', () => {
    const failure = new BrainExecutionFailure({
      phase: 'start',
      retry: 'retryable',
      reason: 'start transport unavailable',
    });
    expect(projectBrainBoundaryFailure(failure, 'run')).toEqual({
      reason: BRAIN_ADAPTER_CONTRACT_VIOLATION_REASON.run,
      retryable: false,
      failure: { class: 'unknown' },
      contractViolation: true,
    });
  });

  it('rejects invalid JavaScript construction and freezes valid failure authority', () => {
    expect(() => new BrainExecutionFailure({
      phase: 'run',
      retry: 'sometimes' as never,
      reason: 'invalid retry disposition',
    })).toThrow(/invalid BrainExecutionFailure input/);

    const failure = new BrainExecutionFailure({
      phase: 'start',
      retry: 'non-retryable',
      reason: 'manifest mismatch',
    });
    expect(Object.isFrozen(failure)).toBe(true);
  });

  it('carries a brain failure class verbatim and rejects one the wire would refuse (#869)', () => {
    const base = { phase: 'run', retry: 'non-retryable', reason: 'quota' } as const;
    const quota = new BrainExecutionFailure({ ...base, failure: { class: 'quota', resetsAt: '2026-10-24T05:00:00.000Z' } });
    expect(projectBrainExecutionFailure(quota).failure).toEqual({ class: 'quota', resetsAt: '2026-10-24T05:00:00.000Z' });
    expect(Object.isFrozen(quota.failure)).toBe(true);
    expect(isBrainExecutionFailure(quota)).toBe(true);
    expect(projectBrainBoundaryFailure(new BrainExecutionFailure({ ...base, failure: { class: 'auth' } }), 'run').failure).toEqual({ class: 'auth' });

    for (const failure of [
      { class: 'logged_out' },
      { class: 'rate_limited', resetsAt: '2026-10-24T05:00:00.000Z' },
      { class: 'quota', resetsAt: '2026-10-24T05:00:00Z' },
      { class: 'quota', resetsAt: 'tomorrow' },
      { class: 'quota', resetsAt: '+055840-11-08T22:13:20.000Z' },
      { class: 'quota', resetsAt: '-000001-01-01T00:00:00.000Z' },
      { class: 'auth', scope: 'account' },
      { class: 'quota', scope: 'opus' },
      { class: 'unknown', status: 401 },
    ]) {
      expect(() => new BrainExecutionFailure({ ...base, failure: failure as never }), JSON.stringify(failure)).toThrow(/invalid BrainExecutionFailure input/);
    }
  });

  it('statically guards TaskRunner against message parsing and catch-all retry defaults', async () => {
    // TaskRunner's member bodies live in daemon/task-runner/ beside the class (#926).
    const moduleDir = fileURLToPath(new URL('../../../device/src/daemon/task-runner/', import.meta.url));
    const modules = (await fs.readdir(moduleDir)).filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.includes('.test.')).sort();
    const source = [
      await fs.readFile(fileURLToPath(new URL('../../../device/src/daemon/task-runner.ts', import.meta.url)), 'utf8'),
      ...(await Promise.all(modules.map((name) => fs.readFile(`${moduleDir}${name}`, 'utf8')))),
    ].join('\n');
    expect(source).not.toContain('brain error: ${errorMessage(err)}');
    expect(source).not.toContain('adapter failed to start: ${errorMessage(err)}');
    expect(source).not.toMatch(/catch\s*\([^)]*\)\s*\{[^}]*brain[^}]*retryable\s*:\s*true/s);
    expect(source).toContain("projectBrainBoundaryFailure(err, 'start')");
    expect(source).toContain("projectBrainBoundaryFailure(err, 'run')");
    // TaskRunner and daemon modules use explicit typed TaskRunnerContext instead of private bracket indexing.
    const daemonDir = fileURLToPath(new URL('../../../device/src/daemon/', import.meta.url));
    const walkTs = async (dir: string): Promise<string[]> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = `${dir}${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') files.push(...await walkTs(`${full}/`));
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && !entry.name.includes('.test.')) {
          files.push(full);
        }
      }
      return files;
    };
    const daemonFiles = await walkTs(daemonDir);
    const bracketMatches: string[] = [];
    for (const file of daemonFiles) {
      const content = await fs.readFile(file, 'utf8');
      if (/\b(?:this|runner)\[['"]/.test(content)) bracketMatches.push(file);
    }
    expect(bracketMatches).toEqual([]);
  });
});

describe('brain start failures', () => {
  const classify = oarStartClassifier({ SessionNotFoundError, SessionUnavailableError, UnsupportedOptionError, ModelConfirmationError, RuntimeFailureError });
  const details = { method: 'resume', native: {} };
  const typed = new BrainExecutionFailure({ phase: 'run', retry: 'retryable', reason: 'typed', failure: { class: 'quota' } });
  it.each([
    [typed, 'retryable', 'quota', 'typed'],
    [new SessionNotFoundError('id', 'missing', details), 'non-retryable', 'unknown', 'missing'],
    [new SessionUnavailableError('id', 'archived', { ...details, reason: 'archived' }), 'non-retryable', 'unknown', 'archived'],
    [new SessionUnavailableError('id', 'in use', { ...details, reason: 'in_use' }), 'retryable', 'unknown', 'in use'],
    [new UnsupportedOptionError('model', 'unsupported'), 'non-retryable', 'unknown', 'unsupported'],
    [new UnsupportedOptionError('effort', 'effort refused'), 'non-retryable', 'invalid_request', 'effort refused'],
    [new UnsupportedOptionError('serviceTier', 'tier refused'), 'non-retryable', 'invalid_request', 'tier refused'],
    [new UnsupportedOptionError('serviceTierFallback', 'fallback refused'), 'non-retryable', 'invalid_request', 'fallback refused'],
    // OAR's ResumeCwdError is this shape and is not public; dsh and OpenCode adapter tests reach the real class.
    [Object.assign(new UnsupportedOptionError('cwd', 'session s lives in /Users/a/repo and this brain resumes it only there; the resume names /Users/a/run'), { reason: 'other_cwd' }),
      'non-retryable', 'invalid_request', 'the session was saved in a different directory and this brain resumes it only there'],
    [Object.assign(new UnsupportedOptionError('cwd', 'could not verify the saved directory of session s'), { reason: 'not_listed' }),
      'non-retryable', 'unknown', 'could not verify the saved directory of session s'],
    [new ModelConfirmationError('kept', { requested: 'a', reported: 'b' }), 'non-retryable', 'model_unavailable', 'model_rejected'],
    [new RuntimeFailureError('auth', 'login'), 'non-retryable', 'auth', 'login'],
    [new RuntimeFailureError('runtime_exited', 'worker exited'), 'retryable', 'brain_exited', 'worker exited'],
    [new Error('exit'), 'retryable', 'brain_exited', 'exit'],
  ])('classifies %s', (error, retry, failureClass, message) => {
    const result = brainStartFailure(error, { classify, exitedOnItsOwn: true, brain: 'codex' });
    expect(result).toMatchObject({ phase: 'start', retry, failure: { class: failureClass }, message, cause: error });
    expect(projectBrainBoundaryFailure(result, 'start').retryable).toBe(retry === 'retryable');
  });
  it('uses the brain name for non-error throws and unknown for a live process', () => {
    expect(brainStartFailure(null, { classify, exitedOnItsOwn: false, brain: 'grok' })).toMatchObject({ message: 'grok open failed', failure: { class: 'unknown' }, cause: null });
  });

  it('classifies an agy ModelConfirmationError as non-retryable model_unavailable', () => {
    const refusal = new ModelConfirmationError('unknown model', { requested: 'claude-opus', reported: 'gemini-3-pro' });
    const after = brainStartFailure(refusal, { classify, exitedOnItsOwn: false, brain: 'agy' });
    expect(after).toMatchObject({ phase: 'start', retry: 'non-retryable', failure: { class: 'model_unavailable' }, message: 'model_rejected' });
  });
});
