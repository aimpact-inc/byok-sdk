import type { BrainUnavailableCause } from '@byok-sdk/wire';
import { BRAIN_UNAVAILABLE_CAUSES } from '../../../wire/src/protocol-values.js';
import { describe, expect, it } from 'vitest';
import { brainUnavailableForDetection, brainUnavailableRetryable } from '../runtime-unavailable';
import type { BrainDetectResult } from '../types';

type DetectionFailure = Exclude<BrainDetectResult, { kind: 'available' }>;

const DETECTION_CASES: readonly {
  readonly result: DetectionFailure;
  readonly cause: BrainUnavailableCause;
}[] = [
  { result: { kind: 'not-found' }, cause: 'not_installed' },
  { result: { kind: 'not-executable' }, cause: 'not_executable' },
  { result: { kind: 'timeout' }, cause: 'probe_timeout' },
  { result: { kind: 'probe-failed' }, cause: 'probe_failed' },
  { result: { kind: 'refused', reason: 'app_server_unavailable' }, cause: 'app_server_unavailable' },
  { result: { kind: 'refused', reason: 'acp_unavailable' }, cause: 'acp_unavailable' },
  { result: { kind: 'refused', reason: 'platform_unsupported' }, cause: 'platform_unsupported' },
  { result: { kind: 'refused', reason: 'agent_user_context_unavailable' }, cause: 'agent_user_context_unavailable' },
];

/** #1103 §3.3: one boolean per cause, kept deliberately in this test so a new cause must decide. */
const RETRYABLE: Record<BrainUnavailableCause, boolean> = {
  not_installed: true,
  not_executable: true,
  probe_timeout: true,
  probe_failed: true,
  app_server_unavailable: true,
  acp_unavailable: true,
  platform_unsupported: true,
  environment_unavailable: false,
  version_blocked: false,
  brain_not_configured: false,
  brain_not_allowed: false,
  none_available: true,
  agent_user_context_unavailable: true,
  needs_user_consent: false,
};

describe('brain_unavailable cause mapping (#1103 B2a)', () => {
  it.each(DETECTION_CASES.map(({ result, cause }) => [result, cause] as const))('maps %j to %s', (result, cause) => {
    expect(brainUnavailableForDetection(result)).toEqual({ cause });
  });

  it('keeps the login-shell capture code on environment_unavailable', () => {
    expect(brainUnavailableForDetection({
      kind: 'refused', reason: 'brain_environment_unavailable', code: 'shell-exit-nonzero',
    })).toEqual({ cause: 'environment_unavailable', code: 'shell-exit-nonzero' });
  });

  it('has one retryable default for every append-only cause', () => {
    expect(Object.keys(RETRYABLE).sort()).toEqual([...BRAIN_UNAVAILABLE_CAUSES].sort());
    for (const cause of BRAIN_UNAVAILABLE_CAUSES) {
      expect(brainUnavailableRetryable(cause), cause).toBe(RETRYABLE[cause]);
    }
  });

  it('keeps version_blocked and needs_user_consent non-retryable', () => {
    expect(brainUnavailableRetryable('version_blocked')).toBe(false);
    expect(brainUnavailableRetryable('needs_user_consent')).toBe(false);
  });
});
