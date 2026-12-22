import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { GRANTABLE_MCP_SERVER_NAME, isReservedMcpServerName } from '@byok-sdk/client';
import { CONFIGURED_SKILLS_MAX_ITEMS, CONFIGURED_TOOLSETS_MAX_ITEMS, SkillIdSchema, ToolsetIdSchema } from '@byok-sdk/protocol';
import type { McpToolsetsController } from '../settings/domain.ts';
import type { SkillsController } from '../settings/skills-controller.ts';
import { BRAVE, ToolDisconnectError, type ToolConnections } from '../tools/connections.ts';
import { copySkillFolder, PluginCopyError, prunePluginCopies } from './copy.ts';
import { readPluginPackage } from './reader.ts';
import { PLUGINS_SCHEMA_VERSION, type InstalledPluginRecord, type InstalledPluginServer, type OpenedPluginsStore } from './store.ts';
import type {
  PluginInstallProblem, PluginProblemComponent, PluginServerState, PluginServerView, PluginSkillView, PluginState,
  PluginView, PluginsAddFolderResult, PluginsListView, PluginsPrepareServerParams, PluginsPrepareServerResult,
  PluginsRemoveResult, PluginsSetEnabledResult,
} from './types.ts';

export interface PluginBotHooks {
  detachEntries(input: { readonly skillIds: readonly string[]; readonly toolsetIds: readonly string[] }): Promise<void>;
  syncBots(): Promise<void>;
  notAddedTo(kind: 'skills' | 'toolsets', id: string): readonly string[];
}

export interface PluginsServiceOptions {
  readonly store: OpenedPluginsStore;
  readonly copyRoot: string;
  readonly mcpToolsets: McpToolsetsController;
  readonly skills: SkillsController;
  readonly toolConnections: ToolConnections;
  readonly changed: () => void;
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isValidServerId = (name: string): boolean =>
  name !== BRAVE && ToolsetIdSchema.safeParse(name).success && GRANTABLE_MCP_SERVER_NAME.test(name) && !isReservedMcpServerName(name);
const issue = (component: PluginProblemComponent, id: string | null, code: string, message: string): PluginInstallProblem =>
  ({ component, id, code, message });
const serverIssue = (name: string, code: string): PluginInstallProblem => issue(
  'mcp', name, code,
  `Server ${JSON.stringify(name)} ${code === 'mcp_unsupported_headers' ? 'declares static HTTP headers, which are not supported yet' : `could not be prepared (${code})`}`,
);

function pluginStateOf(skills: readonly PluginSkillView[], servers: readonly PluginServerView[], problems: readonly PluginInstallProblem[]): PluginState {
  if (servers.some(s => s.state === 'error') || skills.some(s => s.status === 'missing' || s.status === 'invalid')) return 'error';
  if (servers.some(s => s.state === 'needs_sign_in')) return 'needs_sign_in';
  if (servers.some(s => s.state === 'needs_key')) return 'needs_key';
  return skills.length === 0 && servers.length === 0 && problems.some(p => p.code !== 'unknown_field') ? 'error' : 'usable';
}

/** Manages installed Agent Plugins packages over `plugins.json`, both libraries, and `ToolConnections`. */
export class PluginsService {
  private queue: Promise<unknown> = Promise.resolve();
  private botHooks: PluginBotHooks | undefined;

  constructor(private readonly options: PluginsServiceOptions) {}

  bindBotHooks(hooks: PluginBotHooks): void {
    if (this.botHooks !== undefined) throw new Error('Plugin Bot hooks are already bound');
    this.botHooks = hooks;
  }

  private hooks(): PluginBotHooks {
    if (this.botHooks === undefined) throw new Error('Plugin Bot hooks are not bound yet');
    return this.botHooks;
  }

  private exclusive<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.catch(() => undefined).then(work);
    this.queue = run;
    return run;
  }

  /** Verified (or, for `'all'`, also disabled-plugin) Skills and connected MCP toolsets owned by installed plugins. */
  entries(scope: 'enabled' | 'all'): { readonly skillIds: readonly string[]; readonly toolsetIds: readonly string[] } {
    const skillIds: string[] = [];
    const toolsetIds: string[] = [];
    for (const [name, record] of Object.entries(this.options.store.current.plugins)) {
      if (scope === 'enabled' && !record.enabled) continue;
      for (const id of this.options.skills.ownedByPlugin(name)) {
        const status = this.options.skills.skillStatus(id);
        if (record.enabled ? status === 'verified' : status === 'disabled') skillIds.push(id);
      }
      for (const { id } of this.options.mcpToolsets.ownedByPlugin(name)) toolsetIds.push(id);
    }
    return { skillIds: skillIds.sort(byCodeUnit), toolsetIds: toolsetIds.sort(byCodeUnit) };
  }

  hasPlugins(): boolean { return Object.keys(this.options.store.current.plugins).length > 0; }

  syncBots(): Promise<void> { return this.exclusive(() => this.hooks().syncBots()); }

  list(): Promise<PluginsListView> {
    return this.exclusive(async () => {
      const addresses = await this.options.toolConnections.addresses();
      return { plugins: Object.keys(this.options.store.current.plugins).sort(byCodeUnit).map(name => this.viewOf(name, addresses)) };
    });
  }

  private savePlugin(name: string, record: InstalledPluginRecord | undefined): Promise<void> {
    const plugins = { ...this.options.store.current.plugins };
    if (record === undefined) delete plugins[name];
    else plugins[name] = record;
    return this.options.store.save({ schemaVersion: PLUGINS_SCHEMA_VERSION, plugins });
  }

  private viewOf(name: string, addresses: ReadonlyMap<string, 'added' | 'remote'>): PluginView {
    const record = this.options.store.current.plugins[name]!;
    const hooks = this.hooks();
    const isCurrent = (id: string) => this.options.mcpToolsets.isPluginToolsetCurrent(name, id);
    const skills: PluginSkillView[] = this.options.skills.ownedByPlugin(name).map(id => {
      const notAdded = hooks.notAddedTo('skills', id);
      return { id, status: record.enabled ? this.options.skills.skillStatus(id) : 'disabled', ...(notAdded.length > 0 ? { notAddedTo: notAdded } : {}) };
    });
    const servers: PluginServerView[] = record.servers.map(server => {
      const isConnected = isCurrent(server.name);
      let state: PluginServerState;
      if (isConnected) {
        const addr = addresses.get(server.url);
        state = addr === 'added' ? 'usable' : addr === 'remote' ? 'needs_sign_in' : 'error';
      } else if (server.auth === 'oauth') state = 'needs_sign_in';
      else if (server.auth === 'token') state = 'needs_key';
      else if (!record.enabled && !record.problems.some(p => p.component === 'mcp' && p.id === server.name)) state = 'usable';
      else state = 'error';
      const notAdded = isConnected ? hooks.notAddedTo('toolsets', server.name) : [];
      return { name: server.name, toolsetId: isConnected ? server.name : null, state, ...(notAdded.length > 0 ? { notAddedTo: notAdded } : {}) };
    });
    const problems = record.problems.filter(p => !(p.component === 'mcp' && p.id !== null && isCurrent(p.id)));
    return {
      name, enabled: record.enabled, state: pluginStateOf(skills, servers, problems), skills, servers, problems,
      ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
      ...(record.version === undefined ? {} : { version: record.version }),
      ...(record.description === undefined ? {} : { description: record.description }),
    };
  }

  install(folderPath: string): Promise<PluginsAddFolderResult> {
    return this.exclusive(async () => {
      const sourceRead = await readPluginPackage(folderPath);
      if (!sourceRead.ok) {
        return { ok: false, code: 'invalid_package', message: sourceRead.problems[0]?.message ?? 'Invalid plugin package', problems: sourceRead.problems };
      }
      const pkg = sourceRead.plugin;
      const pluginName = pkg.manifest.name;
      const existing = this.options.store.current.plugins[pluginName];
      const enabled = existing?.enabled ?? true;
      const problems: PluginInstallProblem[] = [...pkg.problems];

      // Copy only Skill folders under per-Skill limits into a fresh version directory.
      const copyDir = path.join(this.options.copyRoot, pluginName, randomUUID());
      await mkdir(copyDir, { recursive: true, mode: 0o700 });
      const copiedSkills: { readonly id: string; readonly path: string }[] = [];
      for (const skill of pkg.skills) {
        if (!SkillIdSchema.safeParse(skill.id).success) {
          problems.push(issue('skills', skill.id, 'invalid_skill_id', `Skill ${JSON.stringify(skill.id)} does not match the Skill id rules`));
          continue;
        }
        if (copiedSkills.length >= CONFIGURED_SKILLS_MAX_ITEMS) {
          problems.push(issue('skills', skill.id, 'skill_library_full', `The Skills library already holds ${CONFIGURED_SKILLS_MAX_ITEMS} skills`));
          continue;
        }
        try {
          copiedSkills.push({ id: skill.id, path: await copySkillFolder(pkg.root, skill.dir, path.join(copyDir, skill.id)) });
        } catch (error) {
          if (error instanceof PluginCopyError) { problems.push(issue('skills', skill.id, error.code, error.message)); continue; }
          await rm(copyDir, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
      }

      const otherPluginServers = new Set(
        Object.entries(this.options.store.current.plugins)
          .filter(([other]) => other !== pluginName)
          .flatMap(([, record]) => record.servers.map(s => s.name)),
      );
      const prevServers = new Map((existing?.servers ?? []).map(s => [s.name, s] as const));
      const { displayName, version, description } = pkg.manifest;
      let disconnectError: ToolDisconnectError | undefined;
      const refusal = await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(async () => {
        this.options.toolConnections.cancelPlugin(pluginName);
        const ownedSkills = this.options.skills.ownedByPlugin(pluginName);
        const ownedToolsets = this.options.mcpToolsets.ownedByPlugin(pluginName).map(entry => entry.id);
        const ownedToolsetSet = new Set(ownedToolsets);
        const otherSkillsCount = this.options.skills.totalSavedCountLocked() - ownedSkills.length;
        const acceptedSkills: { id: string; path: string }[] = [];
        const acceptedSet = new Set<string>();

        for (const skill of copiedSkills) {
          let bad: PluginInstallProblem | undefined;
          if (this.options.skills.hasSkill(skill.id) && this.options.skills.ownerOf(skill.id)?.plugin !== pluginName) {
            bad = issue('skills', skill.id, 'skill_id_taken', `Skill ${JSON.stringify(skill.id)} conflicts with an existing Skill`);
          } else {
            const probe = this.options.skills.probePluginSkill(skill.id, skill.path);
            if (!probe.ok) bad = issue('skills', skill.id, probe.code, probe.message);
            else if (otherSkillsCount + acceptedSkills.length >= CONFIGURED_SKILLS_MAX_ITEMS) {
              bad = issue('skills', skill.id, 'skill_library_full', `The Skills library already holds ${CONFIGURED_SKILLS_MAX_ITEMS} skills`);
            }
          }
          if (bad) { problems.push(bad); await rm(skill.path, { recursive: true, force: true }).catch(() => {}); continue; }
          acceptedSet.add(skill.id);
          acceptedSkills.push(skill);
        }

        const servers: InstalledPluginServer[] = [];
        const keptServerNames = new Set<string>();
        for (const server of pkg.mcpServers) {
          if (Object.keys(server.headers).length > 0) { problems.push(serverIssue(server.name, 'mcp_unsupported_headers')); continue; }
          if (!isValidServerId(server.name)) { problems.push(serverIssue(server.name, 'name_invalid')); continue; }
          if (otherPluginServers.has(server.name)
            || this.options.mcpToolsets.isLockedName(server.name)
            || (this.options.mcpToolsets.hasToolset(server.name) && !ownedToolsetSet.has(server.name))) {
            problems.push(serverIssue(server.name, 'tool_id_taken'));
            continue;
          }
          if (servers.length >= CONFIGURED_TOOLSETS_MAX_ITEMS) {
            problems.push(serverIssue(server.name, 'mcp_toolset_limit_exceeded'));
            continue;
          }
          const prev = prevServers.get(server.name);
          if (this.options.mcpToolsets.isPluginToolsetCurrent(pluginName, server.name, server.url)) {
            keptServerNames.add(server.name);
          }
          servers.push({
            name: server.name, url: server.url,
            ...(prev?.url === server.url && prev.auth !== undefined ? { auth: prev.auth } : {}),
          });
        }
        const nextServerNames = new Set(servers.map(s => s.name));

        // Left: entries no longer in the accepted package (detach from Bots + clear markers).
        // Moved: servers still in the package with a different URL (remove from library only; Bots keep selections).
        const leftSkillIds = ownedSkills.filter(id => !acceptedSet.has(id));
        const prevServerNames = new Set([...ownedToolsets, ...(existing?.servers.map(s => s.name) ?? [])]);
        const leftToolsetIds = [...prevServerNames].filter(id => !nextServerNames.has(id));
        const removeFromLibraryIds = ownedToolsets.filter(id => !keptServerNames.has(id));
        const busy = [...this.options.mcpToolsets.openTurnUsersOfLocked(removeFromLibraryIds), ...this.options.skills.openTurnUsersOfLocked(leftSkillIds)];
        if (busy.length > 0) {
          await rm(copyDir, { recursive: true, force: true }).catch(() => {});
          return {
            ok: false as const, code: 'in_use' as const,
            message: `Plugin ${JSON.stringify(pluginName)} has items in use by an active Turn`,
            bots: [...new Map(busy.map(b => [b.id, b] as const)).values()],
          };
        }

        // Write the record BEFORE mutating libraries so a crash never strands unowned entries.
        await this.savePlugin(pluginName, {
          ...(displayName === undefined ? {} : { displayName }),
          ...(version === undefined ? {} : { version }),
          ...(description === undefined ? {} : { description }),
          directory: copyDir, enabled, servers, problems,
        });
        // Bots first: a crash may leave an unused library entry, but never a Bot that names a missing one.
        if (leftSkillIds.length > 0 || leftToolsetIds.length > 0) {
          await this.hooks().detachEntries({ skillIds: leftSkillIds, toolsetIds: leftToolsetIds });
        }
        if (removeFromLibraryIds.length > 0) {
          try { await this.options.mcpToolsets.removePluginToolsetsLocked(pluginName, removeFromLibraryIds); }
          catch (error) {
            if (!(error instanceof ToolDisconnectError)) throw error;
            disconnectError = error;
          }
        }
        await this.options.skills.replacePluginSkillsLocked(pluginName, acceptedSkills);
        return undefined;
      })).catch(async (error: unknown) => {
        // The record may already name a moved server while the library keeps the old one: take it from the Bots at once.
        await this.hooks().syncBots();
        throw error;
      });
      if (refusal !== undefined) return refusal;

      // Before the servers are probed, which can take long: no Turn may still ask for a server that moved.
      await this.hooks().syncBots();
      if (enabled) {
        await this.connectServers(pluginName);
        await this.hooks().syncBots();
      }
      await prunePluginCopies(this.options.copyRoot, pluginName, copyDir);
      this.options.changed();
      if (disconnectError !== undefined) throw disconnectError;
      return { ok: true, plugin: this.viewOf(pluginName, await this.options.toolConnections.addresses()), updated: existing !== undefined };
    });
  }

  /** Probes every unconnected server of an enabled plugin, connects `none` servers, and updates cached auth/problems. */
  private async connectServers(pluginName: string): Promise<void> {
    const record = this.options.store.current.plugins[pluginName];
    if (!record?.enabled) return;
    const isCurrent = (id: string) => this.options.mcpToolsets.isPluginToolsetCurrent(pluginName, id);
    const unconnected = new Set(record.servers.filter(s => !isCurrent(s.name)).map(s => s.name));
    if (unconnected.size === 0) return;

    const nextProblems = record.problems.filter(p => !(p.component === 'mcp' && p.id !== null && unconnected.has(p.id)));
    const nextServers: InstalledPluginServer[] = [];
    for (const server of record.servers) {
      if (isCurrent(server.name)) { nextServers.push(server); continue; }
      const prepared = await this.options.toolConnections.prepareAddress(
        { name: server.name, address: server.url }, this.options.mcpToolsets, { exactId: server.name, source: { plugin: pluginName } },
      );
      if (!prepared.ok) { nextProblems.push(serverIssue(server.name, prepared.code)); nextServers.push({ name: server.name, url: server.url }); continue; }
      const { connection } = prepared;
      if (connection.kind === 'none') {
        const res = await this.options.toolConnections.connect(
          { key: connection.key, revision: connection.revision },
          async () => this.options.toolConnections.preparedConnection(connection.key),
          this.options.mcpToolsets,
        );
        this.options.toolConnections.cancelPlugin(pluginName);
        if (res.ok) nextServers.push({ name: server.name, url: server.url, auth: 'none' });
        else { nextProblems.push(serverIssue(server.name, res.code)); nextServers.push({ name: server.name, url: server.url }); }
      } else {
        this.options.toolConnections.cancelPlugin(pluginName);
        nextServers.push({ name: server.name, url: server.url, ...(connection.kind === 'key' ? {} : { auth: connection.kind }) });
      }
    }
    await this.savePlugin(pluginName, { ...record, servers: nextServers, problems: nextProblems });
  }

  private async disablePlugin(name: string, record: InstalledPluginRecord): Promise<void> {
    await this.savePlugin(name, { ...record, enabled: false });
    await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(() => {
      this.options.toolConnections.cancelPlugin(name);
      for (const { id, connectionId } of this.options.mcpToolsets.ownedByPlugin(name)) {
        if (connectionId !== undefined) this.options.toolConnections.suspend(id, connectionId);
      }
      this.options.mcpToolsets.syncDisabledPluginsLocked();
      this.options.skills.syncDisabledPluginsLocked();
    }));
    await this.hooks().syncBots();
  }

  setEnabled(name: string, enabled: boolean): Promise<PluginsSetEnabledResult> {
    return this.exclusive(async () => {
      const record = this.options.store.current.plugins[name];
      if (!record) return { ok: false, code: 'plugin_not_installed', message: `Plugin ${JSON.stringify(name)} is not installed` };
      if (!enabled) {
        if (record.enabled) await this.disablePlugin(name, record);
      } else {
        if (!record.enabled) {
          await this.savePlugin(name, { ...record, enabled: true });
          await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(() => {
            for (const { id, connectionId } of this.options.mcpToolsets.ownedByPlugin(name)) {
              if (connectionId !== undefined) this.options.toolConnections.resume(id, connectionId);
            }
            this.options.mcpToolsets.syncDisabledPluginsLocked();
            this.options.skills.syncDisabledPluginsLocked();
          }));
        }
        // Also for a plugin that is already on: turning it on again tries the servers that could not be reached.
        await this.connectServers(name);
        await this.hooks().syncBots();
      }
      this.options.changed();
      return { ok: true, plugin: this.viewOf(name, await this.options.toolConnections.addresses()) };
    });
  }

  remove(name: string): Promise<PluginsRemoveResult> {
    return this.exclusive(async () => {
      const record = this.options.store.current.plugins[name];
      if (!record) return { ok: false, code: 'plugin_not_installed', message: `Plugin ${JSON.stringify(name)} is not installed` };
      if (record.enabled) { await this.disablePlugin(name, record); this.options.changed(); }

      let disconnectError: ToolDisconnectError | undefined;
      const refusal = await this.options.mcpToolsets.exclusive(() => this.options.skills.exclusive(async () => {
        this.options.toolConnections.cancelPlugin(name);
        const ownedToolsets = this.options.mcpToolsets.ownedByPlugin(name).map(entry => entry.id);
        const allServerIds = [...new Set([...ownedToolsets, ...record.servers.map(s => s.name)])];
        const skillIds = this.options.skills.ownedByPlugin(name);
        const busyToolsets = this.options.mcpToolsets.openTurnUsersOfLocked(ownedToolsets);
        if (busyToolsets.length > 0) return { ok: false as const, code: 'mcp_toolset_in_use' as const, message: `Plugin ${JSON.stringify(name)} has MCP tools in use by an active Turn`, bots: busyToolsets };
        const busySkills = this.options.skills.openTurnUsersOfLocked(skillIds);
        if (busySkills.length > 0) return { ok: false as const, code: 'skill_in_use' as const, message: `Plugin ${JSON.stringify(name)} has Skills in use by an active Turn`, bots: busySkills };

        if (skillIds.length > 0 || allServerIds.length > 0) {
          await this.hooks().detachEntries({ skillIds, toolsetIds: allServerIds });
        }
        try { await this.options.mcpToolsets.removePluginToolsetsLocked(name); }
        catch (error) {
          if (!(error instanceof ToolDisconnectError)) throw error;
          disconnectError = error;
        }
        await this.options.skills.replacePluginSkillsLocked(name, []);
        return undefined;
      }));
      if (refusal !== undefined) return refusal;

      await this.savePlugin(name, undefined);
      await prunePluginCopies(this.options.copyRoot, name);
      this.options.changed();
      if (disconnectError !== undefined) throw disconnectError;
      return { ok: true };
    });
  }

  prepareServer({ name, server }: PluginsPrepareServerParams): Promise<PluginsPrepareServerResult> {
    return this.exclusive(async () => {
      const record = this.options.store.current.plugins[name];
      if (!record) return { ok: false, code: 'plugin_not_installed' };
      if (!record.enabled) return { ok: false, code: 'plugin_disabled' };
      const entry = record.servers.find(s => s.name === server);
      if (!entry) {
        return { ok: false, code: record.problems.some(p => p.component === 'mcp' && p.id === server && p.code === 'mcp_unsupported_headers') ? 'mcp_unsupported_headers' : 'server_not_found' };
      }
      return this.options.toolConnections.prepareAddress(
        { name: server, address: entry.url }, this.options.mcpToolsets, { exactId: server, source: { plugin: name } },
      );
    });
  }
}
