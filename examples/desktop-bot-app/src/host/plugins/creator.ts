import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CardStart } from '@byok-sdk/bot-collaboration';
import type { Card } from '@byok-sdk/bot-collaboration/host-kit';
import type { Json } from '@byok-sdk/host';
import { HostMcpTaskAssertionError, verifyHostMcpTaskAssertion } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import { sanitizeCardDisplayText } from '../conversation/card-sanitize.ts';
import type { CardPhase, PluginInstallSubject } from '../conversation/card-types.ts';
import { runCardAction } from '../conversation/create-bot.ts';
import type { CardPort } from '../k8/conversation.ts';
import type { HostStore } from '../store/store.ts';
import type { BotResource } from '../store/types.ts';
import { BRAVE } from '../tools/connections.ts';
import { withinRoot } from '@byok-sdk/device';
import {
  checkPluginFolderInputSchema, INSTALL_PLUGIN_ACTION, PLUGIN_CHECK_ROUTE, PLUGIN_CHECK_TOOLSET_AUDIENCE,
  PLUGIN_CHECK_TOOLSET_ID, type InstallPluginDraft, type InstallPluginResult, type PluginCheckOutcome, type PluginCheckValue,
} from './creator-protocol.ts';
import { readPluginPackage } from '@byok-sdk/device';
import type { PluginsService } from './service.ts';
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

/** Reads a plugin folder at view time for an `install_plugin` card; returns `{ gone: true }` when missing, out of scope, or unreadable. */
export async function inspectPluginInstallCard(folder: string, scope: PluginFolderScope): Promise<PluginInstallSubject> {
  const scoped = await resolveBotPluginFolder(folder, scope);
  if (!scoped.ok) return { kind: 'plugin_install', gone: true };
  const read = await readPluginPackage(scoped.path);
  if (!read.ok) return { kind: 'plugin_install', gone: true };
  const { manifest, skills, mcpServers } = read.plugin;
  // The manifest does not bound these two; the phone drops a card whose text is too long or holds a local path.
  const name = sanitizeCardDisplayText(manifest.displayName, 128) ?? manifest.name;
  const version = sanitizeCardDisplayText(manifest.version, 64);
  return {
    kind: 'plugin_install', name, ...(version === undefined ? {} : { version }),
    skills: skills.map(s => s.id), servers: mcpServers.map(s => ({ name: s.name, host: new URL(s.url).hostname })),
  };
}

/** An ended card reads no folder: an installed one shows what its run recorded, any other one shows no facts. */
export async function pluginInstallSubject(card: Card, phase: CardPhase, scope: PluginFolderScope): Promise<PluginInstallSubject> {
  if (phase === 'succeeded') {
    const { name, version, skills, servers } = card.result as unknown as InstallPluginResult;
    return { kind: 'plugin_install', name, ...(version === undefined ? {} : { version }), skills, servers };
  }
  if (phase !== 'pending' && phase !== 'starting' && phase !== 'running') return { kind: 'plugin_install', gone: true };
  return inspectPluginInstallCard((card.action.draft as unknown as InstallPluginDraft).folder, scope);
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
  readonly server: ByokServer; readonly serverUrl: string; readonly agentHomes: string;
  readonly store: Pick<HostStore, 'resources'>; readonly shutdownSignal?: AbortSignal | undefined;
  readonly callerOf: (taskId: string, agentRef: { readonly agentId: string; readonly profileRevision: string }) => { activeTurn(): { readonly botId: string; readonly source?: string } | undefined };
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
      verified = await verifyHostMcpTaskAssertion(options.server, {
        assertion: envelope.assertion, issuer: new URL(options.serverUrl).origin,
        audience: PLUGIN_CHECK_TOOLSET_AUDIENCE, toolset: PLUGIN_CHECK_TOOLSET_ID, readerDefaultToolset: true,
      });
    } catch (error) {
      if (!(error instanceof HostMcpTaskAssertionError)) throw error;
      return error.code === 'task_inactive' || error.code === 'toolset_not_offered' ? inactive() : refused(401, 'unauthorized');
    }
    const attempt = await options.server.tasks.attempt(verified.taskId);
    const turn = options.callerOf(verified.taskId, verified.agentRef).activeTurn();
    if (!attempt || attempt.cancellation !== undefined || (attempt.status !== 'claimed' && attempt.status !== 'running') || !turn || turn.source === 'routine') return inactive();
    const parsed = checkPluginFolderInputSchema.safeParse(envelope.arguments);
    if (!parsed.success) return fail('invalid_arguments', 'check_plugin_folder needs { folder }');
    const scoped = await resolveBotPluginFolder(parsed.data.folder, { botId: turn.botId, agentHomes: options.agentHomes, resources: options.store.resources(turn.botId) });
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

/** Card connector for `install_plugin`: enforces folder scope, verifies digest via `PluginsService.install`, and settles. */
export function installPluginConnector(
  deps: { readonly plugins: Pick<PluginsService, 'install'>; readonly store: Pick<HostStore, 'resources'>; readonly agentHomes: string; readonly changed: () => void; readonly closed: () => boolean },
  port: CardPort,
): (card: CardStart, signal: AbortSignal) => boolean {
  return (card, signal) => card.action === INSTALL_PLUGIN_ACTION && runCardAction(port, card, signal, deps, 'Plugin install', async () => {
    const owner = port.owner(card.id);
    if (!owner) return { error: 'bot_archived: Bot is archived' };
    const { folder, digest } = card.draft as unknown as InstallPluginDraft;
    const scope = { botId: owner.botId, agentHomes: deps.agentHomes, resources: deps.store.resources(owner.botId) };
    const scoped = await resolveBotPluginFolder(folder, scope);
    if (!scoped.ok) return { error: `${scoped.code}: ${scoped.message}` };
    const shown = await inspectPluginInstallCard(scoped.path, scope);
    if (shown.gone) return { error: 'plugin_gone: Plugin folder cannot be read' };
    const res = await deps.plugins.install(scoped.path, digest);
    if (!res.ok) return { error: `${res.code}: ${res.message}` };
    // The folder may offer more than the install accepted; the card keeps only what is installed.
    const installed = { skills: new Set(res.plugin.skills.map(s => s.id)), servers: new Set(res.plugin.servers.map(s => s.name)) };
    const { kind: _kind, gone: _gone, ...shownFacts } = shown;
    const facts = { ...shownFacts, skills: shown.skills.filter(id => installed.skills.has(id)), servers: shown.servers.filter(s => installed.servers.has(s.name)) };
    const problems = res.plugin.problems.map(({ component, id, code }) => ({ component, id, code }));
    return { result: { ...facts, updated: res.updated, problems } satisfies InstallPluginResult as unknown as Json };
  }, error => `install_plugin_failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
}
