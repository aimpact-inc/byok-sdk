import { describe, expect, it } from 'vitest';
import { AGY_VERSION_POLICY, MINIMUM_AGY_VERSION } from '../adapters/antigravity/agy-version';
import { CLAUDE_VERSION_POLICY, MINIMUM_CLAUDE_VERSION } from '../adapters/claude/claude-version';
import { CODEX_VERSION_POLICY, MINIMUM_CODEX_VERSION } from '../adapters/codex/codex-version';
import { DSH_VERSION_POLICY, MINIMUM_DSH_VERSION } from '../adapters/dsh/dsh-version';
import { GROK_VERSION_POLICY, MINIMUM_GROK_VERSION } from '../adapters/grok/grok-version';
import { MINIMUM_OPENCODE_VERSION, OPENCODE_VERSION_POLICY } from '../adapters/opencode/opencode-version';
import { MINIMUM_PI_VERSION, PI_VERSION_POLICY } from '../adapters/pi/pi-version';
import {
  InvalidRuntimeVersionPolicyError,
  resolveRuntimeVersionPolicy,
  runtimeNativeVersionRefusal,
  runtimeVersionDetectionFields,
  runtimeVersionFloorRefusal,
  runtimeVersionPolicyIssues,
  runtimeVersionVerdict,
} from '../runtime-version-policy';
import type { RuntimeVersionPolicy } from '../types';
import { compareRuntimeSemver } from '../runtime/compare-runtime-semver.js';

const policy = (overrides: Partial<RuntimeVersionPolicy> = {}): RuntimeVersionPolicy => ({
  minimumVersion: '1.0.0',
  ...overrides,
});

function resolutionIssues(run: () => RuntimeVersionPolicy | undefined) {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(InvalidRuntimeVersionPolicyError);
    return (error as InvalidRuntimeVersionPolicyError).issues;
  }
  throw new Error('expected the policy to be rejected');
}

describe('runtime version policy evaluation (#2772)', () => {
  it('orders unbounded SemVer identifiers and ignores build metadata', () => {
    expect(compareRuntimeSemver('v1.0.0+one', '1.0.0+two')).toBe(0);
    expect(compareRuntimeSemver('9007199254740993.0.0', '9007199254740992.0.0')).toBeGreaterThan(0);
    expect(compareRuntimeSemver('1.0.0-rc.10', '1.0.0-rc.2')).toBeGreaterThan(0);
    expect(compareRuntimeSemver('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0);
    expect(compareRuntimeSemver('1.0.0-rc', '1.0.0-rc.1')).toBeLessThan(0);
    expect(compareRuntimeSemver('1.0.0-01', '1.0.0')).toBeNull();
  });
  it('accepts >= minimumVersion, blocks below minimum, unreadable tokens, and Host exact/prefix block specs', () => {
    const value = policy({
      minimumVersion: '1.0.0',
      block: [
        { kind: 'exact', version: '2.0.0' },
        { kind: 'prefix', prefix: '1.16.' },
      ],
    });
    expect(runtimeVersionVerdict(value, '1.0.0')).toEqual({ state: 'allow', minimumVersion: '1.0.0' });
    expect(runtimeVersionVerdict(value, '1.5.0')).toEqual({ state: 'allow', minimumVersion: '1.0.0' });
    // The component boundary is why "1.16." must not match "1.160.0".
    expect(runtimeVersionVerdict(value, '1.160.0')).toEqual({ state: 'allow', minimumVersion: '1.0.0' });
    expect(runtimeVersionVerdict(value, '2.0.0')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '2.0.0' });
    expect(runtimeVersionVerdict(value, '1.16.0')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '1.16.' });
    expect(runtimeVersionVerdict(value, '1.16.1')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '1.16.' });
    expect(runtimeVersionVerdict(value, '0.9.9')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '<1.0.0' });
    expect(runtimeVersionVerdict(value, '1.0.0-rc.1')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '<1.0.0' });
    expect(runtimeVersionVerdict(value, 'dev-build')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: 'unreadable' });
  });

  it('orders Host block ahead of minimumVersion comparison and omits a verdict without a token or policy', () => {
    const value = policy({
      minimumVersion: '1.0.0',
      block: [{ kind: 'exact', version: '0.9.0' }],
    });
    expect(runtimeVersionVerdict(value, '0.9.0')).toEqual({ state: 'block', minimumVersion: '1.0.0', matched: '0.9.0' });
    expect(runtimeVersionVerdict(policy(), undefined)).toBeUndefined();
    expect(runtimeVersionVerdict(undefined, '1.0.0')).toBeUndefined();
  });

  it('refuses readable versions below minimumVersion via runtimeVersionFloorRefusal and leaves unreadable tokens for verdict', () => {
    const value = policy({ minimumVersion: '1.5.22' });
    expect(runtimeVersionFloorRefusal(value, '1.5.21')).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { installedVersion: '1.5.21', requiredVersion: '1.5.22' },
    });
    expect(runtimeVersionFloorRefusal(value, '1.5.22')).toBeUndefined();
    expect(runtimeVersionFloorRefusal(value, '1.6.0')).toBeUndefined();
    expect(runtimeVersionFloorRefusal(value, 'not-a-semver')).toBeUndefined();
    expect(runtimeVersionFloorRefusal(undefined, '0.1.0')).toBeUndefined();
  });

  it('keeps the SDK minimum as the required floor when wrapping a lower OAR native refusal', () => {
    expect(runtimeNativeVersionRefusal(policy({ minimumVersion: '1.5.22' }), { installedVersion: '1.4.9', requiredVersion: '1.5.0' })).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { installedVersion: '1.4.9', requiredVersion: '1.5.22' },
    });
    expect(runtimeNativeVersionRefusal(policy({ minimumVersion: '1.4.0' }), { installedVersion: '1.4.9', requiredVersion: '1.5.0' })).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { installedVersion: '1.4.9', requiredVersion: '1.5.0' },
    });
    expect(runtimeNativeVersionRefusal(policy({ minimumVersion: '1.5.22' }), { requiredVersion: '1.5.0' })).toEqual({
      kind: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { requiredVersion: '1.5.22' },
    });
  });

  it('orders a Cursor CalVer minimum by date, with zero-padded components and same-day builds meeting it', () => {
    const cursor: RuntimeVersionPolicy = { minimumVersion: '2026.09.08-9a7762b' };
    expect(runtimeVersionPolicyIssues(cursor, { path: 'versionPolicy', hostLayer: true })).toEqual([]);
    expect(runtimeVersionVerdict(cursor, '2026.11.02-e9042b2')).toEqual({ state: 'allow', minimumVersion: cursor.minimumVersion });
    expect(runtimeVersionVerdict(cursor, '2026.09.08-0123abc')).toEqual({ state: 'allow', minimumVersion: cursor.minimumVersion });
    expect(runtimeVersionVerdict(cursor, '2026.08.30-e9042b2')).toEqual({ state: 'block', minimumVersion: cursor.minimumVersion, matched: '<2026.09.08-9a7762b' });
    expect(runtimeVersionFloorRefusal(cursor, '2026.08.30-e9042b2')).toEqual({
      kind: 'refused', reason: 'version_unsupported', unsupportedVersion: { installedVersion: '2026.08.30-e9042b2', requiredVersion: cursor.minimumVersion },
    });
  });

  it('rejects invalid minimumVersion, unknown legacy fields, boundary-less prefixes, and duplicate block specs', () => {
    const badMinimum = runtimeVersionPolicyIssues({ minimumVersion: 'not-semver' }, { path: 'versionPolicy', hostLayer: true });
    expect(badMinimum).toEqual([expect.objectContaining({ reason: 'invalid_minimum_version', path: 'versionPolicy.minimumVersion' })]);
    const legacyFields = runtimeVersionPolicyIssues({ minimumVersion: '1.0.0', unqualified: 'warn' }, { path: 'versionPolicy', hostLayer: true });
    expect(legacyFields).toEqual([expect.objectContaining({ reason: 'invalid_policy', path: 'versionPolicy.unqualified' })]);
    const noBoundary = runtimeVersionPolicyIssues(policy({ block: [{ kind: 'prefix', prefix: '0.16' }] }), { path: 'versionPolicy', hostLayer: true });
    expect(noBoundary).toEqual([expect.objectContaining({ reason: 'invalid_spec', path: 'versionPolicy.block[0].prefix' })]);
    const duplicate = runtimeVersionPolicyIssues(policy({
      block: [{ kind: 'exact', version: '9.9.9' }, { kind: 'exact', version: '9.9.9' }],
    }), { path: 'versionPolicy', hostLayer: true });
    expect(duplicate).toEqual([expect.objectContaining({ reason: 'duplicate_spec', path: 'versionPolicy.block[1]' })]);
    expect(runtimeVersionPolicyIssues(policy({ block: [{ kind: 'prefix', prefix: '0.' }] }), { path: 'versionPolicy', hostLayer: true })).toEqual([]);
  });
});

describe('resolveRuntimeVersionPolicy (#1103 O5, #2772)', () => {
  const descriptor = policy({ minimumVersion: '1.0.0' });
  const adapterOption = policy({ minimumVersion: '2.0.0', block: [{ kind: 'exact', version: '2.0.1' }] });

  it('picks the Host policy over the descriptor and never merges fields', () => {
    const resolved = resolveRuntimeVersionPolicy(descriptor, adapterOption);
    expect(resolved).toEqual(adapterOption);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved!.block)).toBe(true);
  });

  it('falls through to the descriptor wholesale', () => {
    expect(resolveRuntimeVersionPolicy(descriptor, undefined)).toEqual(descriptor);
    expect(resolveRuntimeVersionPolicy(undefined, undefined)).toBeUndefined();
  });

  it('freezes a copy, not the caller object', () => {
    const source = policy({ block: [{ kind: 'exact', version: '1.0.1' }] });
    const resolved = resolveRuntimeVersionPolicy(undefined, source);
    expect(resolved).not.toBe(source);
    expect(resolved!.block).not.toBe(source.block);
    expect(resolved).toEqual(source);
  });

  it('rejects a descriptor block (block_requires_host)', () => {
    const issues = resolutionIssues(() => resolveRuntimeVersionPolicy(policy({ block: [{ kind: 'exact', version: '1.0.1' }] }), undefined));
    expect(issues).toEqual([expect.objectContaining({ reason: 'block_requires_host' })]);
  });

  it('validates the Host policy as a Host layer', () => {
    const issues = resolutionIssues(() => resolveRuntimeVersionPolicy(
      policy(),
      policy({ block: [{ kind: 'prefix', prefix: '0.16' }] }),
    ));
    expect(issues).toEqual([expect.objectContaining({ reason: 'invalid_spec', path: 'adapterOption.versionPolicy.block[0].prefix' })]);
  });
});

describe('default policies accept >= minimum and block < minimum (#2772)', () => {
  it.each([
    ['agy', AGY_VERSION_POLICY, MINIMUM_AGY_VERSION, '1.5.25', '1.5.21'],
    ['claude', CLAUDE_VERSION_POLICY, MINIMUM_CLAUDE_VERSION, '2.1.400', '2.1.335'],
    ['codex', CODEX_VERSION_POLICY, MINIMUM_CODEX_VERSION, '0.180.0', '0.174.0'],
    ['dsh', DSH_VERSION_POLICY, MINIMUM_DSH_VERSION, '0.2.2', '0.2.1-rc.5'],
    ['grok', GROK_VERSION_POLICY, MINIMUM_GROK_VERSION, '1.0.113', '1.0.111'],
    ['opencode', OPENCODE_VERSION_POLICY, MINIMUM_OPENCODE_VERSION, '2.4.0', '1.19.4'],
    ['pi', PI_VERSION_POLICY, MINIMUM_PI_VERSION, '9.9.9', '0.1.0'],
  ] as const)('%s: minimum %s allows %s and blocks %s', (_id, value, minimum, newer, older) => {
    expect(value.minimumVersion).toBe(minimum);
    expect(runtimeVersionVerdict(value, minimum)).toEqual({ state: 'allow', minimumVersion: minimum });
    expect(runtimeVersionVerdict(value, newer)).toEqual({ state: 'allow', minimumVersion: minimum });
    expect(runtimeVersionDetectionFields(value, older)).toEqual({
      versionVerdict: { state: 'block', minimumVersion: minimum, matched: `<${minimum}` },
    });
  });
});
