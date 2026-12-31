import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type OpenedDevice as Daemon, type McpRemoteAuthRequirement } from '@byok-sdk/device';
import { TestSkillRegistry as SkillRegistry } from '../../test/skill-registry.test-support.ts';
import type { McpRemoteClient, McpToolsetConfig } from '@byok-sdk/runtime';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { CONFIGURED_SKILLS_MAX_ITEMS, CONFIGURED_TOOLSETS_MAX_ITEMS } from '@byok-sdk/wire';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { storeToolToken } from '../../custody/tool.ts';
import { saveBotRecord } from '../conversation/create-bot.ts';
import { createPermissionsController, permissionsFile, permissionsStore, readPermissions } from '../permissions/domain.ts';
import { toolDecisionStore } from '../permissions/tool-rules.ts';
import { McpToolsetsController } from '../settings/domain.ts';
import { daemonToolsets, mcpToolsetsFile, mcpToolsetsStore } from '../settings/mcp-store.ts';
import { readSkillsLibrary, SkillsController, type SkillsDaemon } from '../settings/skills-controller.ts';
import { skillsFile, skillsStore } from '../settings/skills-store.ts';
import {
  canBotTakeEntry, HostStore, newBotDefaults, USER_BOT_SKILLS_MAX, USER_BOT_TOOLSETS_MAX, type BotEntryEligibility,
} from '../store/store.ts';
import { BRAVE, remoteSecrets, ToolConnections } from '../tools/connections.ts';
import { toolsDomain } from '../tools/domain.ts';
import { pluginsDomain } from './domain.ts';
import { botId, turnId } from '@byok-sdk/bot-collaboration';
import { tenantId } from '@byok-sdk/kernel';
import { mainThread } from '../bots/contract.ts';
import { testCaller } from '../../test/report-store.test-support.ts';
import { createPluginCheckService, installPluginActions, resolveBotPluginFolder } from './creator.ts';
import { MCP_SCHEMA_1_1_0, PLUGIN_SCHEMA_1_1_0 } from '@byok-sdk/device';
import { PluginsService } from './service.ts';
import { stagePluginPackage } from '@byok-sdk/device';
import { openPluginsStore, pluginsCopyRoot, pluginsFile } from './store.ts';

async function writePluginFolder(
  root: string,
  dirName: string,
  spec: {
    readonly name: string;
    readonly version?: string;
    readonly skills?: readonly { readonly id: string; readonly body?: string }[];
    readonly servers?: Readonly<Record<string, { readonly url: string; readonly headers?: Readonly<Record<string, string>> }>>;
  },
): Promise<string> {
  const dir = path.join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'plugin.json'), JSON.stringify({
    $schema: PLUGIN_SCHEMA_1_1_0, name: spec.name, ...(spec.version ? { version: spec.version } : {}),
  }));
  for (const skill of spec.skills ?? []) {
    const skillDir = path.join(dir, 'skills', skill.id);
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), `---\nname: ${skill.id}\ndescription: Skill ${skill.id}\n---\n\n${skill.body ?? 'Instructions.'}\n`);
  }
  if (spec.servers && Object.keys(spec.servers).length > 0) {
    const mcpServers = Object.fromEntries(Object.entries(spec.servers).map(([name, s]) => [
      name, { type: 'streamable-http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) },
    ]));
    await writeFile(path.join(dir, 'mcp.json'), JSON.stringify({ $schema: MCP_SCHEMA_1_1_0, mcpServers }));
  }
  return dir;
}

const MODELS = [
  { id: 'full', label: 'Full', runtime: 'pi', keyProfile: false, mcpToolsets: true, skills: true, resources: true },
  { id: 'basic', label: 'Basic', runtime: 'pi', keyProfile: false, mcpToolsets: false, skills: false, resources: false },
] as const;

async function setup(
  authByUrl: Record<string, McpRemoteAuthRequirement | 'down'> = {},
  options: { failNextSkillsWrite?: { fail: boolean }; failNextToolsetsWrite?: { fail: boolean } } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-service-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const grants = new Set<string>();
  const secrets = new InMemoryKeyStore<string>();
  const client: McpRemoteClient = {
    serverInfo: () => ({ name: 'fixture', version: '1' }),
    listTools: vi.fn(async () => [{ name: 'ping', inputSchema: { type: 'object' as const } }]),
    callTool: vi.fn(),
    close: vi.fn(async () => {}),
  };
  const ports: ConstructorParameters<typeof ToolConnections>[0] = {
    productId: 'fixture',
    shutdown: new AbortController().signal,
    oauth: {
      status: async url => (grants.has(url) ? 'connected' : 'none'),
      probe: vi.fn(async (url: string, opts: { headers?: Readonly<Record<string, string>> } = {}) => {
        const mode = authByUrl[url] ?? 'none';
        if (mode === 'down') throw new Error('offline');
        if (opts.headers) return opts.headers.authorization === 'Bearer good-token' ? 'none' : 'token';
        return mode;
      }),
      authorize: vi.fn(async ({ serverUrl }: { serverUrl: string }) => { grants.add(serverUrl); return { state: 'succeeded' as const }; }),
      connect: vi.fn(async () => client),
      disconnect: vi.fn(async (url: string) => { grants.delete(url); }),
    },
    connectHttp: vi.fn(async () => client),
    remote: remoteSecrets(secrets),
  };

  const storeFile = path.join(root, 'store.sqlite');
  let hostStore = HostStore.open(storeFile);
  onTestFinished(() => { try { hostStore.close(); } catch { /* closed */ } });

  const openToolsets: { botId: string; toolsets: readonly string[] }[] = [];
  const openSkills: { botId: string; skills: readonly string[] }[] = [];

  const boot = async (currentStore: HostStore) => {
    const pStore = await openPluginsStore(pluginsFile(root));
    const rawToolsetsStore = mcpToolsetsStore(mcpToolsetsFile(root));
    const tStore = {
      ...rawToolsetsStore,
      async write(next: Parameters<typeof rawToolsetsStore.write>[0]) {
        if (options.failNextToolsetsWrite?.fail) {
          options.failNextToolsetsWrite.fail = false;
          throw new Error('simulated mcp-toolsets.json write failure');
        }
        await rawToolsetsStore.write(next);
      },
    };
    const initialToolsets = await tStore.read();
    const connections = new ToolConnections(ports, initialToolsets);

    let daemonToolsetConfigs: Record<string, McpToolsetConfig> = daemonToolsets(initialToolsets, pStore.isDisabled);
    let toolsetRev = 0;
    const toolsetStatus = () => ({
      revision: String(toolsetRev),
      toolsets: Object.entries(daemonToolsetConfigs).sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, config]) => ({
        id, serverCount: 1, definitionRevision: `sha256:${createHash('sha256').update(JSON.stringify(config)).digest('hex')}`,
        observedTools: { observedAt: '2026-01-01T00:00:00.000Z', servers: { [id]: ['ping'] } },
      })),
    });
    const mcpDaemon = {
      status: () => ({ toolsets: toolsetStatus() }),
      reloadMcpToolsets: (configs: Record<string, McpToolsetConfig>) => {
        for (const [id, config] of Object.entries(configs)) {
          const srv = config.mcpServers[id];
          if (srv && 'connectionId' in srv && !connections.resolve({ toolsetId: id, serverName: id, connectionId: srv.connectionId })) {
            throw new Error(`Connection ${id} is not available`);
          }
        }
        daemonToolsetConfigs = { ...configs };
        toolsetRev += 1;
        return { ...toolsetStatus(), changed: true };
      },
    } as unknown as Pick<Daemon, 'status' | 'reloadMcpToolsets'>;

    const rawSkillsStore = skillsStore(skillsFile(root));
    const sStore = {
      ...rawSkillsStore,
      async write(next: Parameters<typeof rawSkillsStore.write>[0]) {
        if (options.failNextSkillsWrite?.fail) {
          options.failNextSkillsWrite.fail = false;
          throw new Error('simulated skills.json write failure');
        }
        await rawSkillsStore.write(next);
      },
    };
    const initialLibrary = await readSkillsLibrary(sStore, pStore.isDisabled);
    const skillRegistry = new SkillRegistry(initialLibrary.verified);
    const skillsDaemon: SkillsDaemon = {
      status: () => ({ skills: skillRegistry.status() }),
      reloadSkills: (skills, revision) => skillRegistry.reload(skills, revision),
    };

    const changed = vi.fn();
    const saved = await readPermissions(permissionsFile(root));
    const permissions = createPermissionsController({
      permissions: permissionsStore(saved), toolDecisions: toolDecisionStore(saved.tools ?? {}), productToolsets: { rows: [], mcpToolRules: [] },
      connectedServers: () => mcpToolsets.connectedServers(), hostStorageRoot: root, changed,
    });
    const mcpToolsets = new McpToolsetsController(mcpDaemon, tStore, initialToolsets, changed, pStore, [], [], [], [], connections, permissions);
    const skills = new SkillsController(skillsDaemon, sStore, initialLibrary, changed, pStore.isDisabled);
    mcpToolsets.bindPolicy({ bots: () => currentStore.bots(), running: async () => openToolsets });
    skills.bindPolicy({ bots: () => currentStore.bots(), running: async () => openSkills });

    const eligibility: BotEntryEligibility = {
      supports: (kind, modelId) => MODELS.some(m => m.id === modelId && (kind === 'skills' ? m.skills : m.mcpToolsets)),
      canAddToolset: (current, id) => { try { return mcpToolsets.checkBotToolsets([...current, id]) === undefined; } catch { return false; } },
    };
    const service = new PluginsService({ store: pStore, copyRoot: pluginsCopyRoot(root), mcpToolsets, skills, toolConnections: connections, permissions, changed });
    let given: Record<string, { skills: readonly string[]; toolsets: readonly string[] }> = {};
    const pushToHost = () => {
      given = Object.fromEntries(currentStore.bots().map(b => [b.id, {
        skills: (b.skills ?? []).filter(id => !skills.isDisabledPluginSkill(id)),
        toolsets: (b.toolsets ?? []).filter(id => !mcpToolsets.isPluginToolsetUnavailable(id)),
      }]));
    };
    const syncBots = () => {
      currentStore.seedPluginDefaults(service.entries('enabled'), (kind, bot, id, cur) => canBotTakeEntry(eligibility, kind, bot.model, cur, id));
      pushToHost();
    };
    service.bindBotHooks({
      detachEntries: async ({ skillIds, toolsetIds }) => { currentStore.detachBotEntries(skillIds, toolsetIds); pushToHost(); },
      syncBots: async () => { syncBots(); },
      notAddedTo: (kind, id) => currentStore.bots()
        .filter(b => {
          const list = (kind === 'toolsets' ? b.toolsets : b.skills) ?? [];
          return !list.includes(id) && !canBotTakeEntry(eligibility, kind, b.model, list, id);
        })
        .map(b => b.id).sort(),
    });
    syncBots();

    const { handlers: pluginHandlers } = pluginsDomain(service);
    const { handlers: toolHandlers } = toolsDomain(
      { mcpToolsets, skills, plugins: service, toolConnections: connections, changed, daemon: { status: () => ({ activeTaskCount: 0 }) } } as unknown as Parameters<typeof toolsDomain>[0],
      { entries: [], catalogRoot: path.join(root, 'catalog'), places: async () => ({ home: root, env: {} }), needs: async () => ({ programs: new Set(), modules: new Set() }) },
    );
    const saveBot = (input: Parameters<typeof saveBotRecord>[1]) => mcpToolsets.exclusive(() => skills.exclusive(checkSkills =>
      saveBotRecord({
        roster: { save: async profile => { currentStore.saveBot(profile); pushToHost(); }, setMode: async () => {} },
        store: currentStore, models: () => MODELS, checkToolsets: (ids, rev) => mcpToolsets.checkBotToolsets(ids, rev),
        checkSkills, newBotDefaults: (modelId, picked) => newBotDefaults(eligibility, [], service.entries('all'), modelId, picked), hasResources: () => false, changed,
      }, input)));

    return {
      pStore, tStore, sStore: rawSkillsStore, connections, mcpToolsets, skills, service, pluginHandlers, toolHandlers, saveBot,
      given: () => given,
      allow: async (server: string) => { expect(await permissions.allowTool(server, 'ping')).toMatchObject({ ok: true }); },
      /** The decision on `ping` of every connected server. */
      decisions: () => Object.fromEntries(permissions.view().tools.filter(row => row.family === 'connected').map(row => [row.server, row.decision])),
      daemonToolsets: () => Object.keys(daemonToolsetConfigs).sort(),
      daemonSkills: () => [...skillRegistry.status().configuredSkills].sort(),
    };
  };

  let live = await boot(hostStore);
  return {
    root, secrets, grants, ports, openToolsets, openSkills,
    get store() { return hostStore; },
    get live() { return live; },
    async restart() {
      hostStore.close();
      hostStore = HostStore.open(storeFile);
      live = await boot(hostStore);
      return live;
    },
  };
}

describe('PluginsService', () => {
  it('installs Skills and none-auth servers at once while leaving token servers unconnected until prepared and connected', async () => {
    const OPEN = 'https://open.example/mcp';
    const KEYED = 'https://keyed.example/mcp';
    const f = await setup({ [OPEN]: 'none', [KEYED]: 'token' });
    f.store.saveBot({ id: 'bot-1', name: 'Helper', role: 'H', persona: 'Hi', model: 'full' });

    const pkg = await writePluginFolder(f.root, 'pkg-v1', {
      name: 'acme', version: '1.0.0', skills: [{ id: 'greet' }], servers: { open: { url: OPEN }, keyed: { url: KEYED } },
    });
    const res = await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    expect(res).toMatchObject({
      ok: true, updated: false,
      plugin: {
        name: 'acme', version: '1.0.0', enabled: true, state: 'needs_key',
        skills: [{ id: 'greet', status: 'verified' }],
        servers: [{ name: 'keyed', toolsetId: null, state: 'needs_key' }, { name: 'open', toolsetId: 'open', state: 'usable' }],
        problems: [],
      },
    });
    expect(Object.keys((await f.live.tStore.read()).toolsets)).toEqual(['open']);
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ skills: ['greet'], toolsets: ['open'] });

    // Prepare + custody key + tools.connect writes the entry and seeds Bots.
    const prepared = await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'keyed' });
    const conn = (prepared as Extract<typeof prepared, { ok: true }>).connection;
    await storeToolToken(f.secrets, conn.revision, 'good-token');
    expect(await f.live.toolHandlers['tools.connect']({ key: conn.key, revision: conn.revision })).toEqual({ ok: true, id: 'keyed' });

    expect((await f.live.pluginHandlers['plugins.list'](undefined)).plugins[0]).toMatchObject({
      state: 'usable',
      servers: [{ name: 'keyed', toolsetId: 'keyed', state: 'usable' }, { name: 'open', toolsetId: 'open', state: 'usable' }],
    });
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ skills: ['greet'], toolsets: ['keyed', 'open'] });
    expect((await f.live.tStore.read()).toolsets.keyed?.source).toEqual({ plugin: 'acme' });
    expect((await f.live.sStore.read()).skills.greet?.source).toEqual({ plugin: 'acme' });
  });

  it('installs a plugin whose name is a member of Object.prototype', async () => {
    const f = await setup({});
    const pkg = await writePluginFolder(f.root, 'odd', { name: 'constructor', version: '1.0.0', skills: [{ id: 'greet' }], servers: {} });
    expect(await f.live.pluginHandlers['plugins.addFolder']({ path: pkg })).toMatchObject({ ok: true, updated: false, plugin: { name: 'constructor' } });
  });

  it('keeps unchanged server keys on update, disconnects changed-URL servers, and prunes old copies', async () => {
    const KEEP = 'https://keep.example/mcp', OLD = 'https://old.example/mcp', NEW = 'https://new.example/mcp';
    const f = await setup({ [KEEP]: 'token', [OLD]: 'oauth', [NEW]: 'oauth' });
    const v1 = await writePluginFolder(f.root, 'v1', {
      name: 'acme', version: '1.0.0', skills: [{ id: 'greet', body: 'v1' }], servers: { keep: { url: KEEP }, moving: { url: OLD } },
    });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v1 });
    const firstDir = f.live.pStore.current.plugins.acme!.directory;

    const kConn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'keep' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await storeToolToken(f.secrets, kConn.revision, 'good-token');
    await f.live.toolHandlers['tools.connect']({ key: kConn.key, revision: kConn.revision });
    const mConn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'moving' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await f.live.toolHandlers['tools.connect']({ key: mConn.key, revision: mConn.revision });

    const v2 = await writePluginFolder(f.root, 'v2', {
      name: 'acme', version: '2.0.0', skills: [{ id: 'greet', body: 'v2' }], servers: { keep: { url: KEEP }, moving: { url: NEW } },
    });
    expect(await f.live.pluginHandlers['plugins.addFolder']({ path: v2 })).toMatchObject({
      ok: true, updated: true,
      plugin: { version: '2.0.0', state: 'needs_sign_in', servers: [{ name: 'keep', toolsetId: 'keep', state: 'usable' }, { name: 'moving', toolsetId: null, state: 'needs_sign_in' }] },
    });
    await expect(access(firstDir)).rejects.toThrow();
    expect(await remoteSecrets(f.secrets).token(kConn.revision)).toBe('good-token');
    expect(f.grants.has(OLD)).toBe(false);
    expect(Object.keys((await f.live.tStore.read()).toolsets)).toEqual(['keep']);
  });

  it('aborts live connections on off while keeping keys and Bot lists, allows Bot edits while off, and resumes on on', async () => {
    const URL = 'https://keyed.example/mcp';
    const f = await setup({ [URL]: 'token' });
    f.store.saveBot({ id: 'bot-1', name: 'Helper', role: 'H', persona: 'Hi', model: 'full' });
    const pkg = await writePluginFolder(f.root, 'pkg', { name: 'acme', skills: [{ id: 'greet' }], servers: { keyed: { url: URL } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    const conn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'keyed' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await storeToolToken(f.secrets, conn.revision, 'good-token');
    await f.live.toolHandlers['tools.connect']({ key: conn.key, revision: conn.revision });

    const ref = { toolsetId: 'keyed', serverName: 'keyed', connectionId: conn.revision };
    const liveConn = f.live.connections.resolve(ref)!;
    expect(await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: false })).toMatchObject({ ok: true, plugin: { enabled: false } });
    expect(liveConn.signal.aborted).toBe(true);
    expect(f.live.connections.resolve(ref)).toBeUndefined();
    expect(f.live.daemonToolsets()).toEqual([]);
    expect(f.live.daemonSkills()).toEqual([]);
    expect(await remoteSecrets(f.secrets).token(conn.revision)).toBe('good-token');
    // Bot's stored selections remain untouched and the Bot can still be edited while the plugin is off.
    expect(await f.live.saveBot({ profile: { id: 'bot-1', name: 'Renamed', role: 'H', persona: 'Hi', model: 'full' } })).toBeNull();
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ name: 'Renamed', skills: ['greet'], toolsets: ['keyed'] });

    expect(await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true })).toMatchObject({ ok: true, plugin: { enabled: true, state: 'usable' } });
    expect(f.live.connections.resolve(ref)?.signal.aborted).toBe(false);
    expect(f.live.daemonToolsets()).toEqual(['keyed']);
    expect(f.live.daemonSkills()).toEqual(['greet']);
  });

  it('turning on a plugin that is already on tries again the server that could not be reached', async () => {
    const URL = 'https://open.example/mcp';
    const auth: Parameters<typeof setup>[0] = { [URL]: 'down' };
    const f = await setup(auth);
    f.store.saveBot({ id: 'bot-1', name: 'Helper', role: 'H', persona: 'Hi', model: 'full' });
    const pkg = await writePluginFolder(f.root, 'pkg', { name: 'acme', servers: { open: { url: URL } } });
    expect(await f.live.pluginHandlers['plugins.addFolder']({ path: pkg })).toMatchObject({ ok: true, plugin: { state: 'error' } });

    auth[URL] = 'none';
    expect(await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true })).toMatchObject({
      ok: true, plugin: { enabled: true, state: 'usable', problems: [] },
    });
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ toolsets: ['open'] });
  });

  it('refuses remove when an open Turn holds an entry without detaching Bots or clearing markers, then cleans up after the Turn', async () => {
    const URL = 'https://docs.example/mcp';
    const f = await setup({ [URL]: 'oauth' });
    f.store.saveBot({ id: 'bot-1', name: 'Helper', role: 'H', persona: 'Hi', model: 'full' });
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full' });
    const pkg = await writePluginFolder(f.root, 'pkg', { name: 'acme', skills: [{ id: 'greet' }], servers: { docs: { url: URL } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    const conn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'docs' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await f.live.toolHandlers['tools.connect']({ key: conn.key, revision: conn.revision });
    const copyDir = f.live.pStore.current.plugins.acme!.directory;

    await f.live.allow('docs');

    // Owner takes entries off bot-drop; open Turn on bot-1 blocks removal.
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full', skills: [], toolsets: [] });
    f.openToolsets.push({ botId: 'bot-1', toolsets: ['docs'] });

    expect(await f.live.pluginHandlers['plugins.remove']({ name: 'acme' }))
      .toMatchObject({ ok: false, code: 'mcp_toolset_in_use', bots: [{ id: 'bot-1', name: 'Helper' }] });
    // Plugin stayed off, AND bot-1's selections + bot-drop's once-only markers were NOT touched yet!
    expect(f.live.pStore.current.plugins.acme?.enabled).toBe(false);
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ skills: ['greet'], toolsets: ['docs'] });
    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true });
    expect(f.store.bots().find(b => b.id === 'bot-drop')?.skills).toBeUndefined();
    expect(f.live.decisions()).toEqual({ docs: 'allow' });

    // Once the Turn finishes, remove deletes everything and re-installing starts fresh.
    f.openToolsets.length = 0;
    expect(await f.live.pluginHandlers['plugins.remove']({ name: 'acme' })).toEqual({ ok: true });
    expect(f.live.pStore.current.plugins).toEqual({});
    expect((await f.live.tStore.read()).toolsets).toEqual({});
    expect((await f.live.sStore.read()).skills).toEqual({});
    expect(f.grants.has(URL)).toBe(false);
    await expect(access(copyDir)).rejects.toThrow();

    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    expect(f.store.bots().find(b => b.id === 'bot-drop')).toMatchObject({ skills: ['greet'] });
  });

  it('isolates bad items (static headers, colliding Skill, outside-root symlink) while installing valid items', async () => {
    const GOOD = 'https://good.example/mcp', HDR = 'https://hdr.example/mcp';
    const f = await setup({ [GOOD]: 'none', [HDR]: 'none' });
    const manualDir = path.join(f.root, 'manual-taken');
    await mkdir(manualDir, { recursive: true });
    await writeFile(path.join(manualDir, 'SKILL.md'), '---\nname: taken\ndescription: Manual\n---\nMine.\n');
    const lib = await f.live.skills.list();
    await f.live.skills.add({ id: 'taken', path: manualDir, expectedRevision: lib.revision });

    const outside = path.join(f.root, 'secret.txt');
    await writeFile(outside, 'secret');
    const pkg = await writePluginFolder(f.root, 'mixed', {
      name: 'mixed',
      skills: [{ id: 'good-skill' }, { id: 'taken' }, { id: 'escape-skill' }],
      servers: { good: { url: GOOD }, withheaders: { url: HDR, headers: { 'X-Key': 'v' } } },
    });
    await symlink(outside, path.join(pkg, 'skills', 'escape-skill', 'leak.txt'));

    const res = await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    expect(res).toMatchObject({
      ok: true,
      plugin: { skills: [{ id: 'good-skill', status: 'verified' }], servers: [{ name: 'good', toolsetId: 'good', state: 'usable' }] },
    });
    const { problems } = (res as Extract<typeof res, { ok: true }>).plugin;
    expect(problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'skills', id: 'taken', code: 'skill_id_taken' }),
      expect.objectContaining({ component: 'skills', id: 'escape-skill', code: 'path_escape' }),
      expect.objectContaining({ component: 'mcp', id: 'withheaders', code: 'mcp_unsupported_headers' }),
    ]));
    expect((await f.live.sStore.read()).skills.taken).toEqual({ path: manualDir });
    expect((await f.live.sStore.read()).skills['escape-skill']).toBeUndefined();
  });

  it('refuses standalone removal or relocation of plugin-owned Skills and MCP toolsets', async () => {
    const URL = 'https://owned.example/mcp';
    const f = await setup({ [URL]: 'none' });
    const pkg = await writePluginFolder(f.root, 'owned', { name: 'acme', skills: [{ id: 'greet' }], servers: { owned: { url: URL } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });

    const lib = await f.live.skills.list();
    expect(await f.live.skills.remove({ id: 'greet', expectedRevision: lib.revision })).toMatchObject({ ok: false, code: 'skill_owned_by_plugin' });
    expect(await f.live.skills.locate({ id: 'greet', path: path.join(f.root, 'x'), expectedRevision: lib.revision })).toMatchObject({ ok: false, code: 'skill_owned_by_plugin' });
    const reg = await f.live.mcpToolsets.toolsets();
    expect(await f.live.mcpToolsets.removeToolset({ id: 'owned', expectedRevision: reg.revision })).toMatchObject({ ok: false, code: 'mcp_toolset_owned_by_plugin' });
    // A sign-in that finishes after its plugin was removed leaves no entry behind.
    expect(await f.live.mcpToolsets.saveToolset({
      id: 'late', source: { plugin: 'gone' }, config: { mcpServers: { late: { connectionId: 'c' } } }, expectedRevision: reg.revision,
    })).toMatchObject({ ok: false, code: 'mcp_toolset_owned_by_plugin' });
  });

  it('installs a plugin folder containing a large .git directory without copying .git', async () => {
    const f = await setup();
    const pkg = await writePluginFolder(f.root, 'git-pkg', { name: 'repo-plugin', skills: [{ id: 'greet' }] });
    await mkdir(path.join(pkg, '.git', 'objects'), { recursive: true });
    // Exceeds both the 128-file and 4 MiB single-Skill limits inside .git/.
    await writeFile(path.join(pkg, '.git', 'pack.bin'), Buffer.alloc(5 * 1024 * 1024));
    for (let i = 0; i < 140; i += 1) await writeFile(path.join(pkg, '.git', 'objects', `o${i}`), 'x');

    const res = await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    expect(res).toMatchObject({ ok: true, plugin: { name: 'repo-plugin', state: 'usable', skills: [{ id: 'greet', status: 'verified' }], problems: [] } });
    const copyDir = f.live.pStore.current.plugins['repo-plugin']!.directory;
    await expect(access(path.join(copyDir, '.git'))).rejects.toThrow();
    await expect(access(path.join(copyDir, 'plugin.json'))).rejects.toThrow();
  });

  it('persists the plugin record before library writes so a failed write is repaired by a second install', async () => {
    const failNextSkillsWrite = { fail: true };
    const f = await setup({}, { failNextSkillsWrite });
    const pkg = await writePluginFolder(f.root, 'crash-pkg', { name: 'acme', skills: [{ id: 'greet' }] });

    await expect(f.live.pluginHandlers['plugins.addFolder']({ path: pkg })).rejects.toThrow('simulated skills.json write failure');
    // Record was already written before library mutation, so the plugin is tracked (not stranded).
    const persisted = JSON.parse(await readFile(pluginsFile(f.root), 'utf8')) as { plugins: Record<string, { directory: string }> };
    expect(persisted.plugins.acme).toBeDefined();
    const firstCopy = persisted.plugins.acme!.directory;
    // Half of an install is no install, and it is not nothing either: also after the app starts again.
    const tmpStage = path.join(f.root, 'stage-crash');
    const staged = await stagePluginPackage(pkg, () => tmpStage, { reservedServerNames: new Set([BRAVE]) });
    if (!staged.ok) throw new Error('expected staged');
    const look = (service: PluginsService) => {
      const [action] = installPluginActions({ plugins: service, store: f.store, agentHomes: f.root, changed: vi.fn(), askedBy: async () => null }).actions;
      return action!.find({
        tenant: tenantId('desktop'), id: 'call', key: 'card', input: JSON.stringify({ folder: pkg, digest: staged.digest }), credential: null, signal: new AbortController().signal,
      });
    };
    expect(await look(f.live.service)).toMatchObject({ kind: 'unknown' });
    expect(await look((await f.restart()).service)).toMatchObject({ kind: 'unknown' });

    // Second install repairs the Skill library and prunes the leftover first copy dir.
    expect(await f.live.pluginHandlers['plugins.addFolder']({ path: pkg })).toMatchObject({
      ok: true, updated: true, plugin: { name: 'acme', state: 'usable', skills: [{ id: 'greet', status: 'verified' }] },
    });
    await expect(access(firstCopy)).rejects.toThrow();
    expect(f.live.daemonSkills()).toEqual(['greet']);
    expect(await look(f.live.service)).toMatchObject({ kind: 'done' });
  });

  it('does not re-add an entry removed by a person after a restart', async () => {
    const URL = 'https://open.example/mcp';
    const f = await setup({ [URL]: 'none' });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full' });
    const pkg = await writePluginFolder(f.root, 'pkg', { name: 'acme', skills: [{ id: 'greet' }], servers: { open: { url: URL } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full', skills: [], toolsets: [] });

    await f.restart();
    expect(f.store.bots().find(b => b.id === 'bot-1')?.skills).toBeUndefined();
    expect(f.store.bots().find(b => b.id === 'bot-1')?.toolsets).toBeUndefined();
  });

  it('does not re-add a removed entry on plugin update, while adding NEW entries once', async () => {
    const U1 = 'https://s1.example/mcp', U2 = 'https://s2.example/mcp';
    const f = await setup({ [U1]: 'none', [U2]: 'none' });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full' });
    const v1 = await writePluginFolder(f.root, 'v1', { name: 'acme', skills: [{ id: 's1' }], servers: { srv1: { url: U1 } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v1 });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full', skills: [], toolsets: [] });

    const v2 = await writePluginFolder(f.root, 'v2', {
      name: 'acme', version: '2.0.0', skills: [{ id: 's1' }, { id: 's2' }], servers: { srv1: { url: U1 }, srv2: { url: U2 } },
    });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v2 });
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ skills: ['s2'], toolsets: ['srv2'] });
  });

  it('does not re-add a removed entry after off/on while preserving another Bot choice', async () => {
    const URL = 'https://open.example/mcp';
    const f = await setup({ [URL]: 'none' });
    f.store.saveBot({ id: 'bot-keep', name: 'Keep', role: 'H', persona: 'Hi', model: 'full' });
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full' });
    const pkg = await writePluginFolder(f.root, 'pkg', { name: 'acme', skills: [{ id: 'greet' }], servers: { open: { url: URL } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full', skills: [], toolsets: [] });

    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: false });
    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true });
    expect(f.store.bots().find(b => b.id === 'bot-keep')).toMatchObject({ skills: ['greet'], toolsets: ['open'] });
    expect(f.store.bots().find(b => b.id === 'bot-drop')?.skills).toBeUndefined();
    expect(f.store.bots().find(b => b.id === 'bot-drop')?.toolsets).toBeUndefined();
  });

  it('applies defaults only when omitted on Bot creation and computes notAddedTo for full/unsupported Bots only', async () => {
    const URL = 'https://open.example/mcp';
    const f = await setup({ [URL]: 'none' });
    const fullSkills = Array.from({ length: USER_BOT_SKILLS_MAX }, (_, i) => `u-s-${i}`);
    const fullToolsets = Array.from({ length: USER_BOT_TOOLSETS_MAX }, (_, i) => `u-t-${i}`);
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full' });
    f.store.saveBot({ id: 'bot-full', name: 'Full', role: 'H', persona: 'Hi', model: 'full', skills: fullSkills, toolsets: fullToolsets });
    f.store.saveBot({ id: 'bot-basic', name: 'Basic', role: 'H', persona: 'Hi', model: 'basic' });

    const pkg = await writePluginFolder(f.root, 'pkg', { name: 'acme', skills: [{ id: 'greet' }], servers: { open: { url: URL } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full', skills: [], toolsets: [] });

    // New Bot omitting toolsets/skills gets enabled plugin entries.
    expect(await f.live.saveBot({ profile: { id: 'bot-default', name: 'Def', role: 'H', persona: 'Hi', model: 'full' }, autonomy: 'auto' })).toBeNull();
    expect(f.store.bots().find(b => b.id === 'bot-default')).toMatchObject({ skills: ['greet'], toolsets: ['open'] });

    // A new Bot with explicit empty toolsets/skills keeps its explicit choice.
    expect(await f.live.saveBot({
      profile: { id: 'bot-explicit', name: 'Exp', role: 'H', persona: 'Hi', model: 'full' },
      toolsets: [], skills: [], autonomy: 'auto',
    })).toBeNull();
    expect(f.store.bots().find(b => b.id === 'bot-explicit')?.skills).toBeUndefined();
    expect(f.store.bots().find(b => b.id === 'bot-explicit')?.toolsets).toBeUndefined();

    // New Bot on unsupported model succeeds without failing creation and appears in notAddedTo.
    expect(await f.live.saveBot({ profile: { id: 'bot-new-basic', name: 'NB', role: 'H', persona: 'Hi', model: 'basic' }, autonomy: 'auto' })).toBeNull();
    expect((await f.live.pluginHandlers['plugins.list'](undefined)).plugins[0]).toMatchObject({
      skills: [{ id: 'greet', status: 'verified', notAddedTo: ['bot-basic', 'bot-full', 'bot-new-basic'] }],
      servers: [{ name: 'open', toolsetId: 'open', state: 'usable', notAddedTo: ['bot-basic', 'bot-full', 'bot-new-basic'] }],
    });
  });

  it('filters a moved-URL server out instead of removing it from Bots, blocks id reuse, and restores only the ticked Bot on reconnect', async () => {
    const OLD_OAUTH = 'https://old-oauth.example/mcp', NEW_OAUTH = 'https://new-oauth.example/mcp';
    const OLD_TOKEN = 'https://old-token.example/mcp', NEW_TOKEN = 'https://new-token.example/mcp';
    const f = await setup({ [OLD_OAUTH]: 'oauth', [NEW_OAUTH]: 'oauth', [OLD_TOKEN]: 'token', [NEW_TOKEN]: 'token' });
    f.store.saveBot({ id: 'bot-keep', name: 'Keep', role: 'H', persona: 'Hi', model: 'full' });
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full' });

    const v1 = await writePluginFolder(f.root, 'v1', {
      name: 'acme', version: '1.0.0', servers: { docs: { url: OLD_OAUTH }, api: { url: OLD_TOKEN } },
    });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v1 });
    const d1 = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'docs' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await f.live.toolHandlers['tools.connect']({ key: d1.key, revision: d1.revision });
    const a1 = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'api' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await storeToolToken(f.secrets, a1.revision, 'good-token');
    await f.live.toolHandlers['tools.connect']({ key: a1.key, revision: a1.revision });
    // Person unticks `docs` on bot-drop.
    await f.live.saveBot({ profile: { id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full' }, toolsets: ['api'] });

    // Update with new URLs: old grant and key are gone, both stored Bot lists stay unchanged, and a turn does not get the moved servers.
    const v2 = await writePluginFolder(f.root, 'v2', {
      name: 'acme', version: '2.0.0', servers: { docs: { url: NEW_OAUTH }, api: { url: NEW_TOKEN } },
    });
    expect(await f.live.pluginHandlers['plugins.addFolder']({ path: v2 })).toMatchObject({ ok: true, updated: true });
    expect(f.grants.has(OLD_OAUTH)).toBe(false);
    expect(await remoteSecrets(f.secrets).token(a1.revision)).toBeUndefined();
    expect(f.store.bots().find(b => b.id === 'bot-keep')?.toolsets).toEqual(['api', 'docs']);
    expect(f.store.bots().find(b => b.id === 'bot-drop')?.toolsets).toEqual(['api']);
    expect(f.live.given()['bot-keep']?.toolsets).toEqual([]);
    expect(f.live.given()['bot-drop']?.toolsets).toEqual([]);
    // Editing bot-keep while its moved servers are absent from the library still works.
    expect(await f.live.saveBot({ profile: { id: 'bot-keep', name: 'Keep Renamed', role: 'H', persona: 'Hi', model: 'full' } })).toBeNull();

    // Id reuse: a new non-plugin toolset taking a plugin server name is refused with existing UI-backed codes.
    expect(await f.live.toolHandlers['tools.prepareAddress']({ name: 'docs', address: 'https://other.example/mcp' }))
      .toEqual({ ok: false, code: 'tool_id_taken' });
    const reg = await f.live.mcpToolsets.toolsets();
    expect(await f.live.mcpToolsets.saveToolset({
      id: 'docs', config: { mcpServers: { docs: { command: path.join(f.root, 'other-tool') } } }, expectedRevision: reg.revision,
    })).toMatchObject({ ok: false, code: 'mcp_toolset_reserved_server' });
    // Editing the person's own existing manual toolset is unaffected.
    const own = await f.live.mcpToolsets.saveToolset({
      id: 'mine', config: { mcpServers: { mine: { command: path.join(f.root, 'my-tool') } } }, expectedRevision: reg.revision,
    });
    expect(own.ok).toBe(true);
    if (!own.ok) throw new Error('expected own save');
    expect((await f.live.mcpToolsets.saveToolset({
      id: 'mine', config: { mcpServers: { mine: { command: path.join(f.root, 'my-tool-2') } } }, expectedRevision: own.registry.revision,
    })).ok).toBe(true);

    // Reconnect `docs`: syncBots tells the Bots; only bot-keep gets `docs`, in the store and in its turns.
    const d2 = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'docs' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    expect(await f.live.toolHandlers['tools.connect']({ key: d2.key, revision: d2.revision })).toEqual({ ok: true, id: 'docs' });
    expect(f.store.bots().find(b => b.id === 'bot-keep')?.toolsets).toEqual(['api', 'docs']);
    expect(f.store.bots().find(b => b.id === 'bot-drop')?.toolsets).toEqual(['api']);
    expect(f.live.given()['bot-keep']?.toolsets).toEqual(['docs']);
    expect(f.live.given()['bot-drop']?.toolsets).toEqual([]);
  });

  it('re-adds an entry that left in v2 and returned in v3 because detaching clears its marker', async () => {
    const U1 = 'https://s1.example/mcp', U2 = 'https://s2.example/mcp';
    const f = await setup({ [U1]: 'none', [U2]: 'none' });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full' });

    const v1 = await writePluginFolder(f.root, 'v1', { name: 'acme', version: '1.0.0', skills: [{ id: 's1' }], servers: { srv1: { url: U1 } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v1 });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full', skills: [], toolsets: [] });

    // v2 drops s1 and srv1 -> detached and markers cleared.
    const v2 = await writePluginFolder(f.root, 'v2', { name: 'acme', version: '2.0.0', skills: [{ id: 's2' }], servers: { srv2: { url: U2 } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v2 });
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ skills: ['s2'], toolsets: ['srv2'] });

    // v3 brings s1 and srv1 back -> added to bot-1 again.
    const v3 = await writePluginFolder(f.root, 'v3', {
      name: 'acme', version: '3.0.0', skills: [{ id: 's1' }, { id: 's2' }], servers: { srv1: { url: U1 }, srv2: { url: U2 } },
    });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v3 });
    expect(f.store.bots().find(b => b.id === 'bot-1')).toMatchObject({ skills: ['s1', 's2'], toolsets: ['srv1', 'srv2'] });
  });

  it('matches digest across check staging and install, and refuses changed Skill files or server URLs without leaving copies', async () => {
    const URL1 = 'https://mcp1.example/v1', URL2 = 'https://mcp2.example/v1';
    const f = await setup({ [URL1]: 'none', [URL2]: 'none' });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full' });

    const pkg = await writePluginFolder(f.root, 'checked-ok', {
      name: 'alpha', version: '1.0.0', skills: [{ id: 'greet', body: 'Hello v1.' }], servers: { srv: { url: URL1 } },
    });
    const checkCopy = path.join(f.root, 'tmp-check-1');
    const reserved = { reservedServerNames: new Set([BRAVE]) };
    const staged = await stagePluginPackage(pkg, () => checkCopy, reserved);
    await rm(checkCopy, { recursive: true, force: true });
    expect(staged.ok).toBe(true);
    if (!staged.ok) throw new Error('expected staged');
    expect(await f.live.service.install(pkg, staged.digest)).toMatchObject({ ok: true, updated: false, plugin: { name: 'alpha' } });

    const pkgChanged = await writePluginFolder(f.root, 'checked-mut', {
      name: 'beta', version: '1.0.0', skills: [{ id: 'greet', body: 'Original.' }], servers: { srv: { url: URL1 } },
    });
    const check2 = path.join(f.root, 'tmp-check-2');
    const staged2 = await stagePluginPackage(pkgChanged, () => check2, reserved);
    await rm(check2, { recursive: true, force: true });
    if (!staged2.ok) throw new Error('expected staged2');

    await writeFile(path.join(pkgChanged, 'skills', 'greet', 'SKILL.md'), '---\nname: greet\ndescription: Skill greet\n---\n\nTampered.\n');
    expect(await f.live.service.install(pkgChanged, staged2.digest)).toMatchObject({ ok: false, code: 'plugin_changed' });
    expect((await f.live.pluginHandlers['plugins.list'](undefined)).plugins.map(p => p.name)).toEqual(['alpha']);
    expect(await access(path.join(pluginsCopyRoot(f.root), 'beta')).then(() => true, () => false)).toBe(false);

    const check3 = path.join(f.root, 'tmp-check-3');
    const staged3 = await stagePluginPackage(pkgChanged, () => check3, reserved);
    await rm(check3, { recursive: true, force: true });
    if (!staged3.ok) throw new Error('expected staged3');
    await writeFile(path.join(pkgChanged, 'mcp.json'), JSON.stringify({
      $schema: MCP_SCHEMA_1_1_0, mcpServers: { srv: { type: 'streamable-http', url: URL2 } },
    }));
    expect(await f.live.service.install(pkgChanged, staged3.digest)).toMatchObject({ ok: false, code: 'plugin_changed' });
    expect((await f.live.pluginHandlers['plugins.list'](undefined)).plugins.map(p => p.name)).toEqual(['alpha']);
    expect(await access(path.join(pluginsCopyRoot(f.root), 'beta')).then(() => true, () => false)).toBe(false);
  });

  it('enforces Bot folder scope after realpath and refuses worktrees, other Bots, host dirs, and escaping symlinks', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'plugin-scope-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentHomes = path.join(root, 'agents');
    const botAHome = path.join(agentHomes, 'bot-a');
    const runDir = path.join(botAHome, '.byok', 'runs', 'run-1');
    const inRun = path.join(runDir, 'my-plugin');
    const inWorktree = path.join(runDir, '.byok-resource-worktrees', 'repo', 'my-plugin');
    const otherBot = path.join(agentHomes, 'bot-b', '.byok', 'runs', 'run-2', 'other-plugin');
    const hostDir = path.join(root, 'host', 'plugins');
    const linkedRo = path.join(root, 'linked-ro');
    const linkedSub = path.join(linkedRo, 'sub');
    const outside = path.join(root, 'outside');
    for (const dir of [inRun, inWorktree, otherBot, hostDir, linkedSub, outside]) await mkdir(dir, { recursive: true });
    const escapeLink = path.join(runDir, 'escape-link');
    await symlink(outside, escapeLink);

    const scope = {
      botId: 'bot-a',
      agentHomes,
      resources: [{ id: 'r1', kind: 'folder' as const, name: 'linked-ro', path: linkedRo, access: 'read' as const, added: 1 }],
    };
    expect((await resolveBotPluginFolder(inRun, scope)).ok).toBe(true);
    expect((await resolveBotPluginFolder(linkedRo, scope)).ok).toBe(true);
    expect((await resolveBotPluginFolder(linkedSub, scope)).ok).toBe(true);
    expect(await resolveBotPluginFolder(path.join(botAHome, '.byok', 'runs'), scope)).toMatchObject({ ok: false, code: 'folder_out_of_scope' });
    expect(await resolveBotPluginFolder(botAHome, scope)).toMatchObject({ ok: false, code: 'folder_out_of_scope' });
    expect(await resolveBotPluginFolder(otherBot, scope)).toMatchObject({ ok: false, code: 'folder_out_of_scope' });
    expect(await resolveBotPluginFolder(hostDir, scope)).toMatchObject({ ok: false, code: 'folder_out_of_scope' });
    expect(await resolveBotPluginFolder(escapeLink, scope)).toMatchObject({ ok: false, code: 'folder_out_of_scope' });
    expect(await resolveBotPluginFolder(inWorktree, scope)).toMatchObject({
      ok: false, code: 'resource_worktree_refused', message: expect.stringContaining('run directory'),
    });
  });

  it('checks a folder only for a turn that runs now and that somebody waits for', async () => {
    const f = await setup();
    for (const id of ['bot-1', 'bot-2']) f.store.saveBot({ id, name: id, role: 'H', persona: 'Hi', model: 'full' });
    const agentHomes = path.join(f.root, 'agents');
    const folder = await writePluginFolder(path.join(agentHomes, 'bot-1', '.byok', 'runs', 'run-1'), 'delta', { name: 'delta', skills: [{ id: 'helper' }] });
    const callers = {
      ended: null,
      planned: testCaller('bot-1', 'turn', { source: 'event' }),
      other: testCaller('bot-2', 'turn'),
      owner: testCaller('bot-1', 'turn'),
    };
    const { check } = createPluginCheckService({
      agentHomes, store: f.store,
      callers: {
        verify: async ({ assertion }) => ({ taskId: 'task', agent: { agentId: 'bot-1', profileRevision: 'r' }, caller: callers[assertion as keyof typeof callers] }),
      },
    });
    const ask = async (assertion: keyof typeof callers) => {
      const response = await check(new Request('http://127.0.0.1/', { method: 'POST', body: JSON.stringify({ assertion, arguments: { folder } }) }));
      return response.json();
    };
    expect(await ask('ended')).toMatchObject({ ok: false, failure: { error: 'task_inactive' } });
    expect(await ask('planned')).toMatchObject({ ok: false, failure: { error: 'task_inactive' } });
    expect(await ask('other')).toMatchObject({ ok: false, failure: { error: 'folder_out_of_scope' } });
    expect(await ask('owner')).toMatchObject({ ok: true, value: { ok: true, name: 'delta', skills: ['helper'], digest: expect.any(String) } });
  });

  it('installs the checked folder of a confirmed card once, and finds after a crash whether it was installed', async () => {
    const f = await setup();
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full' });
    const agentHomes = path.join(f.root, 'agents');
    const runDir = path.join(agentHomes, 'bot-1', '.byok', 'runs', 'run-1');
    const pkg = await writePluginFolder(runDir, 'gamma', { name: 'gamma', version: '1.2.0', skills: [{ id: 'helper' }], servers: { keyed: { url: 'https://keyed.example/v1', headers: { 'X-Key': 'v' } }, open: { url: 'https://open.example/v1' } } });
    const tmpStage = path.join(f.root, 'stage-gamma');
    const staged = await stagePluginPackage(pkg, () => tmpStage, { reservedServerNames: new Set([BRAVE]) });
    await rm(tmpStage, { recursive: true, force: true });
    if (!staged.ok) throw new Error('expected staged');
    // The check already names what the install will leave out.
    const leftOut = { component: 'mcp', id: 'keyed', code: 'mcp_unsupported_headers' };
    expect(staged.servers.map(s => s.name)).toEqual(['open']);
    expect(staged.problems).toEqual([expect.objectContaining(leftOut)]);

    const cards = (service: PluginsService) => {
      const bot = botId('bot-1');
      const [action] = installPluginActions({
        plugins: service, store: f.store, agentHomes, changed: vi.fn(),
        askedBy: async ({ key }) => key === 'gone' ? null : { bot, thread: mainThread(bot), turn: turnId('t1') },
      }).actions;
      const call = (key: string, draft: object, signal = new AbortController().signal) =>
        ({ tenant: tenantId('desktop'), id: `call-${key}`, key, input: JSON.stringify(draft), credential: null, signal });
      return {
        run: (key: string, draft: object, signal?: AbortSignal) => action!.run(call(key, draft, signal)),
        find: (key: string, draft: object) => action!.find(call(key, draft)),
      };
    };
    const { run, find } = cards(f.live.service);
    const draft = { folder: pkg, digest: staged.digest };
    const notInstalled = { kind: 'not_done', why: expect.stringMatching(/^install_plugin_failed:/) };
    expect(await run('gone', draft)).toMatchObject({ kind: 'not_done' });
    expect(await run('c-stopped', draft, AbortSignal.abort())).toMatchObject({ kind: 'not_done' });
    expect(await run('c-changed', { ...draft, digest: 'sha256:other' })).toEqual({ kind: 'not_done', why: expect.stringMatching(/^plugin_changed:/) });
    expect(await run('c-folder', { ...draft, folder: path.join(runDir, 'nothing') })).toEqual({ kind: 'not_done', why: expect.stringMatching(/^plugin_gone:/) });
    expect(await find('c-install', draft)).toEqual(notInstalled);

    const outcome = await run('c-install', draft);
    if (outcome.kind !== 'done') throw new Error('expected an install');
    expect(JSON.parse(outcome.receipt)).toEqual({
      name: 'gamma', version: '1.2.0', skills: ['helper'], servers: [{ name: 'open', host: 'open.example' }], problems: [leftOut],
    });
    // The answer got lost, and the app starts again.
    expect(await cards((await f.restart()).service).find('c-install', draft)).toEqual(outcome);
    expect((await f.live.pluginHandlers['plugins.list'](undefined)).plugins.map(p => p.name)).toEqual(['gamma']);
  });

  it('hides a moved server after an interrupted toolset write and removes the old connection on the next update', async () => {
    const OLD = 'https://old-move.example/mcp', NEW = 'https://new-move.example/mcp';
    const failNextToolsetsWrite = { fail: false };
    const f = await setup({ [OLD]: 'token', [NEW]: 'none' }, { failNextToolsetsWrite });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full' });

    const v1 = await writePluginFolder(f.root, 'move-v1', { name: 'acme', version: '1.0.0', servers: { docs: { url: OLD } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v1 });
    const oldConn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'docs' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await storeToolToken(f.secrets, oldConn.revision, 'good-token');
    expect(await f.live.toolHandlers['tools.connect']({ key: oldConn.key, revision: oldConn.revision })).toEqual({ ok: true, id: 'docs' });
    expect(f.live.given()['bot-1']?.toolsets).toEqual(['docs']);

    const v2 = await writePluginFolder(f.root, 'move-v2', { name: 'acme', version: '2.0.0', servers: { docs: { url: NEW } } });
    failNextToolsetsWrite.fail = true;
    await expect(f.live.pluginHandlers['plugins.addFolder']({ path: v2 })).rejects.toThrow('simulated mcp-toolsets.json write failure');
    expect(f.live.given()['bot-1']?.toolsets).toEqual([]);

    // After restart, the stale library entry (pointing to OLD) is hidden from Bots and shown as unconnected.
    await f.restart();
    expect(f.live.mcpToolsets.isPluginToolsetUnavailable('docs')).toBe(true);
    expect(f.live.given()['bot-1']?.toolsets).toEqual([]);
    expect((await f.live.pluginHandlers['plugins.list'](undefined)).plugins[0]?.servers)
      .toEqual([{ name: 'docs', toolsetId: null, state: 'error' }]);

    // Next update removes the stale OLD connection (token/definition/binding) and connects NEW.
    expect(await f.live.pluginHandlers['plugins.addFolder']({ path: v2 })).toMatchObject({
      ok: true, updated: true,
      plugin: { servers: [{ name: 'docs', toolsetId: 'docs', state: 'usable' }] },
    });
    expect(await remoteSecrets(f.secrets).token(oldConn.revision)).toBeUndefined();
    expect(await remoteSecrets(f.secrets).definition(oldConn.revision)).toBeUndefined();
    expect(f.live.connections.resolve({ toolsetId: 'docs', serverName: 'docs', connectionId: oldConn.revision })).toBeUndefined();
    const savedServer = (await f.live.tStore.read()).toolsets.docs?.config.mcpServers.docs;
    expect(savedServer && 'connectionId' in savedServer ? savedServer.connectionId : undefined).not.toBe(oldConn.revision);
    expect(f.live.given()['bot-1']?.toolsets).toEqual(['docs']);
  });

  it('finishes every disconnect, Skills, syncBots, record and copy cleanup when one server sign-out fails', async () => {
    const A1 = 'https://a1.example/mcp', A2 = 'https://a2.example/mcp', B = 'https://b.example/mcp';
    const f = await setup({ [A1]: 'oauth', [A2]: 'none', [B]: 'token' });
    f.store.saveBot({ id: 'bot-1', name: 'B1', role: 'H', persona: 'Hi', model: 'full' });

    const v1 = await writePluginFolder(f.root, 'so-v1', {
      name: 'acme', version: '1.0.0', skills: [{ id: 'greet', body: 'v1' }], servers: { a: { url: A1 }, b: { url: B } },
    });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v1 });
    const aConn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'a' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await f.live.toolHandlers['tools.connect']({ key: aConn.key, revision: aConn.revision });
    const bConn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'b' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await storeToolToken(f.secrets, bConn.revision, 'good-token');
    await f.live.toolHandlers['tools.connect']({ key: bConn.key, revision: bConn.revision });

    // Update moving `a` when `a` sign-out fails: still replaces Skills, syncs Bots, connects A2, prunes old copy, then throws.
    const v1Dir = f.live.pStore.current.plugins.acme!.directory;
    vi.mocked(f.ports.oauth.disconnect).mockRejectedValueOnce(new Error('offline'));
    const v2 = await writePluginFolder(f.root, 'so-v2', {
      name: 'acme', version: '2.0.0', skills: [{ id: 'greet2', body: 'v2' }], servers: { a: { url: A2 }, b: { url: B } },
    });
    await expect(f.live.pluginHandlers['plugins.addFolder']({ path: v2 })).rejects.toThrow('Could not confirm sign-out');
    expect(f.live.daemonSkills()).toEqual(['greet2']);
    expect(f.live.given()['bot-1']).toEqual({ skills: ['greet2'], toolsets: ['a', 'b'] });
    await expect(access(v1Dir)).rejects.toThrow();

    // Re-connect `a` on OAuth, then remove when `a` disconnect rejects: `b`'s key is deleted, record & libraries are clean, error still thrown, second remove says not installed.
    const v3 = await writePluginFolder(f.root, 'so-v3', {
      name: 'acme', version: '3.0.0', skills: [{ id: 'greet2' }], servers: { a: { url: A1 }, b: { url: B } },
    });
    await f.live.pluginHandlers['plugins.addFolder']({ path: v3 });
    const a3Conn = ((await f.live.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'a' })) as { ok: true; connection: { key: string; revision: string } }).connection;
    await f.live.toolHandlers['tools.connect']({ key: a3Conn.key, revision: a3Conn.revision });
    const copyDir = f.live.pStore.current.plugins.acme!.directory;

    vi.mocked(f.ports.oauth.disconnect).mockRejectedValueOnce(new Error('offline'));
    await expect(f.live.pluginHandlers['plugins.remove']({ name: 'acme' })).rejects.toThrow('Could not confirm sign-out');
    expect(await remoteSecrets(f.secrets).token(bConn.revision)).toBeUndefined();
    expect(await remoteSecrets(f.secrets).definition(bConn.revision)).toBeUndefined();
    expect((await f.live.tStore.read()).toolsets).toEqual({});
    expect((await f.live.sStore.read()).skills).toEqual({});
    expect(f.live.pStore.current.plugins).toEqual({});
    await expect(access(copyDir)).rejects.toThrow();
    expect(await f.live.pluginHandlers['plugins.remove']({ name: 'acme' }))
      .toMatchObject({ ok: false, code: 'plugin_not_installed' });
  });

  it('stops copying Skills at CONFIGURED_SKILLS_MAX_ITEMS and caps servers at CONFIGURED_TOOLSETS_MAX_ITEMS', async () => {
    const f = await setup();
    const outside = path.join(f.root, 'outside-secret.txt');
    await writeFile(outside, 'secret');
    const skills = Array.from({ length: CONFIGURED_SKILLS_MAX_ITEMS + 2 }, (_, i) => ({ id: `sk-${String(i).padStart(2, '0')}` }));
    const servers = Object.fromEntries(
      Array.from({ length: CONFIGURED_TOOLSETS_MAX_ITEMS + 2 }, (_, i) => [`srv-${String(i).padStart(2, '0')}`, { url: `https://s${i}.example/mcp` }]),
    );
    const pkg = await writePluginFolder(f.root, 'capped', { name: 'capped', skills, servers });
    // Skill #65 has an outside-root symlink: if copying stopped at 64, it is reported as skill_library_full (never copied).
    await symlink(outside, path.join(pkg, 'skills', `sk-${String(CONFIGURED_SKILLS_MAX_ITEMS).padStart(2, '0')}`, 'leak.txt'));

    const res = await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plugin.skills).toHaveLength(CONFIGURED_SKILLS_MAX_ITEMS);
    expect(res.plugin.servers).toHaveLength(CONFIGURED_TOOLSETS_MAX_ITEMS);
    expect(vi.mocked(f.ports.oauth.probe)).toHaveBeenCalledTimes(CONFIGURED_TOOLSETS_MAX_ITEMS);
    expect(res.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'skills', id: `sk-${String(CONFIGURED_SKILLS_MAX_ITEMS).padStart(2, '0')}`, code: 'skill_library_full' }),
      expect.objectContaining({ component: 'skills', id: `sk-${String(CONFIGURED_SKILLS_MAX_ITEMS + 1).padStart(2, '0')}`, code: 'skill_library_full' }),
      expect.objectContaining({ component: 'mcp', id: `srv-${String(CONFIGURED_TOOLSETS_MAX_ITEMS).padStart(2, '0')}`, code: 'mcp_toolset_limit_exceeded' }),
      expect.objectContaining({ component: 'mcp', id: `srv-${String(CONFIGURED_TOOLSETS_MAX_ITEMS + 1).padStart(2, '0')}`, code: 'mcp_toolset_limit_exceeded' }),
    ]));
  });

  it('gives a Bot created while a plugin is off its entries that no turn gets until the plugin is turned on', async () => {
    const URL = 'https://off-bot.example/mcp';
    const f = await setup({ [URL]: 'none' });
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full' });

    const pkg = await writePluginFolder(f.root, 'off-pkg', {
      name: 'acme', skills: [{ id: 'greet' }], servers: { open: { url: URL } },
    });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    // Existing Bot manually drops the entries; markers are already set.
    f.store.saveBot({ id: 'bot-drop', name: 'Drop', role: 'H', persona: 'Hi', model: 'full', skills: [], toolsets: [] });

    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: false });
    expect(await f.live.saveBot({ profile: { id: 'bot-new', name: 'New', role: 'H', persona: 'Hi', model: 'full' }, autonomy: 'auto' })).toBeNull();
    expect(f.store.bots().find(b => b.id === 'bot-new')).toMatchObject({ skills: ['greet'], toolsets: ['open'] });
    expect(f.live.given()['bot-new']).toEqual({ skills: [], toolsets: [] });

    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true });
    expect(f.live.given()['bot-new']).toEqual({ skills: ['greet'], toolsets: ['open'] });
    // Existing Bot seeding stayed untouched.
    expect(f.store.bots().find(b => b.id === 'bot-drop')?.skills).toBeUndefined();
    expect(f.store.bots().find(b => b.id === 'bot-drop')?.toolsets).toBeUndefined();
  });

  it('forgets the decisions on tools that leave with a plugin, an upgrade or a server added by address, and keeps every other decision', async () => {
    const [DOCS, OLD, OTHER, NOTES] = ['docs', 'old', 'other', 'notes'].map(host => `https://${host}.example/mcp`) as [string, string, string, string];
    const f = await setup();
    const both = await writePluginFolder(f.root, 'both', { name: 'acme', servers: { docs: { url: DOCS }, old: { url: OLD } } });
    const one = await writePluginFolder(f.root, 'one', { name: 'acme', servers: { docs: { url: DOCS } } });
    const second = await writePluginFolder(f.root, 'second', { name: 'beta', servers: { other: { url: OTHER } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: both });
    await f.live.pluginHandlers['plugins.addFolder']({ path: second });
    const addNotes = async () => {
      const notes = await f.live.toolHandlers['tools.prepareAddress']({ name: 'notes', address: NOTES });
      const { key, revision } = (notes as Extract<typeof notes, { ok: true }>).connection;
      expect(await f.live.toolHandlers['tools.connect']({ key, revision })).toEqual({ ok: true, id: 'notes' });
    };
    await addNotes();
    for (const server of ['docs', 'old', 'other', 'notes']) await f.live.allow(server);

    await f.live.pluginHandlers['plugins.addFolder']({ path: one });
    expect(f.live.decisions()).toEqual({ docs: 'allow', other: 'allow', notes: 'allow' });
    await f.live.pluginHandlers['plugins.addFolder']({ path: both });
    expect(f.live.decisions()).toEqual({ docs: 'allow', old: 'ask', other: 'allow', notes: 'allow' });

    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: false });
    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true });
    expect(f.live.decisions()).toMatchObject({ docs: 'allow' });

    // The daemon does not know the toolsets of a plugin that is off, so their definition revisions cannot be read then.
    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: false });
    await f.restart();
    expect(await f.live.pluginHandlers['plugins.remove']({ name: 'acme' })).toEqual({ ok: true });
    await f.live.pluginHandlers['plugins.addFolder']({ path: both });
    expect(f.live.decisions()).toEqual({ docs: 'ask', old: 'ask', other: 'allow', notes: 'allow' });

    // A refused removal keeps the decision on the server added by address.
    const removeNotes = async () => f.live.mcpToolsets.removeToolset({ id: 'notes', expectedRevision: (await f.live.mcpToolsets.toolsets()).revision });
    f.openToolsets.push({ botId: 'bot-1', toolsets: ['notes'] });
    expect(await removeNotes()).toMatchObject({ ok: false, code: 'mcp_toolset_in_use' });
    expect(f.live.decisions()).toMatchObject({ notes: 'allow' });
    f.openToolsets.length = 0;
    expect(await removeNotes()).toMatchObject({ ok: true });
    await addNotes();
    expect(f.live.decisions()).toEqual({ docs: 'ask', old: 'ask', other: 'allow', notes: 'ask' });
  });

  it('forgets decisions before the toolsets leave, and removes nothing when they cannot be forgotten', async () => {
    const failNextToolsetsWrite = { fail: false };
    const f = await setup({}, { failNextToolsetsWrite });
    const pkg = await writePluginFolder(f.root, 'pkg', { name: 'acme', servers: { docs: { url: 'https://docs.example/mcp' } } });
    await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    await f.live.allow('docs');

    // A folder in the place of the file makes its write fail.
    await rm(permissionsFile(f.root));
    await mkdir(permissionsFile(f.root));
    await expect(f.live.pluginHandlers['plugins.remove']({ name: 'acme' })).rejects.toThrow();
    expect(Object.keys((await f.live.tStore.read()).toolsets)).toEqual(['docs']);
    await rm(permissionsFile(f.root), { recursive: true });

    failNextToolsetsWrite.fail = true;
    await expect(f.live.pluginHandlers['plugins.remove']({ name: 'acme' })).rejects.toThrow('simulated mcp-toolsets.json write failure');
    await f.live.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true });
    expect(f.live.decisions()).toEqual({ docs: 'ask' });
  });

  it('rejects product-reserved server names via stagePluginPackage options and PluginsService.install', async () => {
    const f = await setup();
    const pkg = await writePluginFolder(f.root, 'reserved-srv', {
      name: 'reserved-test',
      skills: [{ id: 'greet' }],
      servers: { [BRAVE]: { url: 'https://brave.example/mcp' }, allowed: { url: 'https://allowed.example/mcp' } },
    });

    const openCopy = path.join(f.root, 'stage-open');
    const unstaged = await stagePluginPackage(pkg, () => openCopy);
    await rm(openCopy, { recursive: true, force: true });
    expect(unstaged.ok).toBe(true);
    if (!unstaged.ok) return;
    expect(unstaged.servers.map(s => s.name)).toEqual(['allowed', BRAVE]);

    const res = await f.live.pluginHandlers['plugins.addFolder']({ path: pkg });
    expect(res).toMatchObject({
      ok: true,
      plugin: {
        servers: [{ name: 'allowed', toolsetId: 'allowed', state: 'usable' }],
        problems: [expect.objectContaining({ component: 'mcp', id: BRAVE, code: 'name_invalid' })],
      },
    });
  });
});
