import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Daemon, McpRemoteAuthRequirement } from '@byok-sdk/device';
import type { McpRemoteClient, McpToolsetConfig } from '@byok-sdk/runtime';
import { InMemorySecretStore } from '@byok-sdk/platform';
import { expect, it, onTestFinished, vi } from 'vitest';
import { storeToolToken } from '../../custody/tool.ts';
import { McpToolsetsController } from '../settings/domain.ts';
import { mcpToolsetsFile, mcpToolsetsStore } from '../settings/mcp-store.ts';
import type { McpToolsetsFile } from '../settings/types.ts';
import { BRAVE, LINEAR, LINEAR_URL, remoteSecrets, ToolConnections } from './connections.ts';
import { toolsDomain } from './domain.ts';

const revision = 'a'.repeat(64);
const SERVER = 'https://tools.example/mcp';

async function setup(initial?: McpToolsetsFile) {
  const root = await mkdtemp(path.join(tmpdir(), 'tools-connect-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const command = await realpath(process.execPath);
  await writeFile(path.join(root, '.claude.json'), JSON.stringify({ mcpServers: {
    plain: { url: SERVER }, old: { url: SERVER, type: 'sse' }, untrusted: { url: SERVER, headers: { test: 'private-value' } },
    search: { command, env: { BRAVE_API_KEY: 'private-value' } },
    other: { command, env: { OTHER_API_KEY: 'private-value' } },
  } }));
  const client: McpRemoteClient = {
    serverInfo: () => ({ name: 'fixture', version: '1' }),
    listTools: vi.fn(async () => [{ name: 'search', inputSchema: { type: 'object' as const } }]),
    callTool: vi.fn(), close: vi.fn(async () => {}),
  };
  const state = { grant: false, key: false, revision, server: 'oauth' as McpRemoteAuthRequirement | 'down' };
  const secrets = new InMemorySecretStore<string>();
  const ports: ConstructorParameters<typeof ToolConnections>[0] = {
    productId: 'fixture', shutdown: new AbortController().signal,
    oauth: {
      status: async () => state.grant ? 'connected' : 'none',
      probe: vi.fn(async (_url: string, options: { headers?: Readonly<Record<string, string>> } = {}) => {
        if (state.server === 'down') throw new Error('offline');
        if (options.headers) return options.headers.authorization === 'Bearer good-token' ? 'none' : 'token';
        return state.server;
      }),
      authorize: vi.fn(async () => { state.grant = true; return { state: 'succeeded' as const }; }),
      connect: vi.fn(async () => client),
      disconnect: vi.fn(async () => { state.grant = false; }),
    },
    connectHttp: vi.fn(async () => client),
    remote: remoteSecrets(secrets),
    local: {
      binding: async () => ({ command, revision: state.revision }),
      present: async () => state.key,
      open: vi.fn(async () => client),
      remove: vi.fn(async () => { state.key = false; return true; }),
    },
  };
  const store = mcpToolsetsStore(mcpToolsetsFile(root));
  if (initial) await store.write(initial);
  const loaded = await store.read();
  const connections = new ToolConnections(ports, loaded);
  let rows: { id: string; definitionRevision: string }[] = [];
  const status = () => ({ revision: String(rows.length), toolsets: rows });
  const daemon = {
    status: () => ({ toolsets: status() }),
    reloadMcpToolsets: (configs: Record<string, McpToolsetConfig>) => {
      rows = Object.keys(configs).map(id => ({ id, definitionRevision: id }));
      return { ...status(), changed: true };
    },
  } as unknown as Pick<Daemon, 'status' | 'reloadMcpToolsets'>;
  const registry = new McpToolsetsController(daemon, store, loaded, vi.fn(), { isDisabled: () => false, hasPluginServer: () => false, serverUrl: () => undefined }, [], [], [], [], connections);
  registry.bindPolicy({ bots: () => [], active: () => [], openTurns: () => [] });
  const context = {
    mcpToolsets: registry, toolConnections: connections, changed: vi.fn(), skills: { list: async () => ({ skills: [] }) },
  } as unknown as Parameters<typeof toolsDomain>[0];
  const { handlers } = toolsDomain(context, {
    entries: [], catalogRoot: path.join(root, 'catalog'), places: async () => ({ home: root, env: {} }),
    needs: async () => ({ programs: new Set(), modules: new Set() }),
  });
  const scan = async () => (await handlers['tools.scan'](undefined)).found;
  const card = async (id: string) => (await handlers['tools.catalog'](undefined)).entries.find(row => row.id === id)!;
  const connect = ({ key, revision }: { key: string; revision: string }) => handlers['tools.connect']({ key, revision });
  const prepare = (address: string, name = 'Example Tools') => handlers['tools.prepareAddress']({ name, address });
  /** Prepare, then connect: what the Add dialog does after the person presses Add. */
  const add = async (address = SERVER, name?: string) => {
    const prepared = await prepare(address, name);
    if (!prepared.ok) return prepared;
    return connect(prepared.connection);
  };
  return { root, ports, handlers, state, secrets, store, registry, connections, scan, card, connect, prepare, add, client };
}

it('offers only reviewed programs and plain addresses from a scan, never bulk-connects, and leaks no private values', async () => {
  const f = await setup();
  const found = await f.scan();
  expect(JSON.stringify(found)).not.toContain('private-value');
  expect(found.filter(row => row.connection).map(row => row.name)).toEqual(['search']);
  expect(found.filter(row => row.address).map(row => [row.name, row.address])).toEqual([['plain', SERVER]]);
  expect(found.find(row => row.name === 'untrusted')).toMatchObject({ status: 'remote' });
  const bulk = await f.handlers['tools.import']({ keys: [found.find(row => row.name === 'plain')!.key] });
  expect(bulk.results[0]).toMatchObject({ ok: false });
  expect(f.ports.oauth.authorize).not.toHaveBeenCalled();
  expect((await f.store.read()).toolsets).toEqual({});
});

it('adds an OAuth server by address, keeps the address out of the registry, resolves on restart and signs out on removal', async () => {
  const f = await setup();
  const prepared = await f.prepare(SERVER);
  expect(prepared).toEqual({ ok: true, connection: {
    key: 'address:example-tools', revision: expect.stringMatching(/^[0-9a-f]{64}$/), kind: 'oauth', target: 'https://tools.example', connected: false,
  } });
  expect(f.ports.oauth.authorize).not.toHaveBeenCalled();
  const { connection } = prepared as Extract<typeof prepared, { ok: true }>;
  expect(await f.connect(connection)).toEqual({ ok: true, id: 'example-tools' });
  expect(f.ports.oauth.authorize).toHaveBeenCalledOnce();
  expect(f.client.listTools).toHaveBeenCalledOnce();
  const persisted = await f.store.read();
  expect(persisted.toolsets).toEqual({ 'example-tools': { config: { mcpServers: { 'example-tools': { connectionId: connection.revision } } } } });
  const registry = await f.registry.toolsets();
  expect(registry.toolsets[0]).toMatchObject({ connection: true, usedByBots: [] });
  expect(await readFile(mcpToolsetsFile(f.root), 'utf8') + JSON.stringify(registry)).not.toContain('tools.example');
  const ref = { toolsetId: 'example-tools', serverName: 'example-tools', connectionId: connection.revision };
  const restarted = new ToolConnections(f.ports, persisted).resolve(ref)!;
  expect(await restarted.connect(new AbortController().signal)).toBe(f.client);
  expect(f.ports.oauth.connect).toHaveBeenLastCalledWith(SERVER, expect.any(AbortSignal));
  expect(await f.prepare(SERVER, 'Second Name')).toEqual({ ok: false, code: 'tool_already_added' });
  const live = f.connections.resolve(ref)!;
  await f.registry.removeToolset({ id: 'example-tools', expectedRevision: registry.revision });
  expect(live.signal.aborted).toBe(true);
  expect(f.connections.resolve(ref)).toBeUndefined();
  expect(f.state.grant).toBe(false);
  expect(await remoteSecrets(f.secrets).definition(connection.revision)).toBeUndefined();
});

it('marks a scanned address added, and signs in again on the same binding after the grant is revoked', async () => {
  const f = await setup();
  const plain = async () => (await f.scan()).find(row => row.name === 'plain')!;
  expect(await f.add()).toEqual({ ok: true, id: 'example-tools' });
  const before = await f.store.read();
  expect(await plain()).toMatchObject({ status: 'added', address: SERVER });
  f.state.grant = false;
  expect(await plain()).toMatchObject({ status: 'remote', address: SERVER });
  const prepared = await f.prepare(SERVER, 'Another Name');
  expect(prepared).toMatchObject({ ok: true, connection: { key: 'address:example-tools', kind: 'oauth', connected: false } });
  const { connection } = prepared as Extract<typeof prepared, { ok: true }>;
  expect(before.toolsets['example-tools']).toEqual({ config: { mcpServers: { 'example-tools': { connectionId: connection.revision } } } });
  expect(await f.connect(connection)).toEqual({ ok: true, id: 'example-tools' });
  expect(f.state.grant).toBe(true);
  expect(f.ports.oauth.authorize).toHaveBeenCalledTimes(2);
  expect(await f.store.read()).toEqual(before);
  expect(await remoteSecrets(f.secrets).definition(connection.revision)).toEqual({ url: SERVER, auth: 'oauth' });
  expect(await plain()).toMatchObject({ status: 'added' });
  f.state.grant = false;
  const again = await f.prepare(SERVER);
  const registry = await f.registry.toolsets();
  await f.registry.removeToolset({ id: 'example-tools', expectedRevision: registry.revision });
  expect(await f.connect((again as Extract<typeof again, { ok: true }>).connection)).toEqual({ ok: false, code: 'tool_changed' });
  expect(f.ports.oauth.authorize).toHaveBeenCalledTimes(2);
  expect(f.state.grant).toBe(false);
});

it('asks for an access token, refuses a wrong one and sends the right one as Bearer only to that server', async () => {
  const f = await setup();
  f.state.server = 'token';
  const prepared = await f.prepare(SERVER);
  expect(prepared).toMatchObject({ ok: true, connection: { kind: 'token', connected: false } });
  const { connection } = prepared as Extract<typeof prepared, { ok: true }>;
  await storeToolToken(f.secrets, connection.revision, 'wrong-token');
  expect(await f.connect(connection)).toEqual({ ok: false, code: 'token_rejected' });
  expect(await remoteSecrets(f.secrets).token(connection.revision)).toBeUndefined();
  await storeToolToken(f.secrets, connection.revision, 'good-token');
  expect(await f.connect(connection)).toEqual({ ok: true, id: 'example-tools' });
  expect(f.ports.connectHttp).toHaveBeenCalledWith({ url: SERVER, headers: { authorization: 'Bearer good-token' } }, expect.any(AbortSignal));
  expect(JSON.stringify([await f.store.read(), await f.registry.toolsets()])).not.toContain('good-token');
  await f.registry.removeToolset({ id: 'example-tools', expectedRevision: (await f.registry.toolsets()).revision });
  expect(await remoteSecrets(f.secrets).token(connection.revision)).toBeUndefined();
});

it('connects a server that needs no sign-in at once', async () => {
  const f = await setup();
  f.state.server = 'none';
  expect(await f.prepare(SERVER)).toMatchObject({ ok: true, connection: { kind: 'none', connected: true } });
  expect(await f.add()).toEqual({ ok: true, id: 'example-tools' });
  expect(f.ports.connectHttp).toHaveBeenCalledWith({ url: SERVER }, expect.any(AbortSignal));
  expect(f.ports.oauth.authorize).not.toHaveBeenCalled();
});

it('refuses each unsupported address or server with its own code and stores nothing', async () => {
  const f = await setup();
  expect(await f.prepare('http://tools.example/mcp')).toEqual({ ok: false, code: 'address_invalid' });
  expect(await f.prepare('https://user:secret@tools.example/mcp')).toEqual({ ok: false, code: 'address_invalid' });
  expect(await f.prepare(SERVER, '我的工具')).toEqual({ ok: false, code: 'name_invalid' });
  expect(await f.prepare(SERVER, 'Brave Search MCP')).toEqual({ ok: false, code: 'tool_id_taken' });
  for (const [server, code] of [['registration_required', 'oauth_unsupported'], ['transport_unsupported', 'transport_unsupported'], ['down', 'unreachable']] as const) {
    f.state.server = server;
    expect(await f.prepare(SERVER)).toEqual({ ok: false, code });
  }
  f.state.server = 'none';
  vi.mocked(f.client.listTools).mockResolvedValueOnce([]);
  expect(await f.add()).toEqual({ ok: false, code: 'no_tools' });
  expect((await f.store.read()).toolsets).toEqual({});
});

it('keeps a Linear connection made before addresses were stored, and gives the Linear address its own id', async () => {
  const connectionId = createHash('sha256').update(JSON.stringify(['fixture', LINEAR, LINEAR_URL])).digest('hex');
  const f = await setup({ schemaVersion: 2, toolsets: { [LINEAR]: { config: { mcpServers: { [LINEAR]: { connectionId } } } } } });
  const live = f.connections.resolve({ toolsetId: LINEAR, serverName: LINEAR, connectionId })!;
  expect(await live.connect(new AbortController().signal)).toBe(f.client);
  expect(f.ports.oauth.connect).toHaveBeenCalledWith(LINEAR_URL, expect.any(AbortSignal));
  expect(await f.card(LINEAR)).toMatchObject({ status: 'remote', address: LINEAR_URL });
  f.state.grant = true;
  expect(await f.card(LINEAR)).toMatchObject({ status: 'added', address: LINEAR_URL });
  expect(await f.prepare(LINEAR_URL, 'My Linear')).toEqual({ ok: false, code: 'tool_already_added' });
  await f.registry.removeToolset({ id: LINEAR, expectedRevision: (await f.registry.toolsets()).revision });
  expect(await f.card(LINEAR)).toMatchObject({ status: 'remote' });
  expect(await f.prepare(LINEAR_URL, 'My Linear')).toMatchObject({ ok: true, connection: { key: 'address:' + LINEAR, revision: connectionId } });
});

it('uses the custody binding for scans and refuses changed programs on dispatch', async () => {
  const f = await setup();
  const selected = (await f.scan()).find(row => row.name === 'search')!.connection!;
  f.state.key = true;
  expect(await f.connect(selected)).toEqual({ ok: true, id: BRAVE });
  expect(f.ports.local!.open).toHaveBeenCalledOnce();
  f.state.revision = 'b'.repeat(64);
  const changed = await f.card(BRAVE);
  expect(changed.connectionChanged).toBe(true);
  expect(changed.connection).toBeUndefined();
  expect(await f.connect(selected)).toEqual({ ok: false, code: 'tool_changed' });
  const live = f.connections.resolve({ toolsetId: BRAVE, serverName: BRAVE, connectionId: revision })!;
  await expect(live.connect(new AbortController().signal)).rejects.toThrow('changed');
  expect(f.ports.local!.open).toHaveBeenCalledOnce();
  await f.registry.removeToolset({ id: BRAVE, expectedRevision: '1' });
  expect(f.state.key).toBe(false);
});

it('refuses external-effect servers and rolls back only what the attempt created', async () => {
  const f = await setup();
  const reviewed = (await f.card(BRAVE)).connection!;
  f.state.key = true;
  f.state.grant = true;
  f.client.serverInfo = () => ({ name: 'agent-browser', version: '1' });
  expect(await f.connect(reviewed)).toEqual({ ok: false, code: 'mcp_toolset_external_effect_server' });
  expect(f.state.key).toBe(false);
  expect(await f.add()).toEqual({ ok: false, code: 'mcp_toolset_external_effect_server' });
  expect(f.state.grant).toBe(true);
  expect(f.client.listTools).not.toHaveBeenCalled();
});

it('cancels only the active sign-in and leaves the registry unchanged', async () => {
  const f = await setup();
  const prepared = await f.prepare(SERVER);
  const { key, revision } = (prepared as Extract<typeof prepared, { ok: true }>).connection;
  vi.mocked(f.ports.oauth.authorize).mockImplementationOnce(async ({ signal }) => {
    expect(await f.handlers['tools.cancelConnect']({ key: 'other', revision })).toEqual({ cancelled: false });
    expect(await f.handlers['tools.cancelConnect']({ key, revision })).toEqual({ cancelled: true });
    expect(signal!.aborted).toBe(true);
    return { state: 'cancelled' };
  });
  expect(await f.connect({ key, revision })).toEqual({ ok: false, code: 'cancelled' });
  expect((await f.store.read()).toolsets).toEqual({});
});

it('revokes a newly issued grant and removes the address when persistence fails', async () => {
  const f = await setup();
  const prepared = await f.prepare(SERVER);
  const { connection } = prepared as Extract<typeof prepared, { ok: true }>;
  vi.spyOn(f.store, 'write').mockRejectedValueOnce(new Error('disk full'));
  expect(await f.connect(connection)).toEqual({ ok: false, code: 'connection_failed' });
  expect(f.state.grant).toBe(false);
  expect(await remoteSecrets(f.secrets).definition(connection.revision)).toBeUndefined();
  expect((await f.registry.toolsets()).toolsets).toEqual([]);
  expect(await f.connect(connection)).toEqual({ ok: true, id: 'example-tools' });
});

it('refuses any server whose tools/list includes a tool name failing GRANTABLE_TOOL_NAME', async () => {
  const f = await setup();
  f.state.server = 'none';
  vi.mocked(f.client.listTools).mockResolvedValueOnce([{ name: 'quotes.get', inputSchema: { type: 'object' } }]);
  expect(await f.add()).toEqual({ ok: false, code: 'tool_name_unsupported' });
  expect((await f.store.read()).toolsets).toEqual({});

  vi.mocked(f.client.listTools).mockResolvedValueOnce([{ name: 'a'.repeat(65), inputSchema: { type: 'object' } }]);
  expect(await f.add()).toEqual({ ok: false, code: 'tool_name_unsupported' });
  expect((await f.store.read()).toolsets).toEqual({});

  const brave = (await f.card(BRAVE)).connection!;
  f.state.key = true;
  vi.mocked(f.client.listTools).mockResolvedValueOnce([{ name: 'bad.tool', inputSchema: { type: 'object' } }]);
  expect(await f.connect(brave)).toEqual({ ok: false, code: 'tool_name_unsupported' });
  expect((await f.store.read()).toolsets).toEqual({});
});

it('still runs OAuth sign-out when deleting stored address/token fails during disconnect', async () => {
  const f = await setup();
  expect(await f.add()).toEqual({ ok: true, id: 'example-tools' });
  expect(f.state.grant).toBe(true);
  vi.spyOn(f.ports.remote, 'remove').mockRejectedValueOnce(new Error('keychain locked'));
  await expect(f.registry.removeToolset({ id: 'example-tools', expectedRevision: (await f.registry.toolsets()).revision }))
    .rejects.toThrow('Could not confirm sign-out');
  expect(f.ports.oauth.disconnect).toHaveBeenCalledWith(SERVER);
  expect(f.state.grant).toBe(false);
});
