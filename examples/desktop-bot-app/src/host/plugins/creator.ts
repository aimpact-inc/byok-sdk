import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BotId } from '@byok-sdk/bot-collaboration/next';
import type { Card, CardEnd } from '@byok-sdk/bot-collaboration/next/rules';
import { HostMcpTaskAssertionError } from '@byok-sdk/host';
import type { Call, Outcome } from '@byok-sdk/host/extensions';
import { notDone } from '../bots/action-registry.ts';
import type { ActionGroupFactory, TaskCallers } from '../bots/contract.ts';
import { redactLocalFilesystemPaths, sanitizeCardDisplayText } from '../conversation/card-sanitize.ts';
import type { CardFailureCode, PluginInstallSubject } from '../conversation/card-types.ts';
import { failureText, receiptOf } from '../conversation/cards.ts';
import type { HostStore } from '../store/store.ts';
import type { BotResource } from '../store/types.ts';
import { BRAVE } from '../tools/connections.ts';
import { withinRoot } from '@byok-sdk/device';
import {
  checkPluginFolderInputSchema, INSTALL_PLUGIN, INSTALL_PLUGIN_ACTION, INSTALL_PLUGIN_GUIDANCE, PLUGIN_CHECK_ROUTE, PLUGIN_CHECK_TOOLSET_AUDIENCE,
  PLUGIN_CHECK_TOOLSET_ID, type InstallPluginDraft, type InstallPluginResult, type PluginCheckOutcome, type PluginCheckValue,
} from './creator-protocol.ts';
import { readPluginPackage } from '@byok-sdk/device';
import type { InstalledPackage, PluginsService } from './service.ts';
import { stagePluginPackage } from '@byok-sdk/device';

export type PluginCheckHandler = (request: Request) => Promise<Response>;
export interface PluginFolderScope { readonly botId: string; readonly agentHomes: string; readonly resources: readonly BotResource[] }
export type PluginFolderScopeResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: 'plugin_gone' | 'resource_worktree_refused' | 'folder_out_of_scope' | 'unreadable' | 'wrong_file_kind'; readonly message: string };

const RESOURCE_WORKTREES = '.byok-resource-worktrees';
const RESERVED_PLUGIN_SERVERS: ReadonlySet<string> = new Set([BRAVE]);
const refused = (status: number, error: string): Response => Response.json({ error }, { status });
const fail = (error: string, message: string): Response => Response.json({ ok: false, failure: { error, message } } satisfies PluginCheckOutcome);

/** Single scope check (after `realpath`): allows this Bot's run dirs (`<home>/.byok/runs/<run>/...`) or linked folders; refuses `.byok-resource-worktrees`, other Bots, runs root/parents, and `host/**`. */
export async function resolveBotPluginFolder(rawFolder: string, scope: PluginFolderScope): Promise<PluginFolderScopeResult> {
  if (!path.isAbsolute(rawFolder)) {
    return { ok: false, code: 'folder_out_of_scope', message: 'Plugin folder must be an absolute path inside this Bot run directory or a linked folder' };
  }
  let realTarget: string;
  try {
    realTarget = await fsp.realpath(rawFolder);
    if (!(await fsp.stat(realTarget)).isDirectory()) return { ok: false, code: 'wrong_file_kind', message: 'Plugin path must be a folder' };
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { ok: false, code: 'plugin_gone', message: 'Plugin folder does not exist' }
      : { ok: false, code: 'unreadable', message: 'Plugin folder cannot be accessed' };
  }
  if (realTarget.split(path.sep).includes(RESOURCE_WORKTREES)) {
    return { ok: false, code: 'resource_worktree_refused', message: 'Paths inside .byok-resource-worktrees are temporary and may be removed before confirmation. Build the plugin in your run directory instead.' };
  }
  const realRuns = await fsp.realpath(path.join(scope.agentHomes, scope.botId, '.byok', 'runs')).catch(() => undefined);
  if (realRuns !== undefined && realTarget !== realRuns && withinRoot(realRuns, realTarget)) return { ok: true, path: realTarget };
  for (const r of scope.resources) {
    if (r.kind !== 'folder') continue;
    const realLinked = await fsp.realpath(r.path).catch(() => undefined);
    if (realLinked !== undefined && withinRoot(realLinked, realTarget)) return { ok: true, path: realTarget };
  }
  return { ok: false, code: 'folder_out_of_scope', message: 'Plugin folder must be inside this Bot run directory or a folder linked to this Bot' };
}

/** The manifest does not bound these two; the phone drops a card whose text is too long or holds a local path. */
function namesOf(manifest: { readonly name: string; readonly displayName?: string | undefined; readonly version?: string | undefined }): { readonly name: string; readonly version?: string } {
  const version = sanitizeCardDisplayText(manifest.version, 64);
  return { name: sanitizeCardDisplayText(manifest.displayName, 128) ?? manifest.name, ...(version === undefined ? {} : { version }) };
}

/** Reads a plugin folder at view time for an `install_plugin` card; returns `{ gone: true }` when missing, out of scope, or unreadable. */
export async function inspectPluginInstallCard(folder: string, scope: PluginFolderScope): Promise<PluginInstallSubject> {
  const scoped = await resolveBotPluginFolder(folder, scope);
  if (!scoped.ok) return { kind: 'plugin_install', gone: true };
  const read = await readPluginPackage(scoped.path);
  if (!read.ok) return { kind: 'plugin_install', gone: true };
  const { manifest, skills, mcpServers } = read.plugin;
  return {
    kind: 'plugin_install', ...namesOf(manifest),
    skills: skills.map(s => s.id), servers: mcpServers.map(s => ({ name: s.name, host: new URL(s.url).hostname })),
  };
}

export function latePluginCheckRoute() {
  let bound: PluginCheckHandler | undefined;
  return {
    matches: (request: Request) => request.method === 'POST' && new URL(request.url).pathname === PLUGIN_CHECK_ROUTE,
    handle: (request: Request) => (bound ?? (async () => refused(503, 'unavailable')))(request),
    bind: (handler: PluginCheckHandler) => { bound = handler; },
  };
}

/** Handles authenticated `check_plugin_folder` calls by staging into a temp directory and always deleting it. */
export function createPluginCheckService(options: {
  readonly callers: Pick<TaskCallers, 'verify'>; readonly agentHomes: string;
  readonly store: Pick<HostStore, 'resources'>; readonly shutdownSignal?: AbortSignal | undefined;
}): { readonly check: PluginCheckHandler; close(): Promise<void> } {
  const calls = new Set<Promise<Response>>();
  let closing = false;
  const inactive = () => fail('task_inactive', 'This task can no longer check plugin folders');
  async function serve(request: Request): Promise<Response> {
    const body: unknown = await request.json().catch(() => undefined);
    if (typeof body !== 'object' || body === null || Object.keys(body).length !== 2 || !Object.hasOwn(body, 'assertion') || !Object.hasOwn(body, 'arguments')) return refused(400, 'bad_envelope');
    const envelope = body as { readonly assertion: unknown; readonly arguments: unknown };
    let verified;
    try {
      verified = await options.callers.verify({
        assertion: envelope.assertion, audience: PLUGIN_CHECK_TOOLSET_AUDIENCE, toolset: PLUGIN_CHECK_TOOLSET_ID, readerDefaultToolset: true,
      });
    } catch (error) {
      if (!(error instanceof HostMcpTaskAssertionError)) throw error;
      return error.code === 'task_inactive' || error.code === 'toolset_not_offered' ? inactive() : refused(401, 'unauthorized');
    }
    const { caller } = verified;
    // Nobody asked for the work of a routine, so nobody waits for its plugin.
    if (caller === null || caller.source === 'event') return inactive();
    const parsed = checkPluginFolderInputSchema.safeParse(envelope.arguments);
    if (!parsed.success) return fail('invalid_arguments', 'check_plugin_folder needs { folder }');
    const scoped = await resolveBotPluginFolder(parsed.data.folder, { botId: caller.bot, agentHomes: options.agentHomes, resources: options.store.resources(caller.bot) });
    if (!scoped.ok) return fail(scoped.code, scoped.message);
    let copyDir: string | undefined;
    try {
      const staged = await stagePluginPackage(
        scoped.path,
        async () => (copyDir = await fsp.mkdtemp(path.join(tmpdir(), 'byok-plugin-check-'))),
        { reservedServerNames: RESERVED_PLUGIN_SERVERS },
      );
      const value: PluginCheckValue = staged.ok
        ? { ok: staged.problems.every(p => p.code === 'unknown_field'), name: staged.plugin.manifest.name, version: staged.plugin.manifest.version ?? null, skills: staged.copiedSkills.map(s => s.id), servers: staged.servers.map(s => ({ name: s.name, url: s.url })), problems: staged.problems, digest: staged.digest }
        : { ok: false, name: null, version: null, skills: [], servers: [], problems: staged.problems, digest: null };
      return Response.json({ ok: true, value } satisfies PluginCheckOutcome);
    } finally {
      if (copyDir !== undefined) await fsp.rm(copyDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return {
    check: request => {
      if (closing || options.shutdownSignal?.aborted) return Promise.resolve(refused(503, 'unavailable'));
      const call = serve(request).catch(() => refused(500, 'internal'));
      calls.add(call);
      return call.finally(() => calls.delete(call));
    },
    close: async () => { closing = true; await Promise.all(calls); },
  };
}

export interface InstallPluginDeps {
  readonly plugins: Pick<PluginsService, 'install' | 'installedFrom'>;
  readonly store: Pick<HostStore, 'resources'>;
  readonly agentHomes: string;
  readonly changed: () => void;
}

/** A Bot proposes to install the plugin that it built. The digest of the check is what the owner confirms. */
export const installPluginActions: ActionGroupFactory<InstallPluginDeps> = ({ plugins, store, agentHomes, changed, askedBy }) => {
  const scopeOf = (botId: string): PluginFolderScope => ({ botId, agentHomes, resources: store.resources(botId) });
  const refuse = (code: CardFailureCode, message: string): Outcome => notDone(code, redactLocalFilesystemPaths(message));
  /** What the folder of an open card had when it was read the last time. */
  const shown = new Map<string, { readonly subject: PluginInstallSubject; readonly reading: boolean }>();

  /** No install is on its way while this looks, so what is not there does not come any more. */
  const look = async (digest: string, otherwise: Outcome): Promise<Outcome> => {
    const installed = await plugins.installedFrom(digest);
    if (installed === undefined) return otherwise;
    return installed === 'unfinished'
      ? { kind: 'unknown', why: 'the install stopped in the middle' }
      : { kind: 'done', receipt: JSON.stringify(resultOf(installed)) };
  };

  const run = async (call: Call): Promise<Outcome> => {
    const { folder, digest } = JSON.parse(call.input) as InstallPluginDraft;
    const asker = await askedBy(call);
    if (asker === null) return refuse('card_gone', 'The card is not there any more');
    const scoped = await resolveBotPluginFolder(folder, scopeOf(asker.bot));
    if (!scoped.ok) return refuse(scoped.code, scoped.message);
    try {
      const installed = await plugins.install(scoped.path, digest, call.signal);
      if (!installed.ok) return refuse(installed.code === 'invalid_package' ? 'plugin_gone' : installed.code, installed.message);
    } catch (error) {
      return look(digest, refuse('install_plugin_failed', failureText('The plugin could not be installed', error)));
    }
    return look(digest, refuse('install_plugin_failed', 'The plugin was removed at once'));
  };

  /** Reads the folder of an open card again in the background, because the Bot or the owner can change it. */
  const readAgain = ({ id }: Card, folder: string, bot: BotId): PluginInstallSubject => {
    const last = shown.get(id) ?? { subject: { kind: 'plugin_install', gone: true }, reading: false };
    if (last.reading) return last.subject;
    shown.set(id, { ...last, reading: true });
    void inspectPluginInstallCard(folder, scopeOf(bot)).catch((): PluginInstallSubject => ({ kind: 'plugin_install', gone: true })).then(subject => {
      // The card can end meanwhile.
      if (!shown.has(id)) return;
      shown.set(id, { subject, reading: false });
      if (JSON.stringify(subject) !== JSON.stringify(last.subject)) changed();
    });
    return last.subject;
  };

  const subjectOf = (card: Card, draft: string, end: CardEnd | null, bot: BotId): PluginInstallSubject => {
    if (end === null) return readAgain(card, (JSON.parse(draft) as InstallPluginDraft).folder, bot);
    shown.delete(card.id);
    const receipt = receiptOf(end);
    if (receipt === null) return { kind: 'plugin_install', gone: true };
    const { name, version, skills, servers } = JSON.parse(receipt) as InstallPluginResult;
    return { kind: 'plugin_install', name, ...(version === undefined ? {} : { version }), skills, servers };
  };

  return {
    actions: [{
      definition: INSTALL_PLUGIN,
      // Which folders are allowed depends on the Bot, so the run looks at the folder.
      check: () => null,
      run,
      find: ({ input }) => look((JSON.parse(input) as InstallPluginDraft).digest, refuse('install_plugin_failed', 'The plugin was not installed')),
    }],
    offer: () => ({ names: [INSTALL_PLUGIN_ACTION], draftChoices: {} }),
    face: (card, end, bot) => {
      const { proposal } = card;
      if (proposal.kind !== 'action' || proposal.action.name !== INSTALL_PLUGIN_ACTION) return null;
      return { subject: subjectOf(card, proposal.draft, end, bot), undoability: 'not-undoable' };
    },
    guidance: INSTALL_PLUGIN_GUIDANCE,
  };
};

function resultOf({ name, record, skills }: InstalledPackage): InstallPluginResult {
  return {
    ...namesOf({ name, displayName: record.displayName, version: record.version }), skills,
    servers: record.servers.map(server => ({ name: server.name, host: new URL(server.url).hostname })),
    problems: record.problems.map(({ component, id, code }) => ({ component, id, code })),
  };
}
