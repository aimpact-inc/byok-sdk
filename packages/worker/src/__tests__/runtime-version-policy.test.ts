import { describe, expect, it } from 'vitest';
import { AGY_VERSION_POLICY, MINIMUM_AGY_VERSION } from '../adapters/antigravity/agy-version';
import { CLAUDE_VERSION_POLICY, MINIMUM_CLAUDE_VERSION } from '../adapters/claude/claude-version';
import { CODEX_VERSION_POLICY, MINIMUM_CODEX_VERSION } from '../adapters/codex/codex-version';
import { DSH_VERSION_POLICY, MINIMUM_DSH_VERSION } from '../adapters/dsh/dsh-version';
import { GROK_VERSION_POLICY, MINIMUM_GROK_VERSION } from '../adapters/grok/grok-version';
import { MINIMUM_OPENCODE_VERSION, OPENCODE_VERSION_POLICY } from '../adapters/opencode/opencode-version';
import { MINIMUM_PI_VERSION, PI_VERSION_POLICY } from '../adapters/pi/pi-version';
import {
  resolveBrainVersionPolicy,
  brainNativeVersionRefusal,
  brainVersionDetectionFields,
  brainVersionFloorRefusal,
} from '@byok-sdk/brain/internal';
import {
  InvalidBrainVersionPolicyError,
  brainVersionPolicyIssues,
  brainVersionVerdict,
} from '../../../brain/src/runtime-version-policy.js';
import type { BrainVersionPolicy } from '@byok-sdk/brain';
import { compareBrainSemver } from '@byok-sdk/brain/internal';

const policy = (overrides: Partial<BrainVersionPolicy> = {}): BrainVersionPolicy => ({
  minimumVersion: '1.0.0',
  ...overrides,
});

function resolutionIssues(run: () => BrainVersionPolicy | undefined) {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(InvalidBrainVersionPolicyError);
    return (error as InvalidBrainVersionPolicyError).issues;
  }
  throw new Error('expected the policy to be rejected');
}

describe('brain version policy evaluation (#2772)', () => {
  it('orders unbounded SemVer identifiers and ignores build metadata', () => {
    expect(compareBrainSemver('v1.0.0+one', '1.0.0+two')).toBe(0);
    expect(compareBrainSemver('9007199254740993.0.0', '9007199254740992.0.0')).toBeGreaterThan(0);
    expect(compareBrainSemver('1.0.0-rc.10', '1.0.0-rc.2')).toBeGreaterThan(0);
    expect(compareBrainSemver('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0);
    expect(compareBrainSemver('1.0.0-rc', '1.0.0-rc.1')).toBeLessThan(0);
    expect(compareBrainSemver('1.0.0-01', '1.0.0')).toBeNull();
  });
  it('accepts >= minimumVersion, blocks below minimum, unreadable tokens, and Host exact/prefix block specs', () => {
    const value = policy({
      minimumVersion: '1.0.0',
      block: [
        { kind: 'exact', version: '2.0.0' },
        { kind: 'prefix', prefix: '1.16.' },
      ],
    });
    expect(brainVersionVerdict(value, '1.0.0')).toEqual({ state: 'allow', minimumVersion: '1.0.0' });
    expect(brainVersionVerdict(value, '1.5.0')).toEqual({ state: 'allow', minimumVersion: '1.0.0' });
    // The component boundary is why "1.16." must not match "1.160.0".
    expect(brainVersionVerdict(value, '1.160.0')).toEqual({ state: 'allow', minimumVersion: '1.0.0' });
    expect(brainVersionVerdict(value, '2.0.0')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '2.0.0' });
    expect(brainVersionVerdict(value, '1.16.0')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '1.16.' });
    expect(brainVersionVerdict(value, '1.16.1')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '1.16.' });
    expect(brainVersionVerdict(value, '0.9.9')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '<1.0.0' });
    expect(brainVersionVerdict(value, '1.0.0-rc.1')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '<1.0.0' });
    expect(brainVersionVerdict(value, 'dev-build')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: 'unreadable' });
  });

  it('orders Host block ahead of minimumVersion comparison and omits a verdict without a token or policy', () => {
    const value = policy({
      minimumVersion: '1.0.0',
      block: [{ kind: 'exact', version: '0.9.0' }],
    });
    expect(brainVersionVerdict(value, '0.9.0')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '0.9.0' });
    expect(brainVersionVerdict(policy(), undefined)).toBeUndefined();
    expect(brainVersionVerdict(undefined, '1.0.0')).toBeUndefined();
  });

  it('refuses readable versions below minimumVersion via brainVersionFloorRefusal and leaves unreadable tokens for verdict', () => {
    const value = policy({ minimumVersion: '1.5.22' });
    expect(brainVersionFloorRefusal(value, '1.5.21')).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { installedVersion: '1.5.21', requiredVersion: '1.5.22' },
    });
    expect(brainVersionFloorRefusal(value, '1.5.22')).toBeUndefined();
    expect(brainVersionFloorRefusal(value, '1.6.0')).toBeUndefined();
    expect(brainVersionFloorRefusal(value, 'not-a-semver')).toBeUndefined();
    expect(brainVersionFloorRefusal(undefined, '0.1.0')).toBeUndefined();
  });

  it('keeps the SDK minimum as the required floor when wrapping a lower OAR native refusal', () => {
    expect(brainNativeVersionRefusal(policy({ minimumVersion: '1.5.22' }), { installedVersion: '1.4.9', requiredVersion: '1.5.0' })).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { installedVersion: '1.4.9', requiredVersion: '1.5.22' },
    });
    expect(brainNativeVersionRefusal(policy({ minimumVersion: '1.4.0' }), { installedVersion: '1.4.9', requiredVersion: '1.5.0' })).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { installedVersion: '1.4.9', requiredVersion: '1.5.0' },
    });
    expect(brainNativeVersionRefusal(policy({ minimumVersion: '1.5.22' }), { requiredVersion: '1.5.0' })).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { requiredVersion: '1.5.22' },
    });
  });

  it('rejects invalid minimumVersion, unknown legacy fields, boundary-less prefixes, and duplicate block specs', () => {
    const badMinimum = brainVersionPolicyIssues({ minimumVersion: 'not-semver' }, { path: 'versionPolicy', hostLayer: true });
    expect(badMinimum).toEqual([expect.objectContaining({ reason: 'invalid_minimum_version', path: 'versionPolicy.minimumVersion' })]);
    const legacyFields = brainVersionPolicyIssues({ minimumVersion: '1.0.0', unqualified: 'warn' }, { path: 'versionPolicy', hostLayer: true });
    expect(legacyFields).toEqual([expect.objectContaining({ reason: 'invalid_policy', path: 'versionPolicy.unqualified' })]);
    const noBoundary = brainVersionPolicyIssues(policy({ block: [{ kind: 'prefix', prefix: '0.16' }] }), { path: 'versionPolicy', hostLayer: true });
    expect(noBoundary).toEqual([expect.objectContaining({ reason: 'invalid_spec', path: 'versionPolicy.block[0].prefix' })]);
    const duplicate = brainVersionPolicyIssues(policy({
      block: [{ kind: 'exact', version: '9.9.9' }, { kind: 'exact', version: '9.9.9' }],
    }), { path: 'versionPolicy', hostLayer: true });
    expect(duplicate).toEqual([expect.objectContaining({ reason: 'duplicate_spec', path: 'versionPolicy.block[1]' })]);
    expect(brainVersionPolicyIssues(policy({ block: [{ kind: 'prefix', prefix: '0.' }] }), { path: 'versionPolicy', hostLayer: true })).toEqual([]);
  });
});

describe('resolveBrainVersionPolicy (#1103 O5, #2772)', () => {
  const descriptor = policy({ minimumVersion: '1.0.0' });
  const adapterOption = policy({ minimumVersion: '2.0.0', block: [{ kind: 'exact', version: '2.0.1' }] });

  it('picks the Host policy over the descriptor and never merges fields', () => {
    const resolved = resolveBrainVersionPolicy(descriptor, adapterOption);
    expect(resolved).toEqual(adapterOption);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved!.block)).toBe(true);
  });

  it('falls through to the descriptor wholesale', () => {
    expect(resolveBrainVersionPolicy(descriptor, undefined)).toEqual(descriptor);
    expect(resolveBrainVersionPolicy(undefined, undefined)).toBeUndefined();
  });

  it('freezes a copy, not the caller object', () => {
    const source = policy({ block: [{ kind: 'exact', version: '1.0.1' }] });
    const resolved = resolveBrainVersionPolicy(undefined, source);
    expect(resolved).not.toBe(source);
    expect(resolved!.block).not.toBe(source.block);
    expect(resolved).toEqual(source);
  });

  it('rejects a descriptor block (block_requires_host)', () => {
    const issues = resolutionIssues(() => resolveBrainVersionPolicy(policy({ block: [{ kind: 'exact', version: '1.0.1' }] }), undefined));
    expect(issues).toEqual([expect.objectContaining({ reason: 'block_requires_host' })]);
  });

  it('validates the Host policy as a Host layer', () => {
    const issues = resolutionIssues(() => resolveBrainVersionPolicy(
      policy(),
      policy({ block: [{ kind: 'prefix', prefix: '0.16' }] }),
    ));
    expect(issues).toEqual([expect.objectContaining({ reason: 'invalid_spec', path: 'adapterOption.versionPolicy.block[0].prefix' })]);
  });
});

describe('default policies accept >= minimum and block < minimum (#2772)', () => {
  it.each([
    ['agy', AGY_VERSION_POLICY, MINIMUM_AGY_VERSION, '1.6.1', '1.5.21'],
    ['claude', CLAUDE_VERSION_POLICY, MINIMUM_CLAUDE_VERSION, '2.1.400', '2.1.335'],
    ['codex', CODEX_VERSION_POLICY, MINIMUM_CODEX_VERSION, '0.180.0', '0.174.0'],
    ['dsh', DSH_VERSION_POLICY, MINIMUM_DSH_VERSION, '0.2.2', '0.2.1-rc.5'],
    ['grok', GROK_VERSION_POLICY, MINIMUM_GROK_VERSION, '1.0.113', '1.0.111'],
    ['opencode', OPENCODE_VERSION_POLICY, MINIMUM_OPENCODE_VERSION, '2.4.0', '1.19.4'],
    ['pi', PI_VERSION_POLICY, MINIMUM_PI_VERSION, '9.9.9', '0.1.0'],
  ] as const)('%s: minimum %s allows %s and blocks %s', (_id, value, minimum, newer, older) => {
    expect(value.minimumVersion).toBe(minimum);
    expect(brainVersionVerdict(value, minimum)).toEqual({ state: 'allow', minimumVersion: minimum });
    expect(brainVersionVerdict(value, newer)).toEqual({ state: 'allow', minimumVersion: minimum });
    expect(brainVersionDetectionFields(value, older)).toEqual({
      versionVerdict: { state: 'block', minimumVersion: minimum, matched: `<${minimum}` },
    });
  });
});
