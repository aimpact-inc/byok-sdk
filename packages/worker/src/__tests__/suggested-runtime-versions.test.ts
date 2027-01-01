import { describe, expect, it } from 'vitest';
import { antigravityRuntime } from '@botiverse/oar/runtimes/antigravity';
import { dshRuntime } from '@botiverse/oar/runtimes/dsh';
import { MINIMUM_AGY_VERSION } from '../adapters/antigravity/agy-version.js';
import { MINIMUM_DSH_VERSION } from '../adapters/dsh/dsh-version.js';
import { compareBrainSemver } from '@byok-sdk/brain/internal';
import {
  SUGGESTED_BRAIN_VERSIONS_URL,
  type SuggestedBrainVersionsManifest,
  suggestedBrainVersions,
} from '../runtime/oar-suggested-versions.js';
import { checkSuggestedBrainVersion } from '../runtime/runtime-releases.js';

describe('suggested brain versions', () => {
  it('advises an installed version below the bundled floor', () => {
    const codex = suggestedBrainVersions.runtimes.codex!;
    expect(new URL(SUGGESTED_BRAIN_VERSIONS_URL).protocol).toBe('https:');
    expect(checkSuggestedBrainVersion('codex', 'codex-cli 0.165.0')).toEqual({
      brain: 'codex',
      installedVersion: '0.165.0',
      suggestedMinVersion: codex.version,
      reason: codex.reason,
    });
  });

  it('returns no advice at or above the floor', () => {
    const { version } = suggestedBrainVersions.runtimes.codex!;
    expect(checkSuggestedBrainVersion('codex', version)).toBeNull();
    expect(checkSuggestedBrainVersion('codex', 'codex-cli 1.0.0')).toBeNull();
  });

  it('returns no advice for an unknown brain', () => {
    expect(checkSuggestedBrainVersion('toString', '0.0.1')).toBeNull();
  });

  it('returns no advice for a missing or unreadable installed version', () => {
    expect(checkSuggestedBrainVersion('codex', undefined)).toBeNull();
    expect(checkSuggestedBrainVersion('codex', 'version unavailable')).toBeNull();
  });

  it('looks up Antigravity and returns advice under the SDK id agy', () => {
    const antigravity = { version: '1.6.0', reason: 'Model support' };
    const manifest: SuggestedBrainVersionsManifest = {
      schemaVersion: 1,
      updatedAt: '2026-11-26',
      runtimes: { antigravity },
    };
    expect(checkSuggestedBrainVersion('agy', 'agy 1.5.18', manifest)).toEqual({
      brain: 'agy',
      installedVersion: '1.5.18',
      suggestedMinVersion: antigravity.version,
      reason: antigravity.reason,
    });
    expect(checkSuggestedBrainVersion('antigravity', '1.5.18', manifest)).toBeNull();
  });
});

describe('SDK minimum versions', () => {
  // The other OAR brains declare no minVersion.
  it.each([
    ['agy', MINIMUM_AGY_VERSION, antigravityRuntime.minVersion],
    ['dsh', MINIMUM_DSH_VERSION, dshRuntime.minVersion],
  ])('are at or above the floor that OAR declares for %s', (_brain, minimum, floor) => {
    expect(compareBrainSemver(minimum, floor!)).toBeGreaterThanOrEqual(0);
  });
});
