import path from 'node:path';
import type { PluginGenUiValidator } from '@byok-sdk/client/plugin-profile';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixture, renewalsManifest, TOOLSET_ID, type Fixture } from './http-toolsets.test-support.ts';
import { desktopPluginPolicy, pluginSnapshotStoreRoot, type DesktopPluginPolicyInput } from './policy.ts';

let f: Fixture;

beforeEach(async () => { f = await fixture(); });
afterEach(async () => { await f.cleanup(); });

function input(overrides: Partial<DesktopPluginPolicyInput> = {}): DesktopPluginPolicyInput {
  return {
    productId: 'desktop-test', profileId: 'profile-1', hostByokVersion: '0.57.0', hostStorageRoot: f.root,
    reviewedReadBindings: [], reviewedSnapshotBindings: [], reservedSkillIds: [], reservedToolsetIds: [], reservedReportKinds: [],
    ...overrides,
  };
}

const genUi: PluginGenUiValidator = {
  catalogs: new Map(),
  checkSurfaces: () => ({ ok: true, surfaceIds: [] }),
  checkLeafProps: () => undefined,
};

const needing = (requires: ByokPluginManifest['requires']): ByokPluginManifest =>
  ({ ...renewalsManifest('http://127.0.0.1:9/mcp'), requires }) as ByokPluginManifest;

describe('desktop plugin policy', () => {
  it('offers only what the desktop has, and GenUI only with a validator', () => {
    const plain = desktopPluginPolicy(input());
    expect(plain.hostKind).toBe('personal-desktop');
    expect([...plain.availableCapabilities].sort()).toEqual(['mcpHub', 'routines', 'secretStore', 'skillSelection']);
    expect(plain.verifiedPluginScriptRunner).toBe(false);
    expect(plain.genUi).toBeUndefined();

    const withGenUi = desktopPluginPolicy(input({ genUi, nshRuntimeVersion: '3.1.0' }));
    expect([...withGenUi.availableCapabilities].sort()).toEqual(['genUi', 'mcpHub', 'routines', 'secretStore', 'skillSelection']);
    expect(withGenUi.genUi).toBe(genUi);
    expect(withGenUi.nshRuntimeVersion).toBe('3.1.0');
  });

  it('keeps plugin snapshots under the Host data folder and refuses a relative folder', () => {
    expect(desktopPluginPolicy(input()).snapshotStoreRoot).toBe(path.join(f.root, 'host', 'plugins', 'snapshots'));
    expect(pluginSnapshotStoreRoot(f.root)).toBe(path.join(f.root, 'host', 'plugins', 'snapshots'));
    expect(() => desktopPluginPolicy(input({ hostStorageRoot: 'relative/data' }))).toThrow(TypeError);
  });

  it('copies the Host facts, so a later change needs a new policy', () => {
    const reviewed = ['read-a'];
    const toolsets = ['host-widgets'];
    const policy = desktopPluginPolicy(input({ reviewedReadBindings: reviewed, reservedToolsetIds: toolsets }));
    reviewed.push('read-b');
    toolsets.push('later');
    expect([...policy.reviewedReadBindings]).toEqual(['read-a']);
    expect([...policy.reservedToolsetIds]).toEqual(['host-widgets']);
    expect(Object.isFrozen(policy)).toBe(true);
  });

  it('blocks a plugin that needs a script runtime or an office editor', async () => {
    const runtime = await f.compileResult(needing(['mcpHub', 'runtime.byokNode']));
    expect(runtime).toMatchObject({ ok: false, status: 'blocked' });
    expect(runtime.ok ? [] : runtime.issues.map(issue => issue.code)).toEqual(['manifest_runtime_unavailable']);

    const office = await f.compileResult(needing(['mcpHub', 'officeEditors.excel']));
    expect(office).toMatchObject({ ok: false, status: 'blocked' });
    expect(office.ok ? [] : office.issues.map(issue => issue.code)).toEqual(['manifest_missing_required_capability']);
  });

  it('refuses a plugin toolset whose ID the Host already uses', async () => {
    const result = await f.compileResult(renewalsManifest('http://127.0.0.1:9/mcp'), { reservedToolsetIds: [TOOLSET_ID] });
    expect(result).toMatchObject({ ok: false, status: 'invalid' });
    expect(result.ok ? [] : result.issues.map(issue => issue.code)).toContain('manifest_cross_plugin_conflict');
  });
});
