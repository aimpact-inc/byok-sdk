import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ByokPluginManifest, HostCapabilityDependency, PluginTrustDomain } from '@byok-sdk/protocol/plugin-manifest';
import type { SkillRegistry } from '../daemon/skill-registry.js';
import {
  pluginCapabilityDigest, pluginOperationReviewKey, snapshotPluginBundle,
  type CompiledPluginProfile, type CompilePluginProfileResult, type HostPluginPolicy, type PluginBundleSnapshot,
  type PluginGenUiValidator, type PluginSkillsDaemon, type UserPluginApprovalGrant,
} from '../plugin-profile/index.js';

export const FIXTURES = fileURLToPath(new URL('./fixtures/plugin-profile/', import.meta.url));

export const EVERY_CAPABILITY: readonly HostCapabilityDependency[] = [
  'secretStore', 'mcpHub', 'skillSelection', 'routines', 'genUi', 'dynamicNshpkgUi',
  'runtime.byokNode', 'runtime.byokNodeTs', 'runtime.uvPython',
  'officeEditors.excel', 'officeEditors.word', 'officeEditors.pdf',
];

/** The Personal Host desktop in Phase A1: no verified script runner, no dynamic panels. */
export const A1_DESKTOP_CAPABILITIES: readonly HostCapabilityDependency[] = [
  'secretStore', 'mcpHub', 'skillSelection', 'routines', 'genUi',
  'officeEditors.excel', 'officeEditors.word', 'officeEditors.pdf',
];

export const genUi: PluginGenUiValidator = {
  catalogs: new Map([
    ['aimpact-inc/nsh-dev-ui/dev/v1', new Set(['StructuredDetails', 'MetricCards'])],
    ['aimpact-inc/fin-ui/finance/v1', new Set(['ValuationSensitivity'])],
  ]),
  checkSurfaces(document) {
    const surfaces = (document as { surfaces?: unknown }).surfaces;
    if (!Array.isArray(surfaces)) return { ok: false, detail: 'has no surfaces list' };
    return { ok: true, surfaceIds: surfaces.map(surface => String((surface as { id?: unknown }).id)) };
  },
  checkLeafProps(_catalogId, component, props) {
    if (component === 'StructuredDetails' && !Array.isArray(props)) return 'must be a list of rows';
    return undefined;
  },
};

/**
 * A plugin toolset's key and MCP server name, spelled out apart from the compiler:
 * `p-<first 8 hex of sha256(plugin ID)>-<toolset ID>`.
 */
export function toolsetKey(pluginId: string, toolset: string): string {
  return `p-${createHash('sha256').update(pluginId).digest('hex').slice(0, 8)}-${toolset}`;
}

export interface TempRoot {
  readonly root: string;
  cleanup(): void;
}

export function tempRoot(): TempRoot {
  const root = mkdtempSync(path.join(os.tmpdir(), 'plugin-profile-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Copy a fixture bundle into `into` and optionally edit its manifest. */
export function copyBundle(name: string, into: string, edit?: (manifest: Record<string, any>) => void): string {
  const target = path.join(into, `${name}-${Math.random().toString(16).slice(2)}`);
  cpSync(path.join(FIXTURES, name), target, { recursive: true });
  if (edit !== undefined) {
    const file = path.join(target, 'byok.plugin.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
    edit(manifest);
    writeFileSync(file, JSON.stringify(manifest, null, 2));
  }
  return target;
}

export async function snapshotOf(directory: string, trustDomain: PluginTrustDomain): Promise<PluginBundleSnapshot> {
  const result = await snapshotPluginBundle(directory, { trustDomain });
  if (!result.ok) throw new Error(`snapshot failed: ${JSON.stringify(result.issues)}`);
  return result.snapshot;
}

export function profileOf(result: CompilePluginProfileResult): CompiledPluginProfile {
  if (!result.ok) throw new Error(`compile failed: ${result.status} ${JSON.stringify(result.issues)}`);
  return result.profile;
}

export function issuesOf(result: CompilePluginProfileResult): { readonly code: string; readonly pointer: string }[] {
  if (result.ok) throw new Error('compile unexpectedly succeeded');
  return result.issues.map(issue => ({ code: issue.code, pointer: issue.pointer }));
}

export function manifestOf(snapshot: PluginBundleSnapshot): ByokPluginManifest {
  const bytes = snapshot.files.find(file => file.path === 'byok.plugin.json')!.bytes;
  return JSON.parse(new TextDecoder().decode(bytes)) as ByokPluginManifest;
}

/** Review keys of every read operation in the snapshots. */
export function reviewKeys(...snapshots: readonly PluginBundleSnapshot[]): Set<string> {
  return new Set(snapshots.flatMap(snapshot => (manifestOf(snapshot).operations ?? [])
    .filter(operation => operation.effect === 'read')
    .map(operation => pluginOperationReviewKey(snapshot, operation))));
}

export function policyFor(storeRoot: string, overrides: Partial<HostPluginPolicy> = {}): HostPluginPolicy {
  return {
    hostKind: 'personal-desktop',
    productId: 'desktop-bot-app',
    profileId: 'profile-1',
    hostByokVersion: '0.57.0',
    nshRuntimeVersion: '0.10.1',
    availableCapabilities: new Set(EVERY_CAPABILITY),
    verifiedPluginScriptRunner: true,
    reviewedReadBindings: new Set(),
    reviewedSnapshotBindings: new Set(),
    reservedHostSkillIds: new Set(),
    reservedToolsetIds: new Set(),
    reservedReportKinds: new Set(),
    snapshotStoreRoot: path.join(storeRoot, 'snapshots'),
    genUi,
    ...overrides,
  };
}

export const A1_DEFAULT = (storeRoot: string, overrides: Partial<HostPluginPolicy> = {}): HostPluginPolicy => policyFor(storeRoot, {
  availableCapabilities: new Set(A1_DESKTOP_CAPABILITIES),
  verifiedPluginScriptRunner: false,
  ...overrides,
});

/** Approve everything a snapshot asks for. */
export function grantFor(snapshot: PluginBundleSnapshot, overrides: Partial<UserPluginApprovalGrant> = {}): UserPluginApprovalGrant {
  const manifest = manifestOf(snapshot);
  const toolsets = manifest.toolsets ?? [];
  const hosts = toolsets.flatMap(toolset => (toolset.transport === 'http'
    ? [new URL(toolset.url).hostname]
    : [...(toolset.permissions?.network?.hosts ?? [])]));
  const secrets = Object.fromEntries(toolsets.map(toolset => [toolset.id, toolset.transport === 'http'
    ? (toolset.auth.secretKey === undefined ? [] : [toolset.auth.secretKey])
    : (toolset.credentials ?? []).map(credential => credential.secret)]));
  return {
    pluginId: manifest.id,
    approvedVersion: manifest.version,
    approvedContentDigest: snapshot.contentDigest,
    approvedCapabilityDigest: pluginCapabilityDigest(manifest),
    ...(manifest.author?.publicKeyFingerprint === undefined ? {} : { authorPublicKeyFingerprint: manifest.author.publicKeyFingerprint }),
    approvedNetworkHosts: hosts,
    approvedSecretRefsByToolset: secrets,
    approvedSlotIds: (manifest.ui?.slots ?? []).map(slot => slot.id),
    approvalRevision: 'revision-1',
    approvedFilesystem: { pluginData: 'read-write', taskWorkspace: 'read-write' },
    approvedBotsByToolset: Object.fromEntries(toolsets.map(toolset => [toolset.id, ['bot-research']])),
    enabledRoutineIds: (manifest.routines ?? []).map(routine => routine.id),
    ...overrides,
  };
}

/** Write a SKILL.md into `folder`, creating it. `extraFrontmatter` lines go before the closing `---`. */
export function writeSkill(folder: string, name: string, extraFrontmatter: readonly string[] = []): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'SKILL.md'), [
    '---', `name: ${name}`, `description: How to use ${name}.`, ...extraFrontmatter, '---', '', `# ${name}`, '',
  ].join('\n'));
}

/** A daemon backed by a real Skill registry that records the revision each reload expected. */
export function registryDaemon(registry: SkillRegistry): { readonly daemon: PluginSkillsDaemon; readonly reloads: string[] } {
  const reloads: string[] = [];
  return {
    reloads,
    daemon: {
      status: () => ({ skills: registry.status() }),
      reloadSkills(skills, expectedRevision) {
        reloads.push(expectedRevision);
        return registry.reload(skills, expectedRevision);
      },
    },
  };
}
