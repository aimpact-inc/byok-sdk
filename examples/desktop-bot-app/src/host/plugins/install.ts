/**
 * Install sources, approvals and the install card (#3411, PRD §6.2 steps 4–5). Pure functions over a captured
 * snapshot: what the card says, which grant an approval records, and which grant an update carries over. Whether an
 * update needs the card again is the compiler's decision (Stage 5 `needs_reapproval`), not this file's.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PLUGIN_MANIFEST_FILE, pluginCapabilityDigest, pluginOperationReviewKey, snapshotPluginBundle,
  type CompilePluginProfileResult, type PluginBundleSnapshot, type PluginDegradedNotice, type UserPluginApprovalGrant,
} from '@byok-sdk/client/plugin-profile';
import {
  parsePluginManifest, type ByokPluginManifest, type PluginManifestIssue, type PluginTrustDomain,
} from '@byok-sdk/protocol/plugin-manifest';
import type { InstalledPlugin, InstalledPluginSource, PluginInstallApproval } from './store.ts';
import { pluginSecretName } from './toolsets.ts';
import type { PluginBlock, PluginCard, PluginConsequence, PluginKeyView } from './types.ts';

/** Plugins whose ID starts with this come from the official index; every other bundled or chosen one is local. */
const OFFICIAL_PREFIX = 'com.aimpact.';

const decoder = new TextDecoder('utf-8', { fatal: true });

/** The manifest of a captured snapshot. Capture already ran Stage 1 on these bytes, so a failure here is a bug. */
export function manifestOf(snapshot: PluginBundleSnapshot): Readonly<ByokPluginManifest> {
  const bytes = snapshot.files.find(file => file.path === PLUGIN_MANIFEST_FILE)?.bytes;
  const parsed = parsePluginManifest(bytes === undefined ? undefined : JSON.parse(decoder.decode(bytes)), { trustDomain: snapshot.trustDomain });
  if (!parsed.ok) throw new Error(`The snapshot of ${snapshot.pluginId} has no valid manifest`);
  return parsed.manifest;
}

/** A bundled plugin is named by its folder, a direct child of the bundled root. */
const BUNDLED_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** The trust domain a bundled plugin installs from: the official index for its official IDs, local otherwise. */
async function bundledTrustDomain(folder: string): Promise<PluginTrustDomain> {
  try {
    const raw = JSON.parse(await readFile(path.join(folder, PLUGIN_MANIFEST_FILE), 'utf8')) as { id?: unknown };
    return typeof raw.id === 'string' && raw.id.startsWith(OFFICIAL_PREFIX) ? 'official-index' : 'local-creator';
  } catch {
    // Stage 1 reports the unreadable manifest.
    return 'local-creator';
  }
}

export type CaptureResult =
  | { readonly ok: true; readonly snapshot: PluginBundleSnapshot; readonly manifest: Readonly<ByokPluginManifest> }
  | { readonly ok: false; readonly issues: readonly PluginManifestIssue[] | readonly string[] };

/** A source the Host reads files from; a Creator draft's files come from its offer instead. */
export type FileSource = Exclude<InstalledPluginSource, { readonly kind: 'creator' }>;

/** The Creator lineage a source installs, if any. A folder or a shipped plugin has none. */
export const lineageOf = (source: InstalledPluginSource): string | undefined => (source.kind === 'creator' ? source.lineageId : undefined);

/** Stage 1 and the Stage 3 capture of a plugin from where it is installed from. A chosen folder is always local. */
export async function capturePlugin(source: FileSource, bundledRoot: string | undefined): Promise<CaptureResult> {
  let folder: string;
  let trustDomain: PluginTrustDomain;
  if (source.kind === 'folder') {
    if (!path.isAbsolute(source.path)) return { ok: false, issues: ['the folder path is not absolute'] };
    folder = source.path;
    trustDomain = 'local-creator';
  } else {
    if (bundledRoot === undefined) return { ok: false, issues: ['this app ships no plugins'] };
    if (!BUNDLED_NAME.test(source.name)) return { ok: false, issues: ['a bundled plugin is named by its folder'] };
    folder = path.join(bundledRoot, source.name);
    trustDomain = await bundledTrustDomain(folder);
  }
  const captured = await snapshotPluginBundle(folder, { trustDomain });
  if (!captured.ok) return { ok: false, issues: captured.issues };
  return { ok: true, snapshot: captured.snapshot, manifest: manifestOf(captured.snapshot) };
}

/** The plugins this app ships, with their names. A folder that is not a plugin is left out. */
export async function bundledPlugins(bundledRoot: string | undefined): Promise<readonly { readonly name: string; readonly pluginId: string; readonly title: string }[]> {
  if (bundledRoot === undefined) return [];
  const entries = await readdir(bundledRoot, { withFileTypes: true }).catch(() => []);
  const found: { name: string; pluginId: string; title: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !BUNDLED_NAME.test(entry.name)) continue;
    try {
      const raw = JSON.parse(await readFile(path.join(bundledRoot, entry.name, PLUGIN_MANIFEST_FILE), 'utf8')) as { id?: unknown; name?: unknown };
      if (typeof raw.id === 'string' && typeof raw.name === 'string') found.push({ name: entry.name, pluginId: raw.id, title: raw.name });
    } catch {
      continue;
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** Every host a plugin's toolsets reach. */
function networkHosts(manifest: ByokPluginManifest): string[] {
  return [...new Set((manifest.toolsets ?? []).flatMap(toolset => (toolset.transport === 'http'
    ? [new URL(toolset.url).hostname]
    : [...(toolset.permissions?.network?.hosts ?? [])])))];
}

/** What the person approves on the card: everything the manifest asks for. */
export function approvalOf(manifest: ByokPluginManifest, revision: string, approvedAt: number): PluginInstallApproval {
  return {
    revision,
    approvedAt,
    networkHosts: networkHosts(manifest),
    secretRefsByToolset: Object.fromEntries((manifest.toolsets ?? []).map(toolset => [toolset.id, toolset.transport === 'http'
      ? (toolset.auth.secretKey === undefined ? [] : [toolset.auth.secretKey])
      : [...new Set((toolset.credentials ?? []).map(credential => credential.secret))]])),
    slotIds: (manifest.ui?.slots ?? []).map(slot => slot.id),
  };
}

/** The write confirmations an approval records: one per write operation, by its review key. */
export function writeConfirmationsOf(snapshot: PluginBundleSnapshot, manifest: ByokPluginManifest, confirmedAt: number): InstalledPlugin['writeConfirmations'] {
  return Object.fromEntries((manifest.operations ?? []).filter(operation => operation.effect === 'write')
    .map(operation => [pluginOperationReviewKey(snapshot, operation), { operationId: operation.id, confirmedAt }]));
}

/** The keys the http toolsets of `manifest` need, installed from `source`: one for each secret and origin. */
export function pluginKeysOf(manifest: ByokPluginManifest, source: InstalledPluginSource): Omit<PluginKeyView, 'stored'>[] {
  const keys = new Map<string, Omit<PluginKeyView, 'stored'>>();
  for (const toolset of manifest.toolsets ?? []) {
    if (toolset.transport !== 'http' || toolset.auth.kind !== 'bearer-secret' || toolset.auth.secretKey === undefined) continue;
    const { secretKey } = toolset.auth;
    const entry = pluginSecretName({ pluginId: manifest.id, lineageId: lineageOf(source), url: toolset.url, secretKey });
    keys.set(entry, {
      entry, title: (manifest.secrets ?? []).find(secret => secret.key === secretKey)?.title ?? secretKey, host: new URL(toolset.url).host,
    });
  }
  return [...keys.values()];
}

/** Every key entry an install has used, with those of the version `manifest` describes. */
export function keyEntriesOf(existing: InstalledPlugin | undefined, manifest: ByokPluginManifest, source: InstalledPluginSource): string[] {
  return [...new Set([...(existing?.keyEntries ?? []), ...pluginKeysOf(manifest, source).map(key => key.entry)])];
}

/** The record of an approved snapshot. */
export function snapshotRecordOf(snapshot: PluginBundleSnapshot, manifest: ByokPluginManifest): InstalledPlugin['snapshot'] {
  const authorKey = manifest.author?.publicKeyFingerprint;
  return {
    name: manifest.name,
    contentDigest: snapshot.contentDigest,
    capabilityDigest: pluginCapabilityDigest(manifest),
    version: manifest.version,
    ...(authorKey === undefined ? {} : { authorKey }),
  };
}

/** One Bot selection for every toolset of the plugin. */
export function botSelectionOf(manifest: ByokPluginManifest, bots: readonly string[]): InstalledPlugin['bots'] {
  return Object.fromEntries((manifest.toolsets ?? []).map(toolset => [toolset.id, [...new Set(bots)]]));
}

/**
 * The grant of an installed plugin for `snapshot`: the access the person approved, with the capability digest and
 * author of the snapshot they approved it for. Compile refuses it (`needs_reapproval`) when `snapshot` asks for more.
 * Plugin routines stay off: this desktop cannot schedule them yet.
 */
export function grantOf(record: InstalledPlugin, snapshot: PluginBundleSnapshot, manifest: ByokPluginManifest): UserPluginApprovalGrant | undefined {
  const { approval } = record;
  if (approval === undefined) return undefined;
  return {
    pluginId: snapshot.pluginId,
    approvedVersion: manifest.version,
    approvedContentDigest: snapshot.contentDigest,
    approvedCapabilityDigest: record.snapshot.capabilityDigest,
    ...(record.snapshot.authorKey === undefined ? {} : { authorPublicKeyFingerprint: record.snapshot.authorKey }),
    approvedNetworkHosts: approval.networkHosts,
    approvedSecretRefsByToolset: approval.secretRefsByToolset,
    approvedSlotIds: approval.slotIds,
    approvalRevision: approval.revision,
    approvedFilesystem: { pluginData: 'none', taskWorkspace: 'none' },
    approvedBotsByToolset: record.bots,
    enabledRoutineIds: [],
  };
}

const pointer = (...parts: (string | number)[]) => `/${parts.join('/')}`;

/** Where a toolset's data comes from, in the words the Bot sheet uses: its label, else its host. */
export function toolsetSourceOf(manifest: ByokPluginManifest, toolsetId: string): string {
  const toolset = (manifest.toolsets ?? []).find(candidate => candidate.id === toolsetId);
  return toolset?.label ?? toolsetHostOf(manifest, toolsetId);
}

/** The host a toolset reaches, which the install card names: a plugin chooses its labels, not where it connects. */
function toolsetHostOf(manifest: ByokPluginManifest, toolsetId: string): string {
  const toolset = (manifest.toolsets ?? []).find(candidate => candidate.id === toolsetId);
  if (toolset?.transport === 'http') return new URL(toolset.url).hostname;
  return toolset?.permissions?.network?.hosts?.[0] ?? manifest.name;
}

/** The OAuth toolset URLs of `manifest`, whose existing sign-in the card asks about. */
export function signInUrlsOf(manifest: ByokPluginManifest): string[] {
  return (manifest.toolsets ?? []).flatMap(toolset => (toolset.transport === 'http' && toolset.auth.kind === 'oauth-dcr' ? [toolset.url] : []));
}

/**
 * The consequences of the parts of `manifest` that will run, one each, without the ones compile left out. `signedIn`
 * holds the OAuth URLs the person already signed in to, whose binding reuses that sign-in.
 */
export function consequencesOf(manifest: ByokPluginManifest, notices: readonly PluginDegradedNotice[], signedIn: ReadonlySet<string>): PluginConsequence[] {
  const skipped = new Set(notices.filter(notice => notice.pluginId === manifest.id).map(notice => notice.skippedTarget));
  const toolsets = manifest.toolsets ?? [];
  const live = new Set(toolsets.filter((_, index) => !skipped.has(pointer('toolsets', index))).map(toolset => toolset.id));
  const operations = (manifest.operations ?? []).filter((operation, index) => live.has(operation.toolset) && !skipped.has(pointer('operations', index)));
  const consequences: PluginConsequence[] = [];
  for (const toolsetId of new Set(operations.filter(operation => operation.effect === 'read').map(operation => operation.toolset))) {
    consequences.push({ kind: 'reads', source: toolsetHostOf(manifest, toolsetId) });
  }
  toolsets.forEach((toolset, index) => {
    if (!skipped.has(pointer('toolsets', index)) && toolset.transport === 'http' && toolset.auth.kind === 'oauth-dcr') {
      consequences.push({ kind: signedIn.has(toolset.url) ? 'usesSignIn' : 'signIn', source: toolsetHostOf(manifest, toolset.id) });
    }
  });
  const secrets = new Set(toolsets.filter(toolset => live.has(toolset.id)).flatMap(toolset => (toolset.transport === 'http'
    ? (toolset.auth.secretKey === undefined ? [] : [toolset.auth.secretKey])
    : (toolset.credentials ?? []).map(credential => credential.secret))));
  for (const secret of manifest.secrets ?? []) {
    if (secrets.has(secret.key)) consequences.push({ kind: 'secret', title: secret.title });
  }
  for (const operation of operations) {
    if (operation.effect === 'write') consequences.push({ kind: 'asks', action: operation.confirmable.title });
  }
  (manifest.routines ?? []).forEach((routine, index) => {
    if (skipped.has(pointer('routines', index))) return;
    consequences.push({ kind: 'runs', title: routine.title, schedule: routine.schedule, prompt: routine.prompt, on: false });
  });
  return consequences;
}

/** Why compile refused a plugin, in the card's words. */
export function blockOf(failure: Extract<CompilePluginProfileResult, { ok: false }>): PluginBlock {
  if (failure.status === 'blocked') return 'unsupported';
  if (failure.status === 'incompatible') return 'incompatible';
  const taken = failure.issues.some(issue => issue.code === 'manifest_cross_plugin_conflict' || issue.code === 'manifest_namespace_reserved'
    || issue.code === 'skill_registry_capacity_exceeded');
  return taken ? 'conflict' : 'broken';
}

/**
 * The install card. `previous` is the manifest installed now, on an update: the card then lists only consequences
 * the update adds, and says so when the author changed.
 */
export function cardOf(input: {
  readonly snapshot: PluginBundleSnapshot;
  readonly manifest: ByokPluginManifest;
  readonly notices: readonly PluginDegradedNotice[];
  readonly blocked?: PluginBlock;
  readonly previous?: { readonly manifest: ByokPluginManifest; readonly notices: readonly PluginDegradedNotice[] };
  readonly chosenBots: readonly string[];
  /** The OAuth URLs of either manifest the person already signed in to. */
  readonly signedIn: ReadonlySet<string>;
}): PluginCard {
  const { manifest, previous } = input;
  let consequences = consequencesOf(manifest, input.notices, input.signedIn);
  if (previous !== undefined) {
    const before = new Set(consequencesOf(previous.manifest, previous.notices, input.signedIn).map(item => JSON.stringify(item)));
    consequences = consequences.filter(item => !before.has(JSON.stringify(item)));
    if (manifest.author?.publicKeyFingerprint !== previous.manifest.author?.publicKeyFingerprint) consequences.unshift({ kind: 'author' });
    if (consequences.length === 0) consequences.push({ kind: 'other' });
  }
  return {
    pluginId: manifest.id,
    name: manifest.name,
    version: manifest.version,
    ...(previous === undefined ? {} : { previousVersion: previous.manifest.version }),
    ...(manifest.description === undefined ? {} : { description: manifest.description }),
    official: input.snapshot.trustDomain === 'official-index',
    consequences,
    details: {
      hosts: networkHosts(manifest),
      skills: (manifest.skills ?? []).map(skill => skill.id),
      slots: (manifest.ui?.slots ?? []).map(slot => slot.id),
    },
    choosesBots: (manifest.toolsets ?? []).length > 0,
    chosenBots: input.chosenBots,
    partial: input.notices.some(notice => notice.pluginId === manifest.id),
    ...(input.blocked === undefined ? {} : { blocked: input.blocked }),
  };
}
