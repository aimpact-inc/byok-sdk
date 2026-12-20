import type { PluginToolsetDeclaration } from '@byok-sdk/protocol/plugin-manifest';
import {
  checkPluginBundle, pluginOperationReviewKey, pluginToolsetId, sha256Hex, type CheckedPluginBundle,
} from './compile.js';
import { pointerOf } from './issues.js';
import { PLUGIN_TOOL_FIXTURES_DIR } from './snapshot.js';
import type {
  CompiledPluginTool, CompiledUserPluginToolset, CompileSessionPreviewResult, HostPluginPolicy, PluginBundleInput,
  PluginPreviewFixtureCase, PluginPreviewLiveReads, PluginPreviewOverlay, PluginPreviewPolicy, PluginPreviewTool,
  PluginPreviewToolset,
} from './types.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkPreviewPolicy(preview: PluginPreviewPolicy): void {
  // These two are part of the type; a Host that passes anything else has a bug, and nothing is compiled for it.
  if (preview.allowExternalWrites !== false || preview.allowRoutines !== false) {
    throw new TypeError('A session preview never allows external writes or routines');
  }
  if (typeof preview.sessionId !== 'string' || preview.sessionId === '' || typeof preview.draftLineageId !== 'string' || preview.draftLineageId === '') {
    throw new TypeError('PluginPreviewPolicy needs a session and a draft lineage');
  }
  if (!Number.isSafeInteger(preview.expiresAt)) throw new TypeError('PluginPreviewPolicy.expiresAt must be Unix ms');
}

/** The fixture cases of one tool. Stage 3 already checked their shape. */
function fixturesOf(checked: CheckedPluginBundle, toolset: string, tool: string): readonly PluginPreviewFixtureCase[] {
  const bytes = checked.files.get(`${PLUGIN_TOOL_FIXTURES_DIR}/${toolset}/${tool}.json`);
  if (bytes === undefined) return Object.freeze([]);
  const document = JSON.parse(decoder.decode(bytes)) as { readonly cases: readonly PluginPreviewFixtureCase[] };
  return Object.freeze(document.cases.map(item => Object.freeze({ input: item.input, result: item.result })));
}

/** What one toolset declares it reaches: hosts and secret references. */
function declaredReach(toolset: PluginToolsetDeclaration): { readonly hosts: readonly string[]; readonly secrets: readonly string[] } {
  if (toolset.transport === 'http') {
    return { hosts: [new URL(toolset.url).hostname], secrets: toolset.auth.secretKey === undefined ? [] : [toolset.auth.secretKey] };
  }
  return {
    hosts: toolset.permissions?.network?.hosts ?? [],
    secrets: [...new Set((toolset.credentials ?? []).map(credential => credential.secret))],
  };
}

/**
 * The live reads of one toolset: its own declaration intersected with the grant, never anything another toolset
 * declared. An http toolset has one origin and at most one secret, so it is live only when both are granted. A stdio
 * toolset keeps the granted hosts and the credentials whose secret and host are both granted, and no file access.
 */
function liveReads(
  checked: CheckedPluginBundle, policy: HostPluginPolicy, preview: PluginPreviewPolicy, toolset: PluginToolsetDeclaration,
  reads: readonly CompiledPluginTool[],
): PluginPreviewLiveReads | undefined {
  const operations = new Set(preview.approvedReadOperationIds);
  const hosts = new Set(preview.approvedNetworkHosts);
  const secrets = new Set(preview.approvedSecretRefs);
  const granted = reads.filter(read => operations.has(read.operationId));
  if (granted.length === 0) return undefined;
  const declared = declaredReach(toolset);
  const origins = declared.hosts.filter(host => hosts.has(host));
  const secretRefs = declared.secrets.filter(secret => secrets.has(secret));
  let launchSpec: CompiledUserPluginToolset['launchSpec'];
  if (toolset.transport === 'http') {
    if (origins.length !== declared.hosts.length || secretRefs.length !== declared.secrets.length) return undefined;
    launchSpec = Object.freeze({ transport: 'http' as const, url: toolset.url, auth: toolset.auth });
  } else {
    if (origins.length === 0) return undefined;
    const reachable = new Set(origins);
    const credentialBindings = (toolset.credentials ?? []).filter(credential => secrets.has(credential.secret) && reachable.has(credential.host));
    launchSpec = Object.freeze({
      transport: 'stdio' as const, runtime: toolset.runtime, immutableSnapshotId: checked.snapshot.contentDigest,
      entryRelativePath: toolset.entry.slice(2),
      // A preview leaves nothing behind: no plugin data and no task workspace.
      sandboxPermissions: Object.freeze({
        network: Object.freeze({ hosts: Object.freeze(origins) }),
        filesystem: Object.freeze({ pluginData: 'none' as const, taskWorkspace: 'none' as const }),
        ...(toolset.permissions?.limits === undefined ? {} : { limits: toolset.permissions.limits }),
      }),
      credentialBindings: Object.freeze(credentialBindings),
    });
  }
  const toolsetId = pluginToolsetId(checked.manifest.id, toolset.id);
  const connectionId = sha256Hex({
    v: 1, preview: true, productId: policy.productId, profileId: policy.profileId, sessionId: preview.sessionId,
    lineageId: preview.draftLineageId, pluginId: checked.manifest.id, contentDigest: checked.snapshot.contentDigest, toolsetId,
    runtime: toolset.transport === 'stdio' ? toolset.runtime : 'http', expiresAt: preview.expiresAt,
    operations: granted.map(read => read.operationId), origins, secretRefs,
  });
  return Object.freeze({
    operationIds: Object.freeze(granted.map(read => read.operationId)),
    origins: Object.freeze(origins),
    secretRefs: Object.freeze(launchSpec.transport === 'http' ? secretRefs : [...new Set(launchSpec.credentialBindings.map(binding => binding.secret))]),
    toolset: Object.freeze({
      connectionId, toolsetId, serverName: toolsetId, pluginId: checked.manifest.id, localToolsetId: toolset.id,
      contentDigest: checked.snapshot.contentDigest, attachment: 'selectable' as const, bots: Object.freeze([]),
      tools: Object.freeze(granted), launchSpec,
    }),
  });
}

/**
 * The session overlay of one draft (manifest proposal §4 item 6). Pure, like `compilePluginProfile`, and checked by
 * the same Stages 1–4; any persistent approval on `bundle` is ignored. The snapshot must be the one `preview` names,
 * by content digest, and its manifest must ask for the access `preview` names, by capability digest; otherwise the
 * result is `invalid` or `needs_reapproval`.
 *
 * Every toolset replays its fixtures. A read becomes live only when the grant names it and covers what its toolset
 * declares, intersected per toolset. The overlay holds no write operation and no routine, so neither can run.
 */
export function compileSessionPreview(
  bundle: PluginBundleInput, policy: HostPluginPolicy, preview: PluginPreviewPolicy,
): CompileSessionPreviewResult {
  checkPreviewPolicy(preview);
  const pluginId = bundle.snapshot.pluginId;
  if (bundle.snapshot.contentDigest !== preview.contentDigest) {
    return { ok: false, status: 'invalid', failedPluginId: pluginId, issues: [{ code: 'manifest_snapshot_mismatch', pointer: '', detail: 'the snapshot is not the one this preview was built for' }] };
  }
  const checked = checkPluginBundle(bundle, policy);
  if ('ok' in checked) return checked;
  if (checked.capabilityDigest !== preview.capabilityDigest) {
    return { ok: false, status: 'needs_reapproval', failedPluginId: pluginId, issues: [{ code: 'manifest_reapproval_required', pointer: '', detail: 'the plugin asks for different access than this preview was built for' }] };
  }
  const { manifest, skipped, snapshot } = checked;
  const operations = manifest.operations ?? [];
  const live = (index: number) => !skipped.has(pointerOf('operations', index));
  const toolsets: PluginPreviewToolset[] = [];
  (manifest.toolsets ?? []).forEach((toolset, index) => {
    if (skipped.has(pointerOf('toolsets', index))) return;
    const toolsetId = pluginToolsetId(manifest.id, toolset.id);
    const reads = operations.flatMap((operation, position) => (operation.toolset === toolset.id && operation.effect === 'read' && live(position) ? [operation] : []));
    const tools: PluginPreviewTool[] = reads.map(operation => Object.freeze({
      operationId: operation.id, tool: operation.tool, description: operation.description, inputSchema: operation.inputSchema,
      ...(operation.label === undefined ? {} : { label: operation.label }),
      fixtures: fixturesOf(checked, toolset.id, operation.tool),
    }));
    const compiled: CompiledPluginTool[] = reads.map(operation => Object.freeze({
      operationId: operation.id, tool: operation.tool, description: operation.description, inputSchema: operation.inputSchema,
      effect: 'read' as const, reviewKey: pluginOperationReviewKey(snapshot, operation),
      ...(operation.requests === undefined ? {} : { requests: operation.requests }),
    }));
    const granted = liveReads(checked, policy, preview, toolset, compiled);
    toolsets.push(Object.freeze({
      toolsetId, serverName: toolsetId, localToolsetId: toolset.id, mode: 'fixture' as const, tools: Object.freeze(tools),
      ...(granted === undefined ? {} : { live: granted }),
    }));
  });
  const overlay: PluginPreviewOverlay = Object.freeze({
    sessionId: preview.sessionId,
    draftLineageId: preview.draftLineageId,
    pluginId: manifest.id,
    version: manifest.version,
    contentDigest: snapshot.contentDigest,
    capabilityDigest: checked.capabilityDigest,
    expiresAt: preview.expiresAt,
    snapshot,
    toolsets: Object.freeze(toolsets),
    withheld: Object.freeze({
      writes: Object.freeze(operations.filter(operation => operation.effect === 'write').map(operation => operation.id)),
      routines: Object.freeze((manifest.routines ?? []).map(routine => routine.id)),
    }),
    degradedNotices: Object.freeze(checked.notices.map(notice => Object.freeze({ ...notice }))),
  });
  return { ok: true, status: overlay.degradedNotices.length === 0 ? 'ready' : 'degraded', overlay };
}
