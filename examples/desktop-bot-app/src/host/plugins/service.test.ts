import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  SkillRegistry,
  type Daemon,
  type McpRemoteAuthRequirement,
  type McpRemoteClient,
  type McpToolsetConfig,
} from '@byok-sdk/client';
import { InMemorySecretStore } from '@byok-sdk/keys';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { storeToolToken } from '../../custody/tool.ts';
import { McpToolsetsController } from '../settings/domain.ts';
import { daemonToolsets, mcpToolsetsFile, mcpToolsetsStore } from '../settings/mcp-store.ts';
import { readSkillsLibrary, SkillsController, type SkillsDaemon } from '../settings/skills-controller.ts';
import { skillsFile, skillsStore } from '../settings/skills-store.ts';
import { remoteSecrets, ToolConnections } from '../tools/connections.ts';
import { toolsDomain } from '../tools/domain.ts';
import { pluginsDomain } from './domain.ts';
import { MCP_SCHEMA_1_1_0, PLUGIN_SCHEMA_1_1_0 } from './reader.ts';
import { PluginsService } from './service.ts';
import { pluginsCopyRoot, pluginsFile, pluginsStore } from './store.ts';

interface PkgSkill {
  readonly id: string;
  readonly body?: string;
}

interface PkgServer {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

async function writePluginFolder(
  root: string,
  dirName: string,
  spec: {
    readonly name: string;
    readonly version?: string;
    readonly skills?: readonly PkgSkill[];
    readonly servers?: Readonly<Record<string, PkgServer>>;
  },
): Promise<string> {
  const dir = path.join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'plugin.json'), JSON.stringify({
    $schema: PLUGIN_SCHEMA_1_1_0,
    name: spec.name,
    ...(spec.version === undefined ? {} : { version: spec.version }),
  }));
  if (spec.skills && spec.skills.length > 0) {
    for (const skill of spec.skills) {
      const skillDir = path.join(dir, 'skills', skill.id);
      await mkdir(skillDir, { recursive: true });
      await writeFile(path.join(skillDir, 'SKILL.md'), `---
name: ${skill.id}
description: Skill ${skill.id}
---

${skill.body ?? 'Instructions.'}
`);
    }
  }
  if (spec.servers && Object.keys(spec.servers).length > 0) {
    const mcpServers = Object.fromEntries(
      Object.entries(spec.servers).map(([name, server]) => [
        name,
        { type: 'streamable-http', url: server.url, ...(server.headers ? { headers: server.headers } : {}) },
      ]),
    );
    await writeFile(path.join(dir, 'mcp.json'), JSON.stringify({
      $schema: MCP_SCHEMA_1_1_0,
      mcpServers,
    }));
  }
  return dir;
}

async function setup(authByUrl: Record<string, McpRemoteAuthRequirement | 'down'> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-service-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'daemon');
  await mkdir(dataDir, { recursive: true });

  const grants = new Set<string>();
  const secrets = new InMemorySecretStore<string>();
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
      probe: vi.fn(async (url: string, options: { headers?: Readonly<Record<string, string>> } = {}) => {
        const mode = authByUrl[url] ?? 'none';
        if (mode === 'down') throw new Error('offline');
        if (options.headers) return options.headers.authorization === 'Bearer good-token' ? 'none' : 'token';
        return mode;
      }),
      authorize: vi.fn(async ({ serverUrl }: { serverUrl: string }) => {
        grants.add(serverUrl);
        return { state: 'succeeded' as const };
      }),
      connect: vi.fn(async () => client),
      disconnect: vi.fn(async (url: string) => {
        grants.delete(url);
      }),
    },
    connectHttp: vi.fn(async () => client),
    remote: remoteSecrets(secrets),
  };

  const pStore = pluginsStore(pluginsFile(root));
  const initialPlugins = await pStore.read();
  const disabled = new Set<string>();
  const isPluginDisabled = (plugin: string) => disabled.has(plugin);

  const tStore = mcpToolsetsStore(mcpToolsetsFile(root));
  const initialToolsets = await tStore.read();
  const connections = new ToolConnections(
    ports,
    initialToolsets,
    (_id, entry) => entry.source !== undefined && isPluginDisabled(entry.source.plugin),
  );

  let daemonToolsetConfigs: Record<string, McpToolsetConfig> = daemonToolsets(initialToolsets, isPluginDisabled);
  let toolsetRev = 0;
  const toolsetStatus = () => ({
    revision: String(toolsetRev),
    toolsets: Object.keys(daemonToolsetConfigs).sort().map(id => ({ id, definitionRevision: id })),
  });
  const mcpDaemon = {
    status: () => ({ toolsets: toolsetStatus() }),
    reloadMcpToolsets: (configs: Record<string, McpToolsetConfig>) => {
      for (const [id, config] of Object.entries(configs)) {
        const server = config.mcpServers[id];
        if (server && 'connectionId' in server) {
          const resolved = connections.resolve({ toolsetId: id, serverName: id, connectionId: server.connectionId });
          if (!resolved) throw new Error(`Connection ${id} is not available`);
        }
      }
      daemonToolsetConfigs = { ...configs };
      toolsetRev += 1;
      return { ...toolsetStatus(), changed: true };
    },
  } as unknown as Pick<Daemon, 'status' | 'reloadMcpToolsets'>;

  const sStore = skillsStore(skillsFile(root));
  const initialLibrary = await readSkillsLibrary(sStore, isPluginDisabled);
  const skillRegistry = new SkillRegistry(initialLibrary.verified, { dataDir });
  const skillsDaemon: SkillsDaemon = {
    status: () => ({ skills: skillRegistry.status() }),
    reloadSkills: (skills, revision) => skillRegistry.reload(skills, revision),
  };

  const changed = vi.fn();
  const mcpToolsets = new McpToolsetsController(
    mcpDaemon, tStore, initialToolsets, changed, [], [], [], [], connections.disconnect, isPluginDisabled,
  );
  const skills = new SkillsController(skillsDaemon, sStore, initialLibrary, changed, isPluginDisabled);

  const openToolsets: { botId: string; toolsets: readonly string[] }[] = [];
  const openSkills: { botId: string; skills: readonly string[] }[] = [];
  const bots: { id: string; name: string; archived: boolean; toolsets: string[]; skills: string[] }[] = [
    { id: 'bot-1', name: 'Helper', archived: false, toolsets: [], skills: [] },
  ];
  mcpToolsets.bindPolicy({
    bots: () => bots,
    active: () => openToolsets,
    openTurns: () => openToolsets,
  });
  skills.bindPolicy({
    bots: () => bots,
    active: () => openSkills,
    openTurns: () => openSkills,
  });

  const detached: { skillIds: readonly string[]; toolsetIds: readonly string[]; clearMarkers: boolean }[] = [];
  const synced: { skillIds: readonly string[]; toolsetIds: readonly string[] }[] = [];
  const service = new PluginsService({
    store: pStore,
    initial: initialPlugins,
    disabled,
    copyRoot: pluginsCopyRoot(root),
    mcpToolsets,
    skills,
    toolConnections: connections,
    changed,
  });
  service.bindBotHooks({
    detachEntries: async input => {
      detached.push(input);
      const droppedS = new Set(input.skillIds);
      const droppedT = new Set(input.toolsetIds);
      for (const bot of bots) {
        bot.skills = bot.skills.filter(id => !droppedS.has(id));
        bot.toolsets = bot.toolsets.filter(id => !droppedT.has(id));
      }
    },
    syncDisabledEntries: async input => {
      synced.push(input);
    },
  });

  const { handlers: pluginHandlers } = pluginsDomain(service);
  const { handlers: toolHandlers } = toolsDomain(
    { mcpToolsets, skills, toolConnections: connections, changed, daemon: { status: () => ({ activeTaskCount: 0 }) } } as unknown as Parameters<typeof toolsDomain>[0],
    {
      entries: [],
      catalogRoot: path.join(root, 'catalog'),
      places: async () => ({ home: root, env: {} }),
      needs: async () => ({ programs: new Set(), modules: new Set() }),
    },
  );

  return {
    root, secrets, grants, ports, pStore, tStore, sStore, connections,
    mcpToolsets, skills, service, pluginHandlers, toolHandlers,
    bots, openToolsets, openSkills, detached, synced,
    daemonToolsets: () => Object.keys(daemonToolsetConfigs).sort(),
    daemonSkills: () => skillRegistry.status().configuredSkills.map(s => s.id).sort(),
  };
}

describe('PluginsService', () => {
  it('installs Skills and none-auth servers at once while leaving token/oauth servers unconnected until prepared and connected', async () => {
    const OPEN_URL = 'https://open.example/mcp';
    const KEY_URL = 'https://keyed.example/mcp';
    const f = await setup({ [OPEN_URL]: 'none', [KEY_URL]: 'token' });
    const pkgDir = await writePluginFolder(f.root, 'pkg-v1', {
      name: 'acme',
      version: '1.0.0',
      skills: [{ id: 'greet' }],
      servers: {
        open: { url: OPEN_URL },
        keyed: { url: KEY_URL },
      },
    });

    const installed = await f.pluginHandlers['plugins.addFolder']({ path: pkgDir });
    expect(installed).toMatchObject({
      ok: true,
      updated: false,
      plugin: {
        name: 'acme',
        version: '1.0.0',
        enabled: true,
        state: 'needs_key',
        skills: [{ id: 'greet', status: 'verified' }],
        servers: [
          { name: 'keyed', toolsetId: null, state: 'needs_key' },
          { name: 'open', toolsetId: 'open', state: 'usable' },
        ],
        problems: [],
      },
    });

    // Unconnected server has NO entry in mcp-toolsets.json; plugins.json stores no server URLs.
    expect(Object.keys((await f.tStore.read()).toolsets)).toEqual(['open']);
    expect(f.daemonToolsets()).toEqual(['open']);
    expect(f.daemonSkills()).toEqual(['greet']);
    expect(await readFile(pluginsFile(f.root), 'utf8')).not.toContain('keyed.example');
    expect(await readFile(pluginsFile(f.root), 'utf8')).not.toContain('open.example');

    // Prepare + submit key via custody + connect through the existing tools.connect path.
    const prepared = await f.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'keyed' });
    expect(prepared).toMatchObject({
      ok: true,
      connection: { key: 'address:keyed', kind: 'token', target: 'https://keyed.example', connected: false },
    });
    const { connection } = prepared as Extract<typeof prepared, { ok: true }>;
    await storeToolToken(f.secrets, connection.revision, 'good-token');
    expect(await f.toolHandlers['tools.connect']({ key: connection.key, revision: connection.revision })).toEqual({ ok: true, id: 'keyed' });

    const listed = await f.pluginHandlers['plugins.list'](undefined);
    expect(listed.plugins[0]).toMatchObject({
      name: 'acme',
      state: 'usable',
      servers: [
        { name: 'keyed', toolsetId: 'keyed', state: 'usable' },
        { name: 'open', toolsetId: 'open', state: 'usable' },
      ],
    });
    expect((await f.tStore.read()).toolsets.keyed?.source).toEqual({ plugin: 'acme' });
    expect((await f.sStore.read()).skills.greet?.source).toEqual({ plugin: 'acme' });
  });

  it('keeps unchanged server keys on update, disconnects changed-URL servers, and switches to a new copy directory', async () => {
    const KEEP_URL = 'https://keep.example/mcp';
    const OLD_URL = 'https://old.example/mcp';
    const NEW_URL = 'https://new.example/mcp';
    const f = await setup({ [KEEP_URL]: 'token', [OLD_URL]: 'oauth', [NEW_URL]: 'oauth' });

    const v1 = await writePluginFolder(f.root, 'pkg-v1', {
      name: 'acme',
      version: '1.0.0',
      skills: [{ id: 'greet', body: 'v1' }],
      servers: { keep: { url: KEEP_URL }, moving: { url: OLD_URL } },
    });
    await f.pluginHandlers['plugins.addFolder']({ path: v1 });
    const firstCopy = (await f.pStore.read()).plugins.acme!.directory;

    // Connect both servers in v1.
    const prepKeep = await f.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'keep' });
    const keepConn = (prepKeep as Extract<typeof prepKeep, { ok: true }>).connection;
    await storeToolToken(f.secrets, keepConn.revision, 'good-token');
    expect(await f.toolHandlers['tools.connect']({ key: keepConn.key, revision: keepConn.revision })).toEqual({ ok: true, id: 'keep' });

    const prepMove = await f.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'moving' });
    const moveConn = (prepMove as Extract<typeof prepMove, { ok: true }>).connection;
    expect(await f.toolHandlers['tools.connect']({ key: moveConn.key, revision: moveConn.revision })).toEqual({ ok: true, id: 'moving' });
    expect(f.grants.has(OLD_URL)).toBe(true);

    const v2 = await writePluginFolder(f.root, 'pkg-v2', {
      name: 'acme',
      version: '2.0.0',
      skills: [{ id: 'greet', body: 'v2' }],
      servers: { keep: { url: KEEP_URL }, moving: { url: NEW_URL } },
    });
    const updated = await f.pluginHandlers['plugins.addFolder']({ path: v2 });
    expect(updated).toMatchObject({
      ok: true,
      updated: true,
      plugin: {
        version: '2.0.0',
        state: 'needs_sign_in',
        servers: [
          { name: 'keep', toolsetId: 'keep', state: 'usable' },
          { name: 'moving', toolsetId: null, state: 'needs_sign_in' },
        ],
      },
    });

    // Old copy deleted; new copy in place.
    const secondCopy = (await f.pStore.read()).plugins.acme!.directory;
    expect(secondCopy).not.toBe(firstCopy);
    await expect(access(firstCopy)).rejects.toThrow();

    // Unchanged server kept its token; changed-URL server lost its grant and registry entry.
    expect(await remoteSecrets(f.secrets).token(keepConn.revision)).toBe('good-token');
    expect(f.grants.has(OLD_URL)).toBe(false);
    expect(await remoteSecrets(f.secrets).definition(moveConn.revision)).toBeUndefined();
    expect(Object.keys((await f.tStore.read()).toolsets)).toEqual(['keep']);
  });

  it('aborts live connections on off while keeping keys and stored entries, then resumes cleanly on on', async () => {
    const KEY_URL = 'https://keyed.example/mcp';
    const f = await setup({ [KEY_URL]: 'token' });
    const pkgDir = await writePluginFolder(f.root, 'pkg', {
      name: 'acme',
      skills: [{ id: 'greet' }],
      servers: { keyed: { url: KEY_URL } },
    });
    await f.pluginHandlers['plugins.addFolder']({ path: pkgDir });
    const prep = await f.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'keyed' });
    const conn = (prep as Extract<typeof prep, { ok: true }>).connection;
    await storeToolToken(f.secrets, conn.revision, 'good-token');
    await f.toolHandlers['tools.connect']({ key: conn.key, revision: conn.revision });

    const ref = { toolsetId: 'keyed', serverName: 'keyed', connectionId: conn.revision };
    const live = f.connections.resolve(ref)!;
    expect(live.signal.aborted).toBe(false);

    const off = await f.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: false });
    expect(off).toMatchObject({ ok: true, plugin: { enabled: false, skills: [{ id: 'greet', status: 'disabled' }] } });
    expect(live.signal.aborted).toBe(true);
    expect(f.connections.resolve(ref)).toBeUndefined();
    expect(f.daemonToolsets()).toEqual([]);
    expect(f.daemonSkills()).toEqual([]);
    // Entries stay in both stores and the key stays in secret custody.
    expect(Object.keys((await f.tStore.read()).toolsets)).toEqual(['keyed']);
    expect(Object.keys((await f.sStore.read()).skills)).toEqual(['greet']);
    expect(await remoteSecrets(f.secrets).token(conn.revision)).toBe('good-token');

    const on = await f.pluginHandlers['plugins.setEnabled']({ name: 'acme', enabled: true });
    expect(on).toMatchObject({ ok: true, plugin: { enabled: true, state: 'usable', skills: [{ id: 'greet', status: 'verified' }] } });
    const resumed = f.connections.resolve(ref)!;
    expect(resumed).toBeDefined();
    expect(resumed.signal.aborted).toBe(false);
    expect(f.daemonToolsets()).toEqual(['keyed']);
    expect(f.daemonSkills()).toEqual(['greet']);
  });

  it('turns off and refuses remove when an open Turn holds an entry, then cleans everything up once the Turn ends', async () => {
    const URL = 'https://tools.example/mcp';
    const f = await setup({ [URL]: 'oauth' });
    const pkgDir = await writePluginFolder(f.root, 'pkg', {
      name: 'acme',
      skills: [{ id: 'greet' }],
      servers: { docs: { url: URL } },
    });
    await f.pluginHandlers['plugins.addFolder']({ path: pkgDir });
    const prep = await f.pluginHandlers['plugins.prepareServer']({ name: 'acme', server: 'docs' });
    const conn = (prep as Extract<typeof prep, { ok: true }>).connection;
    await f.toolHandlers['tools.connect']({ key: conn.key, revision: conn.revision });
    const copyDir = (await f.pStore.read()).plugins.acme!.directory;

    f.bots[0]!.toolsets.push('docs');
    f.bots[0]!.skills.push('greet');
    f.openToolsets.push({ botId: 'bot-1', toolsets: ['docs'] });

    const refused = await f.pluginHandlers['plugins.remove']({ name: 'acme' });
    expect(refused).toMatchObject({ ok: false, code: 'mcp_toolset_in_use', bots: [{ id: 'bot-1', name: 'Helper' }] });
    // Plugin stayed off and detached from Bots while waiting for the open Turn.
    expect((await f.pStore.read()).plugins.acme?.enabled).toBe(false);
    expect(f.bots[0]!.toolsets).toEqual([]);
    expect(f.bots[0]!.skills).toEqual([]);

    f.openToolsets.length = 0;
    const removed = await f.pluginHandlers['plugins.remove']({ name: 'acme' });
    expect(removed).toEqual({ ok: true });
    expect((await f.pStore.read()).plugins).toEqual({});
    expect((await f.tStore.read()).toolsets).toEqual({});
    expect((await f.sStore.read()).skills).toEqual({});
    expect(f.grants.has(URL)).toBe(false);
    expect(await remoteSecrets(f.secrets).definition(conn.revision)).toBeUndefined();
    await expect(access(copyDir)).rejects.toThrow();
  });

  it('isolates one bad item (static headers or colliding name) without affecting valid items in the same plugin', async () => {
    const GOOD_URL = 'https://good.example/mcp';
    const HEADER_URL = 'https://headers.example/mcp';
    const f = await setup({ [GOOD_URL]: 'none', [HEADER_URL]: 'none' });

    // Pre-existing user Skill that collides with one of the plugin's Skills.
    const manualSkillDir = path.join(f.root, 'manual-taken');
    await mkdir(manualSkillDir, { recursive: true });
    await writeFile(path.join(manualSkillDir, 'SKILL.md'), '---\nname: taken\ndescription: Manual skill\n---\nMine.\n');
    const lib = await f.skills.list();
    expect(await f.skills.add({ id: 'taken', path: manualSkillDir, expectedRevision: lib.revision })).toMatchObject({ ok: true });

    const pkgDir = await writePluginFolder(f.root, 'mixed', {
      name: 'mixed',
      skills: [{ id: 'good-skill' }, { id: 'taken' }],
      servers: {
        good: { url: GOOD_URL },
        withheaders: { url: HEADER_URL, headers: { 'X-Api-Key': 'secret' } },
      },
    });
    const res = await f.pluginHandlers['plugins.addFolder']({ path: pkgDir });
    expect(res).toMatchObject({
      ok: true,
      plugin: {
        name: 'mixed',
        skills: [{ id: 'good-skill', status: 'verified' }],
        servers: [{ name: 'good', toolsetId: 'good', state: 'usable' }],
      },
    });
    const plugin = (res as Extract<typeof res, { ok: true }>).plugin;
    expect(plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'skills', id: 'taken', code: 'skill_id_taken' }),
      expect.objectContaining({ component: 'mcp', id: 'withheaders', code: 'mcp_unsupported_headers' }),
    ]));
    // Existing manual Skill was untouched.
    expect((await f.sStore.read()).skills.taken).toEqual({ path: manualSkillDir });
  });

  it('refuses a package containing a symlink pointing outside the package root', async () => {
    const f = await setup();
    const outside = path.join(f.root, 'outside.txt');
    await writeFile(outside, 'secret');
    const pkgDir = await writePluginFolder(f.root, 'escape-pkg', {
      name: 'escape',
      skills: [{ id: 's1' }],
    });
    await symlink(outside, path.join(pkgDir, 'skills', 's1', 'escape.txt'));

    const res = await f.pluginHandlers['plugins.addFolder']({ path: pkgDir });
    expect(res).toMatchObject({ ok: false, code: 'copy_failed' });
    expect((await f.pStore.read()).plugins).toEqual({});
    expect((await f.sStore.read()).skills).toEqual({});
  });

  it('refuses standalone removal or relocation of plugin-owned Skills and MCP toolsets', async () => {
    const URL = 'https://owned.example/mcp';
    const f = await setup({ [URL]: 'none' });
    const pkgDir = await writePluginFolder(f.root, 'owned-pkg', {
      name: 'acme',
      skills: [{ id: 'greet' }],
      servers: { owned: { url: URL } },
    });
    await f.pluginHandlers['plugins.addFolder']({ path: pkgDir });

    const lib = await f.skills.list();
    expect(await f.skills.remove({ id: 'greet', expectedRevision: lib.revision }))
      .toMatchObject({ ok: false, code: 'skill_owned_by_plugin' });
    expect(await f.skills.locate({ id: 'greet', path: path.join(f.root, 'elsewhere'), expectedRevision: lib.revision }))
      .toMatchObject({ ok: false, code: 'skill_owned_by_plugin' });
    expect(await f.skills.add({ id: 'greet', path: path.join(f.root, 'elsewhere'), expectedRevision: lib.revision }))
      .toMatchObject({ ok: false, code: 'skill_owned_by_plugin' });

    const reg = await f.mcpToolsets.toolsets();
    expect(await f.mcpToolsets.removeToolset({ id: 'owned', expectedRevision: reg.revision }))
      .toMatchObject({ ok: false, code: 'mcp_toolset_owned_by_plugin' });
  });
});
