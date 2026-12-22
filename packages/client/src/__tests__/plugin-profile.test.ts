import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GRANTABLE_MCP_SERVER_NAME } from '../mcp-names.js';
import {
  compilePluginProfile, pluginCapabilityDigest, pluginSnapshotDigest, PLUGIN_BUNDLE_FILE_MAX_BYTES,
  snapshotPluginBundle, type CompiledPluginProfile, type HostPluginPolicy,
  type PluginBundleInput,
} from '../plugin-profile/index.js';
import {
  A1_DEFAULT, copyBundle, EVERY_CAPABILITY, FIXTURES, grantFor, issuesOf, manifestOf, policyFor, profileOf, reviewKeys,
  snapshotOf, tempRoot, toolsetKey, type TempRoot,
} from './plugin-profile-support.js';

const RESEARCH = 'com.aimpact.ext.cn-equity-research';
const RENEWALS = 'local.creator.contract-renewals';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

let tmp: TempRoot;
beforeEach(() => {
  tmp = tempRoot();
});
afterEach(() => {
  tmp.cleanup();
});

async function research(edit?: (manifest: Record<string, any>) => void) {
  return snapshotOf(edit === undefined ? path.join(FIXTURES, 'equity-research') : copyBundle('equity-research', tmp.root, edit), 'official-index');
}

async function renewals(edit?: (manifest: Record<string, any>) => void, prepare?: (directory: string) => void) {
  const directory = copyBundle('contract-renewals', tmp.root, edit);
  prepare?.(directory);
  return snapshotOf(directory, 'local-creator');
}

/** The §4.1 plugin, approved and reviewed, under a Host with every capability. */
async function readyResearch(overrides: Partial<HostPluginPolicy> = {}) {
  const snapshot = await research();
  const reviewed = reviewKeys(snapshot);
  const policy = policyFor(tmp.root, { reviewedReadBindings: reviewed, reviewedSnapshotBindings: reviewed, ...overrides });
  const bundles: PluginBundleInput[] = [{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }];
  return { snapshot, policy, bundles, result: compilePluginProfile(bundles, policy) };
}

describe('snapshotPluginBundle', () => {
  it('captures exactly the files the Host will use', async () => {
    const equity = await research();
    expect(equity.pluginId).toBe(RESEARCH);
    expect(equity.files.map(file => file.path)).toEqual(['byok.plugin.json', 'skills/statement-audit/SKILL.md', 'tools/server.mjs']);
    expect(equity.contentDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(Object.isFrozen(equity) && Object.isFrozen(equity.files)).toBe(true);

    const original = await snapshotOf(path.join(FIXTURES, 'contract-renewals'), 'local-creator');
    expect(original.files.map(file => file.path)).toEqual([
      'byok.plugin.json', 'fixtures/tools/renewals/renewals_due.json', 'skills/renewal-summary/SKILL.md',
    ]);
    // Unrelated and hidden files are never read, so they do not change the digest.
    const noisy = await renewals(undefined, directory => {
      writeFileSync(path.join(directory, 'notes.txt'), 'scratch');
      mkdirSync(path.join(directory, 'skills', 'renewal-summary', '.cache'));
      writeFileSync(path.join(directory, 'skills', 'renewal-summary', '.cache', 'x'), 'x');
      mkdirSync(path.join(directory, 'fixtures', 'tools', 'renewals', '.git'));
    });
    expect(noisy.contentDigest).toBe(original.contentDigest);
  });

  it('digests sorted paths with length-prefixed bytes', () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const files = [{ path: 'b', bytes: bytes('2') }, { path: 'a', bytes: bytes('1') }];
    expect(pluginSnapshotDigest(files)).toBe(pluginSnapshotDigest([...files].reverse()));
    expect(pluginSnapshotDigest([{ path: 'a', bytes: bytes('bc') }]))
      .not.toBe(pluginSnapshotDigest([{ path: 'ab', bytes: bytes('c') }]));
    expect(pluginSnapshotDigest([{ path: 'a', bytes: bytes('') }, { path: 'b', bytes: bytes('') }]))
      .not.toBe(pluginSnapshotDigest([{ path: 'a', bytes: bytes('b') }]));
  });

  it('refuses links that leave the bundle', async () => {
    const outside = path.join(tmp.root, 'outside.md');
    writeFileSync(outside, '---\nname: x\ndescription: y\n---\n');

    const fileLink = copyBundle('contract-renewals', tmp.root);
    rmSync(path.join(fileLink, 'skills', 'renewal-summary', 'SKILL.md'));
    symlinkSync(outside, path.join(fileLink, 'skills', 'renewal-summary', 'SKILL.md'));
    const viaFile = await snapshotPluginBundle(fileLink, { trustDomain: 'local-creator' });
    expect(viaFile).toMatchObject({ ok: false, issues: [{ code: 'manifest_path_escape', pointer: '/skills/0/path' }] });

    const folderLink = copyBundle('contract-renewals', tmp.root);
    const elsewhere = path.join(tmp.root, 'elsewhere');
    mkdirSync(path.join(elsewhere, 'renewal-summary'), { recursive: true });
    writeFileSync(path.join(elsewhere, 'renewal-summary', 'SKILL.md'), readFileSync(outside));
    rmSync(path.join(folderLink, 'skills'), { recursive: true });
    symlinkSync(elsewhere, path.join(folderLink, 'skills'));
    const viaFolder = await snapshotPluginBundle(folderLink, { trustDomain: 'local-creator' });
    expect(viaFolder).toMatchObject({ ok: false, issues: [{ code: 'manifest_path_escape', pointer: '/skills/0/path' }] });

    const insideSkill = copyBundle('contract-renewals', tmp.root, manifest => {
      manifest.skills[0].path = './skills/renewal-summary';
    });
    symlinkSync(outside, path.join(insideSkill, 'skills', 'renewal-summary', 'notes.md'));
    const viaChild = await snapshotPluginBundle(insideSkill, { trustDomain: 'local-creator' });
    expect(viaChild).toMatchObject({ ok: false, issues: [{ code: 'manifest_path_escape', pointer: '/skills/0/path' }] });

    const manifestLink = copyBundle('contract-renewals', tmp.root);
    const realManifest = path.join(tmp.root, 'manifest.json');
    writeFileSync(realManifest, readFileSync(path.join(manifestLink, 'byok.plugin.json')));
    rmSync(path.join(manifestLink, 'byok.plugin.json'));
    symlinkSync(realManifest, path.join(manifestLink, 'byok.plugin.json'));
    const viaManifest = await snapshotPluginBundle(manifestLink, { trustDomain: 'local-creator' });
    expect(viaManifest).toMatchObject({ ok: false, issues: [{ code: 'manifest_path_escape', pointer: '' }] });
  });

  it('refuses names that are not portable', async () => {
    const reserved = copyBundle('contract-renewals', tmp.root, manifest => {
      manifest.skills[0].path = './skills/Con/SKILL.md';
    });
    const result = await snapshotPluginBundle(reserved, { trustDomain: 'local-creator' });
    expect(result).toMatchObject({ ok: false, issues: [{ code: 'manifest_path_escape', pointer: '/skills/0/path' }] });
    if (!result.ok) expect(result.issues[0]!.detail).toContain('reserved Windows device name');

    const fixtureNames = ['aux.json', 'notes.', 'Renewals_due.json'];
    for (const name of fixtureNames) {
      const directory = copyBundle('contract-renewals', tmp.root);
      writeFileSync(path.join(directory, 'fixtures', 'tools', 'renewals', name), '{}');
      const checked = await snapshotPluginBundle(directory, { trustDomain: 'local-creator' });
      expect(checked, name).toMatchObject({ ok: false, issues: [{ code: 'manifest_path_escape' }] });
    }
  });

  it('caps file sizes and reports missing or unreadable manifests', async () => {
    const large = copyBundle('contract-renewals', tmp.root);
    writeFileSync(path.join(large, 'fixtures', 'tools', 'renewals', 'renewals_due.json'), Buffer.alloc(PLUGIN_BUNDLE_FILE_MAX_BYTES + 1, 0x20));
    expect(await snapshotPluginBundle(large, { trustDomain: 'local-creator' }))
      .toMatchObject({ ok: false, issues: [{ code: 'manifest_invalid_schema' }] });

    const missingSkill = copyBundle('contract-renewals', tmp.root);
    rmSync(path.join(missingSkill, 'skills'), { recursive: true });
    expect(await snapshotPluginBundle(missingSkill, { trustDomain: 'local-creator' }))
      .toMatchObject({ ok: false, issues: [{ code: 'manifest_unresolved_reference', pointer: '/skills/0/path' }] });

    const notSkillFile = copyBundle('contract-renewals', tmp.root, manifest => {
      manifest.skills[0].path = './skills/renewal-summary/README.md';
    });
    writeFileSync(path.join(notSkillFile, 'skills', 'renewal-summary', 'README.md'), 'readme');
    expect(await snapshotPluginBundle(notSkillFile, { trustDomain: 'local-creator' }))
      .toMatchObject({ ok: false, issues: [{ code: 'manifest_unresolved_reference', pointer: '/skills/0/path' }] });

    const empty = path.join(tmp.root, 'empty');
    mkdirSync(empty);
    expect(await snapshotPluginBundle(empty, { trustDomain: 'local-creator' }))
      .toMatchObject({ ok: false, issues: [{ code: 'manifest_unresolved_reference', pointer: '' }] });
    writeFileSync(path.join(empty, 'byok.plugin.json'), '{ not json');
    expect(await snapshotPluginBundle(empty, { trustDomain: 'local-creator' }))
      .toMatchObject({ ok: false, issues: [{ code: 'manifest_invalid_schema', pointer: '' }] });
    await expect(snapshotPluginBundle(empty, { trustDomain: 'anyone' as never })).rejects.toThrow(TypeError);
  });
});

describe('compilePluginProfile', () => {
  it('compiles the §4.1 plugin to ready on a Host with every capability', async () => {
    const { snapshot, result, policy } = await readyResearch();
    expect(result).toMatchObject({ ok: true, status: 'ready' });
    const profile = profileOf(result);
    const data = toolsetKey(RESEARCH, 'equity-data');
    const notes = toolsetKey(RESEARCH, 'research-notes');
    expect([data, notes]).toEqual(['p-d3b1e6a1-equity-data', 'p-d3b1e6a1-research-notes']);

    expect(profile.plugins).toEqual([{
      pluginId: RESEARCH, version: '0.1.0', trustDomain: 'official-index', contentDigest: snapshot.contentDigest,
      capabilityDigest: pluginCapabilityDigest(manifestOf(snapshot)), priority: 0,
    }]);
    expect(profile.connectedToolsets.map(toolset => [toolset.toolsetId, toolset.serverName])).toEqual([[data, data], [notes, notes]]);
    const [stdio, http] = profile.connectedToolsets;
    expect(stdio!.connectionId).toMatch(/^[0-9a-f]{64}$/u);
    expect(stdio!.connectionId).not.toBe(http!.connectionId);
    expect(stdio!.bots).toEqual(['bot-research']);
    expect(stdio!.launchSpec).toMatchObject({
      transport: 'stdio', runtime: 'byok-node', immutableSnapshotId: snapshot.contentDigest, entryRelativePath: 'tools/server.mjs',
      sandboxPermissions: { network: { hosts: ['api.tushare.pro'] } },
      credentialBindings: [{ secret: 'TUSHARE_TOKEN', host: 'api.tushare.pro' }],
    });
    expect(stdio!.tools.map(tool => tool.tool)).toEqual(['compute_dcf_valuation']);
    expect(http!.launchSpec).toEqual({ transport: 'http', url: 'https://notes.example.com/mcp', auth: { kind: 'oauth-dcr' } });
    expect(http!.tools.map(tool => [tool.tool, tool.effect])).toEqual([['verify_published_note', 'read'], ['publish_research_note', 'write']]);

    expect(profile.daemonSkills).toEqual({
      [`${RESEARCH}.statement-audit`]: { path: path.join(policy.snapshotStoreRoot, snapshot.contentDigest, 'skills', 'statement-audit', 'SKILL.md') },
    });
    expect(profile.routines).toEqual([{
      routineId: `${RESEARCH}/daily-filing-scan`, pluginId: RESEARCH, title: '工作日财报扫描',
      schedule: manifestOf(snapshot).routines![0]!.schedule, prompt: '扫描自选池今日新披露财报并生成三表勾稽摘要',
      requiredSkills: [`${RESEARCH}.statement-audit`],
    }]);
    expect(profile.activeUiSlots.map(slot => [slot.slotBindingId, slot.trigger])).toEqual([
      [`${RESEARCH}/dcf-card`, { kind: 'operation', toolsetId: data, tool: 'compute_dcf_valuation' }],
      [`${RESEARCH}/excel-viewer`, { kind: 'mime', mime: XLSX }],
    ]);

    const { hostDeclarations } = profile;
    expect(hostDeclarations.snapshotSources).toEqual([{ toolsetId: data, server: data, tool: 'compute_dcf_valuation' }]);
    expect(hostDeclarations.mcpToolRules).toEqual([
      { server: data, tool: 'compute_dcf_valuation', access: 'read' },
      { server: notes, tool: 'verify_published_note', access: 'read' },
      { server: notes, tool: 'publish_research_note', access: 'high-risk', decision: 'ask' },
    ]);
    expect(hostDeclarations.readOperations.map(operation => operation.operationId)).toEqual(['compute-dcf', 'verify-note']);
    expect(hostDeclarations.confirmableActions).toEqual([{
      extensionId: RESEARCH, id: 'publish-note', action: `${RESEARCH}/publish-note`, title: '发布研究笔记',
      risk: 'high', effect: 'write', recovery: 'read-back',
    }]);
    expect(profile.writeBindings).toEqual([{
      action: `${RESEARCH}/publish-note`, pluginId: RESEARCH, connectionId: http!.connectionId, toolsetId: notes,
      tool: 'publish_research_note', recovery: 'read-back', idempotencyKeyField: 'noteId',
      readback: { operationId: 'verify-note', tool: 'verify_published_note' },
    }]);
    expect(profile.previewOperations).toEqual([
      { extensionId: RESEARCH, id: 'compute-dcf', location: 'device', protocol: 'mcp', custody: 'device', effect: 'read', needs: ['runtime'], recovery: 'retry' },
      { extensionId: RESEARCH, id: 'verify-note', location: 'service', protocol: 'mcp', custody: 'device', effect: 'read', needs: [], recovery: 'retry' },
      { extensionId: RESEARCH, id: 'publish-note', location: 'service', protocol: 'mcp', custody: 'device', effect: 'write', needs: [], recovery: 'read-back' },
    ]);
    expect(profile.degradedNotices).toEqual([]);
    expect(Object.isFrozen(profile) && Object.isFrozen(profile.hostDeclarations)).toBe(true);
  });

  it('derives toolset keys the daemon grants as MCP server names, from the longest IDs too', async () => {
    const id = `local.creator.${'a'.repeat(34)}`;
    const toolset = 'r'.repeat(32);
    expect(id).toHaveLength(48);
    const snapshot = await renewals(manifest => {
      manifest.id = id;
      manifest.toolsets[0].id = toolset;
      manifest.operations[0].toolset = toolset;
    }, directory => renameSync(path.join(directory, 'fixtures', 'tools', 'renewals'), path.join(directory, 'fixtures', 'tools', toolset)));
    const profile = profileOf(compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root)));
    const key = toolsetKey(id, toolset);
    expect(key).toHaveLength(43);
    expect(GRANTABLE_MCP_SERVER_NAME.test(key)).toBe(true);
    expect(profile.connectedToolsets.map(entry => [entry.toolsetId, entry.serverName])).toEqual([[key, key]]);
    expect(profile.hostDeclarations.mcpToolRules.map(rule => rule.server)).toEqual([key]);
  });

  it.each(['quotes.get', 't'.repeat(65)])('refuses the tool name %s, which the daemon cannot grant', async (tool) => {
    const snapshot = await renewals(manifest => {
      manifest.operations[0].tool = tool;
    }, directory => {
      const tools = path.join(directory, 'fixtures', 'tools', 'renewals');
      renameSync(path.join(tools, 'renewals_due.json'), path.join(tools, `${tool}.json`));
    });
    const result = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root));
    expect(result).toMatchObject({ ok: false, status: 'invalid', failedPluginId: RENEWALS });
    expect(issuesOf(result)).toEqual([{ code: 'manifest_invalid_derived_id', pointer: '/operations/0/tool' }]);
  });

  it('reads only the grant\'s own entries for a toolset ID such as constructor', async () => {
    const snapshot = await renewals(manifest => {
      manifest.toolsets[0].id = 'constructor';
      manifest.operations[0].toolset = 'constructor';
    }, directory => renameSync(path.join(directory, 'fixtures', 'tools', 'renewals'), path.join(directory, 'fixtures', 'tools', 'constructor')));
    const grant = grantFor(snapshot, { approvedSecretRefsByToolset: {}, approvedBotsByToolset: {} });
    const profile = profileOf(compilePluginProfile([{ snapshot, approvalGrant: grant, priority: 0 }], policyFor(tmp.root)));
    expect(profile.connectedToolsets.map(entry => [entry.localToolsetId, entry.bots])).toEqual([['constructor', []]]);
  });

  it('blocks the §4.1 plugin under the Phase A1 default policy: its script runtime is not proven', async () => {
    const snapshot = await research();
    const result = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], A1_DEFAULT(tmp.root));
    expect(result).toMatchObject({ ok: false, status: 'blocked', failedPluginId: RESEARCH });
    expect(issuesOf(result)).toEqual([{ code: 'manifest_runtime_unavailable', pointer: '/requires/2' }]);
    if (!result.ok) expect(result.issues[0]!.detail).toMatch(/^missing-runtime: /u);

    const saas = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root, { hostKind: 'saas' }));
    expect(saas).toMatchObject({ ok: false, status: 'blocked', issues: [{ code: 'manifest_runtime_unavailable', pointer: '/requires/2', detail: 'missing-runtime: plugin scripts run only on the Personal Host desktop' }] });
  });

  it('returns phase_b_dynamic_ui_disabled for the §4.2 panel plugin', async () => {
    const snapshot = await snapshotOf(path.join(FIXTURES, 'equity-panel'), 'official-index');
    for (const policy of [policyFor(tmp.root), A1_DEFAULT(tmp.root)]) {
      const result = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policy);
      expect(result).toMatchObject({ ok: false, status: 'blocked', failedPluginId: 'com.aimpact.ext.equity-panel' });
      expect(issuesOf(result)).toEqual([
        { code: 'phase_b_dynamic_ui_disabled', pointer: '/ui/slots/0' },
        { code: 'phase_b_dynamic_ui_disabled', pointer: '/requires/0' },
      ]);
    }
  });

  it('leaves out what needs a missing optional capability and says so', async () => {
    const capabilities = new Set(EVERY_CAPABILITY.filter(capability => capability !== 'officeEditors.excel'));
    const { result } = await readyResearch({ availableCapabilities: capabilities });
    expect(result).toMatchObject({ ok: true, status: 'degraded' });
    const profile = profileOf(result);
    expect(profile.degradedNotices).toEqual([{ reason: 'capability-unavailable', pluginId: RESEARCH, capability: 'officeEditors.excel', skippedTarget: '/ui/slots/1' }]);
    expect(profile.activeUiSlots.map(slot => slot.slotBindingId)).toEqual([`${RESEARCH}/dcf-card`]);

    // Without the MCP hub, an optional toolset takes its operations and their slot with it.
    const snapshot = await renewals(manifest => {
      manifest.requires = ['skillSelection', 'routines', 'genUi'];
      manifest.optionalRequires = ['mcpHub'];
    });
    const noHub = policyFor(tmp.root, { availableCapabilities: new Set(EVERY_CAPABILITY.filter(capability => capability !== 'mcpHub')) });
    const degraded = profileOf(compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], noHub));
    expect(degraded.degradedNotices).toEqual([
      { reason: 'capability-unavailable', pluginId: RENEWALS, capability: 'mcpHub', skippedTarget: '/toolsets/0' },
      { reason: 'dependency-skipped', pluginId: RENEWALS, skippedTarget: '/operations/0' },
      { reason: 'dependency-skipped', pluginId: RENEWALS, skippedTarget: '/ui/slots/0' },
    ]);
    expect(degraded.connectedToolsets).toEqual([]);
    expect(degraded.activeUiSlots).toEqual([]);
    expect(Object.keys(degraded.daemonSkills)).toEqual([`${RENEWALS}.renewal-summary`]);
    expect(degraded.routines.map(routine => routine.routineId)).toEqual([`${RENEWALS}/weekday-renewals`]);
  });

  it('blocks a contribution whose implied capability is neither present nor declared', async () => {
    const snapshot = await renewals(manifest => {
      manifest.requires = ['skillSelection', 'routines', 'genUi'];
    });
    const noHub = policyFor(tmp.root, { availableCapabilities: new Set(EVERY_CAPABILITY.filter(capability => capability !== 'mcpHub')) });
    const result = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], noHub);
    expect(result).toMatchObject({ ok: false, status: 'blocked' });
    expect(issuesOf(result)).toEqual([{ code: 'manifest_missing_required_capability', pointer: '/toolsets/0' }]);
  });

  it('reports engines this Host does not satisfy as incompatible', async () => {
    const snapshot = await research();
    const old = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root, { hostByokVersion: '0.56.9' }));
    expect(old).toMatchObject({ ok: false, status: 'incompatible', issues: [{ code: 'manifest_engine_incompatible', pointer: '/engines/byok' }] });
    const oldUi = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root, { nshRuntimeVersion: '0.10.0' }));
    expect(oldUi).toMatchObject({ ok: false, status: 'incompatible', issues: [{ code: 'manifest_engine_incompatible', pointer: '/engines/nshRuntime' }] });
  });

  it('holds trust domains to their rules', async () => {
    const shared = await snapshotOf(copyBundle('equity-research', tmp.root, manifest => {
      manifest.id = 'org.example.equity-research';
    }), 'peer-tofu');
    const result = compilePluginProfile([{ snapshot: shared, approvalGrant: grantFor(shared), priority: 0 }], policyFor(tmp.root));
    expect(result).toMatchObject({ ok: false, status: 'invalid' });
    expect(issuesOf(result)).toEqual([
      { code: 'manifest_trust_domain_mismatch', pointer: '/author' },
      { code: 'manifest_trust_domain_mismatch', pointer: '/ui/slots/0/catalogId' },
    ]);
  });

  it('asks for approval, and again when the access asked for changes', async () => {
    const snapshot = await research();
    const reviewed = reviewKeys(snapshot);
    const policy = policyFor(tmp.root, { reviewedReadBindings: reviewed, reviewedSnapshotBindings: reviewed });
    expect(compilePluginProfile([{ snapshot, priority: 0 }], policy))
      .toMatchObject({ ok: false, status: 'needs_approval', failedPluginId: RESEARCH, issues: [{ code: 'manifest_approval_required' }] });
    const other = grantFor(snapshot, { pluginId: 'com.aimpact.ext.other' });
    expect(compilePluginProfile([{ snapshot, approvalGrant: other, priority: 0 }], policy)).toMatchObject({ ok: false, status: 'needs_approval' });

    const author = grantFor(snapshot, { authorPublicKeyFingerprint: `ed25519:${'a'.repeat(64)}` });
    const authorResult = compilePluginProfile([{ snapshot, approvalGrant: author, priority: 0 }], policy);
    expect(authorResult).toMatchObject({ ok: false, status: 'needs_reapproval' });
    expect(issuesOf(authorResult)).toEqual([{ code: 'manifest_reapproval_required', pointer: '/author' }]);

    const wider = await research(manifest => {
      manifest.toolsets[0].permissions.network.hosts.push('api.example.org');
    });
    const widerResult = compilePluginProfile([{ snapshot: wider, approvalGrant: grantFor(snapshot), priority: 0 }], policy);
    expect(widerResult).toMatchObject({ ok: false, status: 'needs_reapproval' });
    expect(issuesOf(widerResult)).toEqual([
      { code: 'manifest_reapproval_required', pointer: '' },
      { code: 'manifest_reapproval_required', pointer: '/toolsets/0/permissions/network/hosts/1' },
    ]);

    const fewerFiles = grantFor(snapshot, { approvedFilesystem: { pluginData: 'none', taskWorkspace: 'none' } });
    const filesystem = await research(manifest => {
      manifest.toolsets[0].permissions.filesystem = { pluginData: 'read' };
    });
    const filesystemResult = compilePluginProfile([{ snapshot: filesystem, approvalGrant: fewerFiles, priority: 0 }], policy);
    expect(issuesOf(filesystemResult)).toContainEqual({ code: 'manifest_reapproval_required', pointer: '/toolsets/0/permissions/filesystem/pluginData' });
  });

  it('keeps an approval across a text-only update and opens new connections for it', async () => {
    const { snapshot, result } = await readyResearch();
    const before = profileOf(result);
    const edited = await research(manifest => {
      manifest.operations[0].description = '计算 DCF 估值与敏感性表（新版说明）';
      manifest.operations[0].inputSchema.properties.years.maximum = 12;
    });
    expect(edited.contentDigest).not.toBe(snapshot.contentDigest);
    expect(pluginCapabilityDigest(manifestOf(edited))).toBe(pluginCapabilityDigest(manifestOf(snapshot)));

    const reviewed = reviewKeys(edited);
    const after = compilePluginProfile(
      [{ snapshot: edited, approvalGrant: grantFor(snapshot), priority: 0 }],
      policyFor(tmp.root, { reviewedReadBindings: reviewed, reviewedSnapshotBindings: reviewed }),
    );
    expect(after).toMatchObject({ ok: true, status: 'ready' });
    const ids = (profile: CompiledPluginProfile) => profile.connectedToolsets.map(toolset => toolset.connectionId);
    expect(ids(profileOf(after)).some(id => ids(before).includes(id))).toBe(false);

    // The earlier review does not carry over to new bytes.
    const stale = compilePluginProfile(
      [{ snapshot: edited, approvalGrant: grantFor(snapshot), priority: 0 }],
      policyFor(tmp.root, { reviewedReadBindings: reviewKeys(snapshot), reviewedSnapshotBindings: reviewKeys(snapshot) }),
    );
    expect(profileOf(stale).hostDeclarations.readOperations).toEqual([]);
    expect(profileOf(stale).hostDeclarations.snapshotSources).toEqual([]);
  });

  it('does not let a write read back through another toolset', async () => {
    const snapshot = await research(manifest => {
      manifest.operations.push({
        id: 'verify-elsewhere', toolset: 'equity-data', tool: 'verify_elsewhere', description: 'Read a note from another service',
        inputSchema: { type: 'object', additionalProperties: false, required: ['noteId'], properties: { noteId: { type: 'string', minLength: 1, maxLength: 64 } } },
        effect: 'read',
      });
      manifest.operations[2].confirmable.readbackOperationId = 'verify-elsewhere';
    });
    const reviewed = reviewKeys(snapshot);
    const result = compilePluginProfile(
      [{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }],
      policyFor(tmp.root, { reviewedReadBindings: reviewed }),
    );
    expect(result).toMatchObject({ ok: false, status: 'invalid' });
    expect(issuesOf(result)).toEqual([{ code: 'manifest_invalid_recovery', pointer: '/operations/2/confirmable/readbackOperationId' }]);
  });

  it('leaves out a write whose read-back the Host has not reviewed', async () => {
    const snapshot = await research();
    const computeOnly = new Set([...reviewKeys(snapshot)].filter((_, index) => index === 0));
    const result = compilePluginProfile(
      [{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }],
      policyFor(tmp.root, { reviewedReadBindings: computeOnly, reviewedSnapshotBindings: computeOnly }),
    );
    expect(result).toMatchObject({ ok: true, status: 'degraded' });
    const profile = profileOf(result);
    expect(profile.degradedNotices).toEqual([{ reason: 'readback-unreviewed', pluginId: RESEARCH, skippedTarget: '/operations/2' }]);
    expect(profile.writeBindings).toEqual([]);
    expect(profile.hostDeclarations.confirmableActions).toEqual([]);
    expect(profile.hostDeclarations.readOperations.map(operation => operation.operationId)).toEqual(['compute-dcf']);
    expect(profile.hostDeclarations.mcpToolRules).toContainEqual({
      server: toolsetKey(RESEARCH, 'research-notes'), tool: 'verify_published_note', access: 'write', decision: 'ask',
    });
  });

  it('checks tool fixtures against their input schemas and the slot leaf props', async () => {
    const fixture = (directory: string) => path.join(directory, 'fixtures', 'tools', 'renewals', 'renewals_due.json');
    const rewrite = (change: (document: any) => void) => (directory: string) => {
      const document = JSON.parse(readFileSync(fixture(directory), 'utf8'));
      change(document);
      writeFileSync(fixture(directory), JSON.stringify(document));
    };
    const compile = async (prepare: (directory: string) => void, edit?: (manifest: Record<string, any>) => void) => {
      const snapshot = await renewals(edit, prepare);
      return compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root));
    };

    const ready = await compile(() => {});
    expect(ready).toMatchObject({ ok: true, status: 'ready' });

    const badInput = await compile(rewrite(document => {
      document.cases[0].input.days = 120;
    }));
    expect(issuesOf(badInput)).toEqual([{ code: 'manifest_invalid_tool_schema', pointer: '/operations/0' }]);

    const badProps = await compile(rewrite(document => {
      document.cases[0].result.structuredContent.contracts = { reference: 'C-1042' };
    }));
    expect(badProps).toMatchObject({ ok: false, status: 'invalid', issues: [{ code: 'genui_surface_invalid', pointer: '/operations/0' }] });
    if (!badProps.ok) expect(badProps.issues[0]!.detail).toContain('must be a list of rows');

    const missingProps = await compile(rewrite(document => {
      delete document.cases[0].result.structuredContent;
    }));
    expect(missingProps).toMatchObject({ ok: false, issues: [{ code: 'genui_surface_invalid' }] });

    const badShape = await compile(rewrite(document => {
      document.cases[0].extra = true;
    }));
    expect(issuesOf(badShape)).toEqual([{ code: 'manifest_invalid_schema', pointer: '/operations/0' }]);

    const unknown = await compile(directory => {
      writeFileSync(path.join(directory, 'fixtures', 'tools', 'renewals', 'other_tool.json'), '{"cases":[]}');
    });
    expect(issuesOf(unknown)).toEqual([{ code: 'manifest_unresolved_reference', pointer: '' }]);

    const unknownComponent = await compile(() => {}, manifest => {
      manifest.ui.slots[0].component = 'NotAComponent';
    });
    expect(issuesOf(unknownComponent)).toEqual([{ code: 'genui_surface_invalid', pointer: '/ui/slots/0/component' }]);
  });

  it('checks the A2UI surfaces file through the Host', async () => {
    const withSurfaces = (surfaces: string) => renewals(manifest => {
      manifest.ui.surfacesPath = './ui/renewals.a2ui.json';
      manifest.ui.slots[0].surfaceId = 'renewals';
    }, directory => {
      mkdirSync(path.join(directory, 'ui'));
      writeFileSync(path.join(directory, 'ui', 'renewals.a2ui.json'), surfaces);
    });
    const compile = (snapshot: Awaited<ReturnType<typeof renewals>>) =>
      compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root));

    const good = await withSurfaces(JSON.stringify({ surfaces: [{ id: 'renewals' }] }));
    expect(good.files.map(file => file.path)).toContain('ui/renewals.a2ui.json');
    expect(compile(good)).toMatchObject({ ok: true, status: 'ready' });
    expect(issuesOf(compile(await withSurfaces(JSON.stringify({ surfaces: [{ id: 'other' }] })))))
      .toEqual([{ code: 'genui_surface_invalid', pointer: '/ui/slots/0/surfaceId' }]);
    expect(issuesOf(compile(await withSurfaces(JSON.stringify({ pages: [] })))))
      .toContainEqual({ code: 'genui_surface_invalid', pointer: '/ui/surfacesPath' });
    expect(issuesOf(compile(await withSurfaces('not json'))))
      .toContainEqual({ code: 'genui_surface_invalid', pointer: '/ui/surfacesPath' });
  });

  it('refuses a snapshot whose bytes changed after capture', async () => {
    const snapshot = await renewals();
    const copy = { ...snapshot, files: snapshot.files.map(file => ({ path: file.path, bytes: new Uint8Array(file.bytes) })) };
    const bytes = copy.files[0]!.bytes;
    bytes[10] = bytes[10]! ^ 1;
    expect(compilePluginProfile([{ snapshot: copy, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root)))
      .toMatchObject({ ok: false, status: 'invalid', issues: [{ code: 'manifest_snapshot_mismatch' }] });

    const renamed = { ...snapshot, pluginId: 'local.creator.someone-else' };
    expect(compilePluginProfile([{ snapshot: renamed, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root)))
      .toMatchObject({ ok: false, status: 'invalid', issues: [{ code: 'manifest_snapshot_mismatch', pointer: '/id' }] });
  });

  describe('across plugins', () => {
    const withExcelSlot = (id: string) => (manifest: Record<string, any>) => {
      manifest.id = id;
      manifest.ui.slots.push({ id: 'sheet', slot: 'workspace.panel', mode: 'builtin', widget: 'officers/excelrs-nsh', whenArtifactMime: XLSX });
    };

    it('refuses the same plugin twice in one Profile', async () => {
      const first = await renewals();
      const second = await renewals(manifest => {
        manifest.version = '0.2.0';
      });
      const result = compilePluginProfile([
        { snapshot: first, approvalGrant: grantFor(first), priority: 0 },
        { snapshot: second, approvalGrant: grantFor(second), priority: 1 },
      ], policyFor(tmp.root));
      expect(result).toMatchObject({ ok: false, status: 'invalid', failedPluginId: RENEWALS });
      expect(issuesOf(result)).toEqual([{ code: 'manifest_cross_plugin_conflict', pointer: '/id' }]);
    });

    it('refuses a second plugin whose toolset key collides on the plugin ID hash', async () => {
      // Two valid plugin IDs whose SHA-256 digests both start with f1ba1c65, found by search.
      const [left, right] = ['local.creator.r9fz', 'local.creator.r1ar4'];
      expect(toolsetKey(left, 'renewals')).toBe('p-f1ba1c65-renewals');
      expect(toolsetKey(right, 'renewals')).toBe('p-f1ba1c65-renewals');
      const first = await renewals(manifest => {
        manifest.id = left;
      });
      const second = await renewals(manifest => {
        manifest.id = right;
      });
      const result = compilePluginProfile([
        { snapshot: first, approvalGrant: grantFor(first), priority: 0 },
        { snapshot: second, approvalGrant: grantFor(second), priority: 1 },
      ], policyFor(tmp.root));
      expect(result).toMatchObject({ ok: false, status: 'invalid', failedPluginId: right });
      expect(issuesOf(result)).toEqual([
        { code: 'manifest_cross_plugin_conflict', pointer: '/toolsets/0' },
        { code: 'manifest_cross_plugin_conflict', pointer: '/operations/0/tool' },
      ]);
      if (!result.ok) expect(result.issues[0]!.detail).toBe(`p-f1ba1c65-renewals is also claimed by ${left} at /toolsets/0`);
    });

    it('keeps Host-reserved toolsets and Skills and the Skill quota', async () => {
      const snapshot = await renewals();
      const bundles = [{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }];
      expect(issuesOf(compilePluginProfile(bundles, policyFor(tmp.root, { reservedToolsetIds: new Set([toolsetKey(RENEWALS, 'renewals')]) }))))
        .toEqual([{ code: 'manifest_cross_plugin_conflict', pointer: '/toolsets/0' }]);
      expect(issuesOf(compilePluginProfile(bundles, policyFor(tmp.root, { reservedHostSkillIds: new Set([`${RENEWALS}.renewal-summary`]) }))))
        .toEqual([{ code: 'manifest_cross_plugin_conflict', pointer: '/skills/0' }]);
      const full = new Set(Array.from({ length: 64 }, (_, index) => `host.skill-${index}`));
      expect(issuesOf(compilePluginProfile(bundles, policyFor(tmp.root, { reservedHostSkillIds: full }))))
        .toEqual([{ code: 'skill_registry_capacity_exceeded', pointer: '/skills/0' }]);
    });

    it('gives a shared slot trigger to the higher priority and refuses a tie', async () => {
      const first = await renewals(withExcelSlot('local.creator.renewals-a'));
      const second = await renewals(withExcelSlot('local.creator.renewals-b'));
      const tie = compilePluginProfile([
        { snapshot: first, approvalGrant: grantFor(first), priority: 1 },
        { snapshot: second, approvalGrant: grantFor(second), priority: 1 },
      ], policyFor(tmp.root));
      expect(tie).toMatchObject({ ok: false, status: 'invalid', failedPluginId: 'local.creator.renewals-b' });
      expect(issuesOf(tie)).toEqual([{ code: 'manifest_cross_plugin_conflict', pointer: '/ui/slots/1' }]);

      const ordered = profileOf(compilePluginProfile([
        { snapshot: first, approvalGrant: grantFor(first), priority: 1 },
        { snapshot: second, approvalGrant: grantFor(second), priority: 2 },
      ], policyFor(tmp.root)));
      expect(ordered.activeUiSlots.map(slot => slot.slotBindingId)).toEqual([
        'local.creator.renewals-a/renewals-card', 'local.creator.renewals-b/renewals-card', 'local.creator.renewals-b/sheet',
      ]);

      // A slot the person did not approve does not compete for the trigger.
      const unapproved = profileOf(compilePluginProfile([
        { snapshot: first, approvalGrant: grantFor(first), priority: 1 },
        { snapshot: second, approvalGrant: grantFor(second, { approvedSlotIds: ['renewals-card'] }), priority: 1 },
      ], policyFor(tmp.root)));
      expect(unapproved.activeUiSlots.map(slot => slot.slotBindingId)).toContain('local.creator.renewals-a/sheet');
      expect(unapproved.activeUiSlots.map(slot => slot.slotBindingId)).not.toContain('local.creator.renewals-b/sheet');
    });

    it('compiles two plugins side by side with their own namespaces', async () => {
      const equity = await research();
      const contracts = await renewals();
      const reviewed = new Set([...reviewKeys(equity), ...reviewKeys(contracts)]);
      const profile = profileOf(compilePluginProfile([
        { snapshot: equity, approvalGrant: grantFor(equity), priority: 0 },
        { snapshot: contracts, approvalGrant: grantFor(contracts), priority: 0 },
      ], policyFor(tmp.root, { reviewedReadBindings: reviewed, reviewedSnapshotBindings: reviewed })));
      expect(profile.connectedToolsets.map(toolset => toolset.toolsetId)).toEqual([
        toolsetKey(RESEARCH, 'equity-data'), toolsetKey(RESEARCH, 'research-notes'), toolsetKey(RENEWALS, 'renewals'),
      ]);
      expect(Object.keys(profile.daemonSkills).sort()).toEqual([`${RESEARCH}.statement-audit`, `${RENEWALS}.renewal-summary`]);
      const loopback = profile.previewOperations.find(operation => operation.id === 'renewals-due');
      expect(loopback).toMatchObject({ location: 'device', custody: 'none', needs: [] });
      // Local and shared plugins never become evidence sources.
      expect(profile.hostDeclarations.snapshotSources.map(source => source.server)).toEqual([toolsetKey(RESEARCH, 'equity-data')]);
    });
  });

  it('refuses a policy that cannot describe the Host', () => {
    expect(() => compilePluginProfile([], policyFor(tmp.root, { genUi: undefined }))).toThrow(TypeError);
    expect(() => compilePluginProfile([], policyFor(tmp.root, { snapshotStoreRoot: 'relative/store' }))).toThrow(TypeError);
    expect(compilePluginProfile([], policyFor(tmp.root))).toMatchObject({ ok: true, status: 'ready' });
  });
});
