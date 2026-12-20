import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  compilePluginProfile, compileSessionPreview, pluginCapabilityDigest, type CompileSessionPreviewResult,
  type PluginBundleSnapshot, type PluginPreviewOverlay, type PluginPreviewPolicy,
} from '../plugin-profile/index.js';
import {
  A1_DEFAULT, copyBundle, FIXTURES, grantFor, manifestOf, policyFor, profileOf, reviewKeys, snapshotOf, tempRoot,
  type TempRoot,
} from './plugin-profile-support.js';

const EXPIRES = Date.UTC(2026, 11, 20, 12, 0, 0);

let tmp: TempRoot;
beforeEach(() => {
  tmp = tempRoot();
});
afterEach(() => {
  tmp.cleanup();
});

async function renewals(edit?: (manifest: Record<string, any>) => void): Promise<PluginBundleSnapshot> {
  return snapshotOf(edit === undefined ? path.join(FIXTURES, 'contract-renewals') : copyBundle('contract-renewals', tmp.root, edit), 'local-creator');
}

async function research(edit?: (manifest: Record<string, any>) => void): Promise<PluginBundleSnapshot> {
  return snapshotOf(edit === undefined ? path.join(FIXTURES, 'equity-research') : copyBundle('equity-research', tmp.root, edit), 'official-index');
}

function previewOf(snapshot: PluginBundleSnapshot, overrides: Partial<PluginPreviewPolicy> = {}): PluginPreviewPolicy {
  return {
    sessionId: 'session-a', draftLineageId: 'lineage-1', capabilityDigest: pluginCapabilityDigest(manifestOf(snapshot)),
    contentDigest: snapshot.contentDigest, expiresAt: EXPIRES, approvedReadOperationIds: [], approvedNetworkHosts: [],
    approvedSecretRefs: [], allowExternalWrites: false, allowRoutines: false, ...overrides,
  };
}

function overlayOf(result: CompileSessionPreviewResult): PluginPreviewOverlay {
  if (!result.ok) throw new Error(`preview failed: ${result.status} ${JSON.stringify(result.issues)}`);
  return result.overlay;
}

/** The toolset names the installed loader derives, so these tests never spell the derivation out. */
function installedToolsetIds(snapshot: PluginBundleSnapshot, policy = policyFor(tmp.root, { reviewedReadBindings: reviewKeys(snapshot) })) {
  const profile = profileOf(compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policy));
  return new Map(profile.connectedToolsets.map(toolset => [toolset.localToolsetId, toolset.toolsetId]));
}

describe('compileSessionPreview', () => {
  it('replays fixtures in every toolset and leaves out routines and writes', async () => {
    const snapshot = await renewals();
    const overlay = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(snapshot)));

    expect(overlay).toMatchObject({
      sessionId: 'session-a', draftLineageId: 'lineage-1', pluginId: 'local.creator.contract-renewals',
      contentDigest: snapshot.contentDigest, expiresAt: EXPIRES, withheld: { writes: [], routines: ['weekday-renewals'] },
    });
    const [toolset] = overlay.toolsets;
    expect(overlay.toolsets).toHaveLength(1);
    expect(toolset!.toolsetId).toBe(installedToolsetIds(snapshot, A1_DEFAULT(tmp.root, { reviewedReadBindings: reviewKeys(snapshot) })).get('renewals'));
    expect(toolset!.serverName).toBe(toolset!.toolsetId);
    expect(toolset!.mode).toBe('fixture');
    expect(toolset!.live).toBeUndefined();
    expect(toolset!.tools.map(tool => [tool.operationId, tool.tool, tool.fixtures.length])).toEqual([['renewals-due', 'renewals_due', 1]]);
    expect(toolset!.tools[0]!.fixtures[0]!.input).toEqual({ days: 30 });
    expect(Object.isFrozen(overlay) && Object.isFrozen(overlay.toolsets)).toBe(true);
  });

  it('ignores any persistent approval', async () => {
    const snapshot = await renewals();
    const stale = grantFor(snapshot, { approvedCapabilityDigest: 'other', approvedNetworkHosts: [] });
    const result = compileSessionPreview({ snapshot, approvalGrant: stale, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(snapshot));
    expect(result.ok).toBe(true);
    expect(overlayOf(result).toolsets[0]!.live).toBeUndefined();
  });

  it('refuses a snapshot other than the one the preview names', async () => {
    const snapshot = await renewals();
    const result = compileSessionPreview({ snapshot, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(snapshot, { contentDigest: '0'.repeat(64) }));
    expect(result).toMatchObject({ ok: false, status: 'invalid', issues: [{ code: 'manifest_snapshot_mismatch' }] });
  });

  it('keeps a copy-only edit and refuses one that asks for more access', async () => {
    const original = await renewals();
    const copy = await renewals(manifest => {
      manifest.operations[0].description = 'List contracts due soon.';
    });
    expect(copy.contentDigest).not.toBe(original.contentDigest);
    const kept = compileSessionPreview({ snapshot: copy, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(copy, { capabilityDigest: previewOf(original).capabilityDigest }));
    expect(overlayOf(kept).toolsets[0]!.tools[0]!.description).toBe('List contracts due soon.');

    const wider = await renewals(manifest => {
      manifest.toolsets[0].url = 'https://renewals.example.com/mcp';
    });
    const refused = compileSessionPreview({ snapshot: wider, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(wider, { capabilityDigest: previewOf(original).capabilityDigest }));
    expect(refused).toMatchObject({ ok: false, status: 'needs_reapproval', issues: [{ code: 'manifest_reapproval_required' }] });
  });

  it('reports the same Stage 1–4 failures as the loader', async () => {
    const snapshot = await renewals(manifest => {
      manifest.requires = ['mcpHub', 'runtime.uvPython'];
    });
    const result = compileSessionPreview({ snapshot, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(snapshot));
    const installed = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], A1_DEFAULT(tmp.root));
    expect(result).toEqual(installed);
    expect(result.ok).toBe(false);
  });

  it('makes a read live only within its own toolset’s declaration', async () => {
    const snapshot = await research();
    const policy = policyFor(tmp.root);
    const ids = installedToolsetIds(snapshot, policyFor(tmp.root, { reviewedReadBindings: reviewKeys(snapshot) }));
    const everything = ['compute-dcf', 'verify-note', 'publish-note'];

    // The data host and its token: only the stdio toolset that declares them goes live.
    const data = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, policy, previewOf(snapshot, {
      approvedReadOperationIds: everything, approvedNetworkHosts: ['api.tushare.pro'], approvedSecretRefs: ['TUSHARE_TOKEN'],
    })));
    const byLocal = new Map(data.toolsets.map(toolset => [toolset.localToolsetId, toolset]));
    expect(byLocal.get('equity-data')!.toolsetId).toBe(ids.get('equity-data'));
    expect(byLocal.get('research-notes')!.toolsetId).toBe(ids.get('research-notes'));
    const live = byLocal.get('equity-data')!.live!;
    expect(live).toMatchObject({ operationIds: ['compute-dcf'], origins: ['api.tushare.pro'], secretRefs: ['TUSHARE_TOKEN'] });
    expect(live.toolset.toolsetId).toBe(ids.get('equity-data'));
    expect(live.toolset.tools.map(tool => [tool.operationId, tool.effect])).toEqual([['compute-dcf', 'read']]);
    expect(live.toolset.bots).toEqual([]);
    expect(live.toolset.launchSpec).toMatchObject({
      transport: 'stdio',
      sandboxPermissions: { network: { hosts: ['api.tushare.pro'] }, filesystem: { pluginData: 'none', taskWorkspace: 'none' } },
      credentialBindings: [{ secret: 'TUSHARE_TOKEN', host: 'api.tushare.pro' }],
    });
    expect(byLocal.get('research-notes')!.live).toBeUndefined();
    // The write is never a preview tool, granted or not.
    expect(data.toolsets.flatMap(toolset => toolset.tools.map(tool => tool.operationId))).toEqual(['compute-dcf', 'verify-note']);
    expect(data.withheld.writes).toEqual(['publish-note']);

    // The notes host alone: the token approved above does not travel to another toolset.
    const notes = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, policy, previewOf(snapshot, {
      approvedReadOperationIds: everything, approvedNetworkHosts: ['notes.example.com'], approvedSecretRefs: ['TUSHARE_TOKEN'],
    })));
    const notesById = new Map(notes.toolsets.map(toolset => [toolset.localToolsetId, toolset]));
    expect(notesById.get('equity-data')!.live).toBeUndefined();
    expect(notesById.get('research-notes')!.live).toMatchObject({ operationIds: ['verify-note'], origins: ['notes.example.com'], secretRefs: [] });
    expect(notesById.get('research-notes')!.live!.toolset.launchSpec).toMatchObject({ transport: 'http', url: 'https://notes.example.com/mcp' });
  });

  it('keeps a stdio credential only when both its secret and its host are granted', async () => {
    const snapshot = await research(manifest => {
      manifest.toolsets[0].permissions.network.hosts = ['api.tushare.pro', 'static.tushare.pro'];
    });
    const overlay = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, policyFor(tmp.root), previewOf(snapshot, {
      approvedReadOperationIds: ['compute-dcf'], approvedNetworkHosts: ['static.tushare.pro'], approvedSecretRefs: ['TUSHARE_TOKEN'],
    })));
    const live = overlay.toolsets.find(toolset => toolset.localToolsetId === 'equity-data')!.live!;
    expect(live).toMatchObject({ origins: ['static.tushare.pro'], secretRefs: [] });
    expect(live.toolset.launchSpec).toMatchObject({ credentialBindings: [] });
  });

  it('needs every declared reach of an http toolset before it goes live', async () => {
    const snapshot = await renewals(manifest => {
      manifest.toolsets[0].auth = { kind: 'bearer-secret', secretKey: 'RENEWALS_TOKEN' };
      manifest.secrets = [{ key: 'RENEWALS_TOKEN', title: 'Renewals token' }];
      manifest.requires = [...manifest.requires, 'secretStore'];
    });
    const without = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(snapshot, {
      approvedReadOperationIds: ['renewals-due'], approvedNetworkHosts: ['127.0.0.1'],
    })));
    expect(without.toolsets[0]!.live).toBeUndefined();
    const withSecret = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, A1_DEFAULT(tmp.root), previewOf(snapshot, {
      approvedReadOperationIds: ['renewals-due'], approvedNetworkHosts: ['127.0.0.1'], approvedSecretRefs: ['RENEWALS_TOKEN'],
    })));
    expect(withSecret.toolsets[0]!.live).toMatchObject({ operationIds: ['renewals-due'], origins: ['127.0.0.1'], secretRefs: ['RENEWALS_TOKEN'] });
  });

  it('names the preview in the live connection, apart from the installed one', async () => {
    const snapshot = await renewals();
    const grant = { approvedReadOperationIds: ['renewals-due'], approvedNetworkHosts: ['127.0.0.1'] };
    const policy = A1_DEFAULT(tmp.root);
    const a = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, policy, previewOf(snapshot, grant))).toolsets[0]!.live!.toolset;
    const b = overlayOf(compileSessionPreview({ snapshot, priority: 0 }, policy, previewOf(snapshot, { ...grant, sessionId: 'session-b' }))).toolsets[0]!.live!.toolset;
    const installed = profileOf(compilePluginProfile(
      [{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], A1_DEFAULT(tmp.root, { reviewedReadBindings: reviewKeys(snapshot) }),
    )).connectedToolsets[0]!;
    expect(new Set([a.connectionId, b.connectionId, installed.connectionId]).size).toBe(3);
    expect(a.toolsetId).toBe(installed.toolsetId);
  });

  it('refuses a policy that would allow writes or routines', async () => {
    const snapshot = await renewals();
    const unsafe = { ...previewOf(snapshot), allowExternalWrites: true } as unknown as PluginPreviewPolicy;
    expect(() => compileSessionPreview({ snapshot, priority: 0 }, A1_DEFAULT(tmp.root), unsafe)).toThrow(TypeError);
    const routines = { ...previewOf(snapshot), allowRoutines: true } as unknown as PluginPreviewPolicy;
    expect(() => compileSessionPreview({ snapshot, priority: 0 }, A1_DEFAULT(tmp.root), routines)).toThrow(TypeError);
  });
});
