import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { isReservedMcpServerName } from '@byok-sdk/client';
import { CONFIGURED_SKILLS_MAX_ITEMS, SkillIdSchema, ToolsetIdSchema } from '@byok-sdk/protocol';
import type { McpToolsetsController } from '../settings/domain.ts';
import type { SkillsController } from '../settings/skills-controller.ts';
import { BRAVE, type ToolConnections } from '../tools/connections.ts';
import { copyPluginPackage, PluginCopyError } from './copy.ts';
import { GRANTABLE_MCP_SERVER_NAME, readPluginPackage, type PluginMcpServer } from './reader.ts';
import {
  PLUGINS_SCHEMA_VERSION,
  type InstalledPluginRecord,
  type InstalledPluginServer,
  type PluginsFile,
  type PluginsStore,
} from './store.ts';
import type {
  PluginInstallProblem,
  PluginServerAuth,
  PluginServerState,
  PluginServerView,
  PluginSkillView,
  PluginState,
  PluginView,
  PluginsAddFolderResult,
  PluginsListView,
  PluginsPrepareServerParams,
  PluginsPrepareServerResult,
  PluginsRemoveResult,
  PluginsSetEnabledResult,
} from './types.ts';

export interface PluginBotHooks {
  /** Detaches dropped or removed entries from unarchived Bots; deletes default/skip markers only when `clearMarkers` is true. */
  detachEntries(input: {
    readonly skillIds: readonly string[];
    readonly toolsetIds: readonly string[];
    readonly clearMarkers: boolean;
  }): Promise<void>;
  /** Refreshes K8's roster after enabling or disabling a plugin without modifying Bots' stored selection lists. */
  syncDisabledEntries(input: {
    readonly skillIds: readonly string[];
    readonly toolsetIds: readonly string[];
  }): Promise<void>;
  /** Seeds newly available entries onto unarchived Bots once. */
  seedEntries?(input: {
    readonly skillIds?: readonly string[];
    readonly toolsetIds?: readonly string[];
  }): Promise<void>;
  /** Unarchived Bot ids that did not automatically receive `id`. */
  notAddedTo?(kind: 'skills' | 'toolsets', id: string): readonly string[];
}

export interface PluginsServiceOptions {
  readonly store: PluginsStore;
  readonly initial: PluginsFile;
  /** Shared live set of disabled plugin names read by `SkillsController`, `McpToolsetsController`, and `ToolConnections`. */
  readonly disabled: Set<string>;
  readonly copyRoot: string;
  readonly mcpToolsets: McpToolsetsController;
  readonly skills: SkillsController;
  readonly toolConnections: ToolConnections;
  readonly changed: () => void;
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isValidPluginServerId(name: string): boolean {
  return name !== BRAVE
    && ToolsetIdSchema.safeParse(name).success
    && GRANTABLE_MCP_SERVER_NAME.test(name)
    && !isReservedMcpServerName(name);
}

function serverProblemMessage(name: string, code: string): string {
  switch (code) {
    case 'mcp_unsupported_headers':
      return `Server ${JSON.stringify(name)} declares static HTTP headers, which are not supported yet`;
    case 'name_invalid':
      return `Server ${JSON.stringify(name)} does not match the toolset id rules`;
    case 'tool_id_taken':
      return `Server ${JSON.stringify(name)} conflicts with an existing toolset name`;
    case 'tool_already_added':
      return `Server ${JSON.stringify(name)} uses an address already connected to another toolset`;
    case 'oauth_unsupported':
      return `Server ${JSON.stringify(name)} requires a pre-registered OAuth client`;
    case 'transport_unsupported':
      return `Server ${JSON.stringify(name)} does not speak Streamable HTTP MCP`;
    case 'unreachable':
      return `Server ${JSON.stringify(name)} could not be reached`;
    default:
      return `Server ${JSON.stringify(name)} could not be prepared (${code})`;
  }
}

const SKIP_SERVER_CODES = new Set(['tool_id_taken', 'tool_already_added', 'name_invalid', 'address_invalid']);

function pluginStateOf(
  skills: readonly PluginSkillView[],
  servers: readonly PluginServerView[],
  problems: readonly PluginInstallProblem[],
): PluginState {
  if (servers.some(s => s.state === 'error') || skills.some(s => s.status === 'missing' || s.status === 'invalid')) {
    return 'error';
  }
  if (servers.some(s => s.state === 'needs_sign_in')) return 'needs_sign_in';
  if (servers.some(s => s.state === 'needs_key')) return 'needs_key';
  if (skills.length === 0 && servers.length === 0 && problems.some(p => p.code !== 'unknown_field')) {
    return 'error';
  }
  return 'usable';
}

function uniqueSorted(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort(byCodeUnit);
}

/**
 * Manages installed Agent Plugins packages: safe copy, install/update, on/off, remove, server preparation,
 * and plugin-level views over the existing Skill library, MCP toolset library, and `ToolConnections`.
 */
export class PluginsService {
  private current: PluginsFile;
  private queue: Promise<unknown> = Promise.resolve();
  private botHooks: PluginBotHooks | undefined;
  private connectingAtInstall: string | undefined;

  constructor(private readonly options: PluginsServiceOptions) {
    this.current = options.initial;
    for (const record of Object.values(options.initial.plugins)) {
      if (!record.enabled) options.disabled.add(record.name);
    }
    options.toolConnections.bindPluginHooks({
      canConnect: plugin => this.canConnect(plugin),
      onConnected: (plugin, toolsetId, auth) => this.onServerConnected(plugin, toolsetId, auth),
    });
  }

  bindBotHooks(hooks: PluginBotHooks): void {
    if (this.botHooks !== undefined) throw new Error('Plugin Bot hooks are already bound');
    this.botHooks = hooks;
  }

  private canConnect(plugin: string): boolean {
    if (this.connectingAtInstall === plugin) return !this.options.disabled.has(plugin);
    const record = this.current.plugins[plugin];
    return record !== undefined && record.enabled && !this.options.disabled.has(plugin);
  }

  private exclusive<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.catch(() => undefined).then(work);
    this.queue = run;
    return run;
  }

  /** Enabled plugins' verified Skill ids (for new Bots and startup seeding). */
  enabledSkillIds(): readonly string[] {
    const ids: string[] = [];
    for (const record of Object.values(this.current.plugins)) {
      if (!record.enabled) continue;
      for (const id of record.skillIds) {
        if (this.options.skills.skillStatus(id) === 'verified') ids.push(id);
      }
    }
    return uniqueSorted(ids);
  }

  /** Enabled plugins' connected MCP toolset ids (for new Bots and startup seeding). */
  enabledConnectedToolsetIds(): readonly string[] {
    const ids: string[] = [];
    for (const record of Object.values(this.current.plugins)) {
      if (!record.enabled) continue;
      for (const server of record.servers) {
        if (server.toolsetId !== null && this.options.mcpToolsets.hasToolset(server.toolsetId)) {
          ids.push(server.toolsetId);
        }
      }
    }
    return uniqueSorted(ids);
  }

  list(): Promise<PluginsListView> {
    return this.exclusive(async () => {
      const records = Object.values(this.current.plugins).sort((a, b) => byCodeUnit(a.name, b.name));
      const plugins = await Promise.all(records.map(record => this.viewOf(record)));
      return { plugins };
    });
  }

  install(folderPath: string): Promise<PluginsAddFolderResult> {
    return this.exclusive(() => this.installLocked(folderPath));
  }

  setEnabled(name: string, enabled: boolean): Promise<PluginsSetEnabledResult> {
    return this.exclusive(() => this.setEnabledLocked(name, enabled));
  }

  remove(name: string): Promise<PluginsRemoveResult> {
    return this.exclusive(() => this.removeLocked(name));
  }

  prepareServer(params: PluginsPrepareServerParams): Promise<PluginsPrepareServerResult> {
    return this.exclusive(() => this.prepareServerLocked(params));
  }

  private async persist(next: PluginsFile): Promise<void> {
    await this.options.store.write(next);
    this.current = next;
  }

  private async viewOf(record: InstalledPluginRecord): Promise<PluginView> {
    const skills: PluginSkillView[] = record.skillIds.map(id => {
      const notAdded = this.botHooks?.notAddedTo?.('skills', id);
      return {
        id,
        status: record.enabled ? this.options.skills.skillStatus(id) : 'disabled',
        ...(notAdded && notAdded.length > 0 ? { notAddedTo: notAdded } : {}),
      };
    });
    const servers: PluginServerView[] = await Promise.all(record.servers.map(async server => {
      let state: PluginServerState;
      if (server.toolsetId !== null) {
        const owner = this.options.mcpToolsets.ownerOf(server.toolsetId);
        state = owner?.plugin === record.name
          ? await this.options.toolConnections.authStateOf(server.toolsetId)
          : 'error';
      } else if (server.auth === 'oauth') {
        state = 'needs_sign_in';
      } else if (server.auth === 'token') {
        state = 'needs_key';
      } else if (server.auth === 'none') {
        const hasProblem = record.problems.some(p => p.component === 'mcp' && p.id === server.name);
        state = hasProblem ? 'error' : 'usable';
      } else {
        state = 'error';
      }
      const notAdded = server.toolsetId !== null ? this.botHooks?.notAddedTo?.('toolsets', server.toolsetId) : undefined;
      return {
        name: server.name,
        toolsetId: server.toolsetId,
        state,
        ...(notAdded && notAdded.length > 0 ? { notAddedTo: notAdded } : {}),
      };
    }));
    return {
      name: record.name,
      ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
      ...(record.version === undefined ? {} : { version: record.version }),
      ...(record.description === undefined ? {} : { description: record.description }),
      enabled: record.enabled,
      state: pluginStateOf(skills, servers, record.problems),
      skills,
      servers,
      problems: record.problems,
    };
  }

  private async installLocked(folderPath: string): Promise<PluginsAddFolderResult> {
    const sourceRead = await readPluginPackage(folderPath);
    if (!sourceRead.ok) {
      return {
        ok: false,
        code: 'invalid_package',
        message: sourceRead.problems[0]?.message ?? 'Invalid plugin package',
        problems: sourceRead.problems,
      };
    }

    const pluginName = sourceRead.plugin.manifest.name;
    const existing = this.current.plugins[pluginName];
    const enabled = existing?.enabled ?? true;

    let copiedDir: string;
    try {
      copiedDir = await copyPluginPackage(sourceRead.plugin.root, this.options.copyRoot, pluginName);
    } catch (error) {
      if (error instanceof PluginCopyError) {
        return {
          ok: false,
          code: 'copy_failed',
          message: error.message,
          problems: [{ component: 'manifest', id: null, code: error.code, message: error.message }],
        };
      }
      throw error;
    }

    let committedLibraries = false;
    try {
      const pkgRead = await readPluginPackage(copiedDir);
      if (!pkgRead.ok) {
        return {
          ok: false,
          code: 'invalid_package',
          message: pkgRead.problems[0]?.message ?? 'Copied plugin package is invalid',
          problems: pkgRead.problems,
        };
      }
      const pkg = pkgRead.plugin;
      const problems: PluginInstallProblem[] = [...pkg.problems];

      // Read bound URLs of currently connected servers before taking registry locks.
      const existingServers = new Map<string, { readonly server: InstalledPluginServer; readonly url?: string }>();
      if (existing) {
        for (const server of existing.servers) {
          const url = server.toolsetId !== null
            ? await this.options.toolConnections.addressOf(server.toolsetId)
            : undefined;
          existingServers.set(server.name, { server, ...(url === undefined ? {} : { url }) });
        }
      }

      const keptServers: InstalledPluginServer[] = [];
      const candidateServers: PluginMcpServer[] = [];
      for (const server of pkg.mcpServers) {
        if (Object.keys(server.headers).length > 0) {
          problems.push({
            component: 'mcp',
            id: server.name,
            code: 'mcp_unsupported_headers',
            message: serverProblemMessage(server.name, 'mcp_unsupported_headers'),
          });
          continue;
        }
        if (!isValidPluginServerId(server.name)) {
          problems.push({
            component: 'mcp',
            id: server.name,
            code: 'name_invalid',
            message: serverProblemMessage(server.name, 'name_invalid'),
          });
          continue;
        }
        const prev = existingServers.get(server.name);
        if (prev && prev.server.toolsetId !== null && prev.url === server.url) {
          // Ruling 3: exact same full URL — touch nothing (keep binding, key, OAuth grant, and Bot selections).
          keptServers.push(prev.server);
          continue;
        }
        candidateServers.push(server);
      }

      const keptToolsetIds = new Set(keptServers.map(s => s.toolsetId!));
      const acceptedSkills: { id: string; path: string }[] = [];

      // Phase 1: under toolsets -> skills lock, validate Skills, check open Turns for dropped entries,
      // detach dropped entries from Bots, disconnect dropped/URL-changed servers, and replace Skills.
      const phase1Refusal = await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(async () => {
        const ownedSkills = this.options.skills.ownedByPlugin(pluginName);
        const ownedToolsets = this.options.mcpToolsets.ownedByPlugin(pluginName).map(entry => entry.id);
        const otherSkillsCount = this.options.skills.totalSavedCountLocked() - ownedSkills.length;
        const seenSkillIds = new Set<string>();

        for (const skill of pkg.skills) {
          if (!SkillIdSchema.safeParse(skill.id).success) {
            problems.push({
              component: 'skills',
              id: skill.id,
              code: 'invalid_skill_id',
              message: `Skill ${JSON.stringify(skill.id)} does not match the Skill id rules`,
            });
            continue;
          }
          if (seenSkillIds.has(skill.id)) continue;
          const owner = this.options.skills.ownerOf(skill.id);
          if (this.options.skills.hasSkill(skill.id) && owner?.plugin !== pluginName) {
            problems.push({
              component: 'skills',
              id: skill.id,
              code: 'skill_id_taken',
              message: `Skill ${JSON.stringify(skill.id)} conflicts with an existing Skill`,
            });
            continue;
          }
          const probe = this.options.skills.probePluginSkill(skill.id, skill.dir);
          if (!probe.ok) {
            problems.push({ component: 'skills', id: skill.id, code: probe.code, message: probe.message });
            continue;
          }
          if (otherSkillsCount + acceptedSkills.length >= CONFIGURED_SKILLS_MAX_ITEMS) {
            problems.push({
              component: 'skills',
              id: skill.id,
              code: 'skill_library_full',
              message: `The Skills library already holds ${CONFIGURED_SKILLS_MAX_ITEMS} skills`,
            });
            continue;
          }
          seenSkillIds.add(skill.id);
          acceptedSkills.push({ id: skill.id, path: skill.dir });
        }

        const droppedSkillIds = ownedSkills.filter(id => !seenSkillIds.has(id));
        const droppedToolsetIds = ownedToolsets.filter(id => !keptToolsetIds.has(id));

        const busyToolsetBots = this.options.mcpToolsets.openTurnUsersOfLocked(droppedToolsetIds);
        const busySkillBots = this.options.skills.openTurnUsersOfLocked(droppedSkillIds);
        if (busyToolsetBots.length > 0 || busySkillBots.length > 0) {
          const botsById = new Map([...busyToolsetBots, ...busySkillBots].map(bot => [bot.id, bot] as const));
          return {
            ok: false as const,
            code: 'in_use' as const,
            message: `Plugin ${JSON.stringify(pluginName)} has items in use by an active Turn`,
            bots: [...botsById.values()],
          };
        }

        if (droppedSkillIds.length > 0 || droppedToolsetIds.length > 0) {
          // On update, detach dropped entries from Bots without clearing once-only default markers.
          await this.botHooks?.detachEntries({
            skillIds: droppedSkillIds,
            toolsetIds: droppedToolsetIds,
            clearMarkers: false,
          });
        }
        if (droppedToolsetIds.length > 0) {
          await this.options.mcpToolsets.removePluginToolsetsLocked(pluginName, droppedToolsetIds);
        }
        await this.options.skills.replacePluginSkillsLocked(pluginName, acceptedSkills);
        committedLibraries = true;
        return undefined;
      }));

      if (phase1Refusal !== undefined) return phase1Refusal;

      // Phase 2: probe candidate servers and immediately connect `auth: 'none'` servers when enabled.
      const nextServers: InstalledPluginServer[] = [...keptServers];
      const newlyConnectedToolsets: string[] = [];
      this.connectingAtInstall = pluginName;
      try {
        for (const server of candidateServers) {
          const outcome = await this.probeAndMaybeConnectServer(pluginName, server, enabled);
          if (outcome.problem) problems.push(outcome.problem);
          if (outcome.server) {
            nextServers.push(outcome.server);
            if (outcome.server.toolsetId !== null) newlyConnectedToolsets.push(outcome.server.toolsetId);
          }
        }
      } finally {
        this.connectingAtInstall = undefined;
      }

      nextServers.sort((a, b) => byCodeUnit(a.name, b.name));
      const { displayName, version, description } = pkg.manifest;
      const record: InstalledPluginRecord = {
        name: pluginName,
        ...(displayName === undefined ? {} : { displayName }),
        ...(version === undefined ? {} : { version }),
        ...(description === undefined ? {} : { description }),
        directory: copiedDir,
        enabled,
        skillIds: acceptedSkills.map(s => s.id).sort(byCodeUnit),
        servers: nextServers,
        problems,
      };
      await this.persist({
        schemaVersion: PLUGINS_SCHEMA_VERSION,
        plugins: { ...this.current.plugins, [pluginName]: record },
      });

      if (existing && existing.directory !== copiedDir) {
        await rm(existing.directory, { recursive: true, force: true }).catch(() => {});
      }

      if (enabled && (record.skillIds.length > 0 || newlyConnectedToolsets.length > 0)) {
        await this.botHooks?.seedEntries?.({
          skillIds: record.skillIds,
          toolsetIds: newlyConnectedToolsets,
        });
      }

      this.options.changed();
      return { ok: true, plugin: await this.viewOf(record), updated: existing !== undefined };
    } finally {
      if (!committedLibraries) {
        await rm(copiedDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async probeAndMaybeConnectServer(
    pluginName: string,
    server: PluginMcpServer,
    connectNone: boolean,
  ): Promise<{ readonly server?: InstalledPluginServer; readonly problem?: PluginInstallProblem }> {
    if (this.options.mcpToolsets.hasToolset(server.name) || this.options.mcpToolsets.isLockedName(server.name)) {
      return {
        problem: {
          component: 'mcp',
          id: server.name,
          code: 'tool_id_taken',
          message: serverProblemMessage(server.name, 'tool_id_taken'),
        },
      };
    }
    const prepared = await this.options.toolConnections.prepareAddress(
      { name: server.name, address: server.url },
      this.options.mcpToolsets,
      { exactId: server.name, source: { plugin: pluginName } },
    );
    if (!prepared.ok) {
      const problem: PluginInstallProblem = {
        component: 'mcp',
        id: server.name,
        code: prepared.code,
        message: serverProblemMessage(server.name, prepared.code),
      };
      return SKIP_SERVER_CODES.has(prepared.code)
        ? { problem }
        : { server: { name: server.name, toolsetId: null }, problem };
    }

    const { connection } = prepared;
    if (connection.kind === 'none' && connectNone) {
      const connected = await this.options.toolConnections.connect(
        { key: connection.key, revision: connection.revision },
        async () => this.options.toolConnections.preparedConnection(connection.key),
        this.options.mcpToolsets,
        { notifyPlugin: false },
      );
      this.options.toolConnections.clearPrepared(connection.key);
      if (connected.ok) {
        return { server: { name: server.name, toolsetId: connected.id, auth: 'none' } };
      }
      return {
        server: { name: server.name, toolsetId: null },
        problem: {
          component: 'mcp',
          id: server.name,
          code: connected.code,
          message: `Server ${JSON.stringify(server.name)} could not connect (${connected.code})`,
        },
      };
    }

    this.options.toolConnections.clearPrepared(connection.key);
    const auth: PluginServerAuth | undefined = connection.kind === 'key' ? undefined : connection.kind;
    return {
      server: { name: server.name, toolsetId: null, ...(auth === undefined ? {} : { auth }) },
    };
  }

  private async disablePluginLocked(record: InstalledPluginRecord): Promise<InstalledPluginRecord> {
    const updated: InstalledPluginRecord = { ...record, enabled: false };
    this.options.disabled.add(record.name);
    try {
      await this.persist({
        schemaVersion: PLUGINS_SCHEMA_VERSION,
        plugins: { ...this.current.plugins, [record.name]: updated },
      });
    } catch (error) {
      this.options.disabled.delete(record.name);
      throw error;
    }

    await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(() => {
      for (const { id, connectionId } of this.options.mcpToolsets.ownedByPlugin(record.name)) {
        if (connectionId !== undefined) this.options.toolConnections.suspend(id, connectionId);
      }
      this.options.mcpToolsets.syncDisabledPluginsLocked();
      this.options.skills.syncDisabledPluginsLocked();
    }));

    const toolsetIds = record.servers.flatMap(s => s.toolsetId === null ? [] : [s.toolsetId]);
    await this.botHooks?.syncDisabledEntries({ skillIds: record.skillIds, toolsetIds });
    return updated;
  }

  private async setEnabledLocked(name: string, enabled: boolean): Promise<PluginsSetEnabledResult> {
    const record = this.current.plugins[name];
    if (!record) {
      return { ok: false, code: 'plugin_not_installed', message: `Plugin ${JSON.stringify(name)} is not installed` };
    }
    if (record.enabled === enabled) {
      return { ok: true, plugin: await this.viewOf(record) };
    }

    if (!enabled) {
      const updated = await this.disablePluginLocked(record);
      this.options.changed();
      return { ok: true, plugin: await this.viewOf(updated) };
    }

    // Turning ON: resume suspended connections before reloading the daemon so `resolveMcpConnection` succeeds.
    const owned = this.options.mcpToolsets.ownedByPlugin(name);
    const updated: InstalledPluginRecord = { ...record, enabled: true };
    await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(async () => {
      for (const { id, connectionId } of owned) {
        if (connectionId !== undefined) this.options.toolConnections.resume(id, connectionId);
      }
      this.options.disabled.delete(name);
      try {
        await this.persist({
          schemaVersion: PLUGINS_SCHEMA_VERSION,
          plugins: { ...this.current.plugins, [name]: updated },
        });
      } catch (error) {
        this.options.disabled.add(name);
        for (const { id, connectionId } of owned) {
          if (connectionId !== undefined) this.options.toolConnections.suspend(id, connectionId);
        }
        throw error;
      }
      this.options.mcpToolsets.syncDisabledPluginsLocked();
      this.options.skills.syncDisabledPluginsLocked();
    }));

    // Auto-connect any `auth: 'none'` server that was added while this plugin was disabled.
    let finalRecord = updated;
    const newlyConnectedToolsets: string[] = [];
    const pendingNone = updated.servers.filter(s => s.toolsetId === null && s.auth === 'none');
    if (pendingNone.length > 0) {
      const pkgRead = await readPluginPackage(updated.directory);
      if (pkgRead.ok) {
        const nextServers = [...updated.servers];
        const nextProblems = [...updated.problems];
        let mutated = false;
        for (const entry of pendingNone) {
          const pkgServer = pkgRead.plugin.mcpServers.find(s => s.name === entry.name);
          if (!pkgServer || Object.keys(pkgServer.headers).length > 0) continue;
          const outcome = await this.probeAndMaybeConnectServer(name, pkgServer, true);
          const idx = nextServers.findIndex(s => s.name === entry.name);
          if (idx >= 0 && outcome.server) {
            nextServers[idx] = outcome.server;
            mutated = true;
            if (outcome.server.toolsetId !== null) newlyConnectedToolsets.push(outcome.server.toolsetId);
          }
          if (outcome.problem) {
            nextProblems.push(outcome.problem);
            mutated = true;
          }
        }
        if (mutated) {
          finalRecord = { ...updated, servers: nextServers, problems: nextProblems };
          await this.persist({
            schemaVersion: PLUGINS_SCHEMA_VERSION,
            plugins: { ...this.current.plugins, [name]: finalRecord },
          });
        }
      }
    }

    const toolsetIds = finalRecord.servers.flatMap(s => s.toolsetId === null ? [] : [s.toolsetId]);
    await this.botHooks?.syncDisabledEntries({ skillIds: finalRecord.skillIds, toolsetIds });
    if (finalRecord.skillIds.length > 0 || newlyConnectedToolsets.length > 0) {
      await this.botHooks?.seedEntries?.({
        skillIds: finalRecord.skillIds,
        toolsetIds: newlyConnectedToolsets,
      });
    }
    this.options.changed();
    return { ok: true, plugin: await this.viewOf(finalRecord) };
  }

  private async removeLocked(name: string): Promise<PluginsRemoveResult> {
    const record = this.current.plugins[name];
    if (!record) {
      return { ok: false, code: 'plugin_not_installed', message: `Plugin ${JSON.stringify(name)} is not installed` };
    }

    // Ruling 8: off first, then detach from Bots, then delete entries, keys, copy, and record.
    const disabledRecord = record.enabled ? await this.disablePluginLocked(record) : record;
    if (record.enabled) this.options.changed();

    const refusal = await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(async () => {
      const toolsetIds = uniqueSorted([
        ...this.options.mcpToolsets.ownedByPlugin(name).map(entry => entry.id),
        ...disabledRecord.servers.flatMap(s => s.toolsetId === null ? [] : [s.toolsetId]),
      ]);
      const skillIds = uniqueSorted([
        ...this.options.skills.ownedByPlugin(name),
        ...disabledRecord.skillIds,
      ]);

      if (skillIds.length > 0 || toolsetIds.length > 0) {
        await this.botHooks?.detachEntries({ skillIds, toolsetIds, clearMarkers: true });
      }

      const busyToolsets = this.options.mcpToolsets.openTurnUsersOfLocked(toolsetIds);
      if (busyToolsets.length > 0) {
        return {
          ok: false as const,
          code: 'mcp_toolset_in_use' as const,
          message: `Plugin ${JSON.stringify(name)} has MCP tools in use by an active Turn`,
          bots: busyToolsets,
        };
      }
      const busySkills = this.options.skills.openTurnUsersOfLocked(skillIds);
      if (busySkills.length > 0) {
        return {
          ok: false as const,
          code: 'skill_in_use' as const,
          message: `Plugin ${JSON.stringify(name)} has Skills in use by an active Turn`,
          bots: busySkills,
        };
      }

      await this.options.mcpToolsets.removePluginToolsetsLocked(name);
      await this.options.skills.replacePluginSkillsLocked(name, []);
      return undefined;
    }));

    if (refusal !== undefined) return refusal;

    const nextPlugins = { ...this.current.plugins };
    delete nextPlugins[name];
    this.options.disabled.delete(name);
    await this.persist({ schemaVersion: PLUGINS_SCHEMA_VERSION, plugins: nextPlugins });
    await rm(disabledRecord.directory, { recursive: true, force: true }).catch(() => {});
    await rmdir(path.join(this.options.copyRoot, name)).catch(() => {});
    this.options.changed();
    return { ok: true };
  }

  private async prepareServerLocked({ name, server }: PluginsPrepareServerParams): Promise<PluginsPrepareServerResult> {
    const record = this.current.plugins[name];
    if (!record) return { ok: false, code: 'plugin_not_installed' };
    if (!record.enabled) return { ok: false, code: 'plugin_disabled' };

    const pkgRead = await readPluginPackage(record.directory);
    if (!pkgRead.ok) return { ok: false, code: 'server_not_found' };
    const pkgServer = pkgRead.plugin.mcpServers.find(entry => entry.name === server);
    if (!pkgServer) return { ok: false, code: 'server_not_found' };
    if (Object.keys(pkgServer.headers).length > 0) return { ok: false, code: 'mcp_unsupported_headers' };

    const result = await this.options.toolConnections.prepareAddress(
      { name: server, address: pkgServer.url },
      this.options.mcpToolsets,
      { exactId: server, source: { plugin: name } },
    );
    if (result.ok) {
      const auth: PluginServerAuth | undefined = result.connection.kind === 'key' ? undefined : result.connection.kind;
      const existingIdx = record.servers.findIndex(s => s.name === server);
      const existingServer = existingIdx >= 0 ? record.servers[existingIdx]! : undefined;
      const updatedServer: InstalledPluginServer = {
        name: server,
        toolsetId: existingServer?.toolsetId ?? null,
        ...(auth === undefined ? {} : { auth }),
      };
      const nextServers = existingIdx >= 0
        ? record.servers.map((s, i) => (i === existingIdx ? updatedServer : s))
        : [...record.servers, updatedServer].sort((a, b) => byCodeUnit(a.name, b.name));
      const nextProblems = record.problems.filter(p => !(p.component === 'mcp' && p.id === server));
      if (JSON.stringify(nextServers) !== JSON.stringify(record.servers) || nextProblems.length !== record.problems.length) {
        await this.persist({
          schemaVersion: PLUGINS_SCHEMA_VERSION,
          plugins: {
            ...this.current.plugins,
            [name]: { ...record, servers: nextServers, problems: nextProblems },
          },
        });
        this.options.changed();
      }
    }
    return result;
  }

  private onServerConnected(pluginName: string, toolsetId: string, auth: PluginServerAuth): Promise<void> {
    return this.exclusive(async () => {
      const record = this.current.plugins[pluginName];
      if (!record) return;
      const existingIdx = record.servers.findIndex(s => s.name === toolsetId);
      const updatedServer: InstalledPluginServer = { name: toolsetId, toolsetId, auth };
      const nextServers = existingIdx >= 0
        ? record.servers.map((s, i) => (i === existingIdx ? updatedServer : s))
        : [...record.servers, updatedServer].sort((a, b) => byCodeUnit(a.name, b.name));
      const nextProblems = record.problems.filter(p => !(p.component === 'mcp' && p.id === toolsetId));
      await this.persist({
        schemaVersion: PLUGINS_SCHEMA_VERSION,
        plugins: {
          ...this.current.plugins,
          [pluginName]: { ...record, servers: nextServers, problems: nextProblems },
        },
      });
      if (record.enabled) {
        await this.botHooks?.seedEntries?.({ toolsetIds: [toolsetId] });
      }
      this.options.changed();
    });
  }
}
