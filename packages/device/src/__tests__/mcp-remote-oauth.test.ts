import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OsCredentialEntry } from '../daemon/device-credential-store.js';
import { MCP_MAX_READ_BYTES } from '../../../runtime/src/mcp/frame-limit.js';
import { connectMcpHttp, McpRemoteOAuth, type McpAuthorizationEvent } from '../daemon/remote-mcp-oauth.js';
import { McpStdioClient } from '@byok-sdk/runtime/internal';
import { startMcpLoopbackGateway } from '../mcp/loopback-gateway.js';
import { startFakeRemoteMcp } from './fixtures/fake-remote-mcp.js';

const remote = () => new McpRemoteOAuth({ productId: 'test', storeDir: '/unused' });
const openUrl = async (url: string) => {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  await response.text();
};

describe('remote MCP OAuth', () => {
  let server: Awaited<ReturnType<typeof startFakeRemoteMcp>>;
  let stored: string | undefined;

  beforeEach(async () => {
    stored = undefined;
    vi.spyOn(OsCredentialEntry.prototype, 'read').mockImplementation(async () => stored);
    vi.spyOn(OsCredentialEntry.prototype, 'replace').mockImplementation(async value => { stored = value; });
    vi.spyOn(OsCredentialEntry.prototype, 'delete').mockImplementation(async () => { stored = undefined; });
    server = await startFakeRemoteMcp();
  });

  afterEach(() => {
    server?.close();
    vi.restoreAllMocks();
  });

  it('registers a public client, authorizes through PKCE and calls tools over HTTP', async () => {
    server.close();
    server = await startFakeRemoteMcp({ resourceMetadataPath: '/protected-resource' });
    const oauth = remote();
    const phases: McpAuthorizationEvent[] = [];
    expect(await oauth.status(server.url)).toBe('none');
    expect(await oauth.authorize({ serverUrl: server.url, openUrl, onProgress: event => phases.push(event) }))
      .toEqual({ state: 'succeeded' });
    expect(phases.map(event => event.state)).toEqual(['starting', 'challenge', 'succeeded']);
    expect(server.registrations).toEqual([expect.objectContaining({
      token_endpoint_auth_method: 'none', redirect_uris: [expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)],
    })]);
    expect(stored).toContain('refresh-1');
    expect(stored).not.toContain('access-1');
    const client = await oauth.connect(server.url);
    try {
      const [echo] = await client.listTools();
      expect(echo?.name).toBe('echo');
      expect(await client.callTool('echo', { value: 'Hello' }, { toolDefinition: echo! })).toMatchObject({
        content: [{ type: 'text', text: '{"value":"Hello"}' }],
      });
    } finally {
      await client.close();
    }
  });

  it('probes what a server asks for and connects with a static bearer token', async () => {
    const oauth = remote();
    expect(await oauth.probe(server.url)).toBe('oauth');
    expect(await oauth.probe(`${new URL(server.url).origin}/missing`)).toBe('transport_unsupported');
    server.close();
    server = await startFakeRemoteMcp({ registration: false });
    expect(await oauth.probe(server.url)).toBe('registration_required');
    server.close();
    server = await startFakeRemoteMcp({ bearer: 'static-token' });
    expect(await oauth.probe(server.url)).toBe('token');
    expect(await oauth.probe(server.url, { headers: { authorization: 'Bearer wrong' } })).toBe('token');
    const headers = { authorization: 'Bearer static-token' };
    expect(await oauth.probe(server.url, { headers })).toBe('none');
    const client = await connectMcpHttp({ url: server.url, headers });
    try {
      expect((await client.listTools()).map(tool => tool.name)).toEqual(['echo']);
    } finally {
      await client.close();
    }
  });

  it('refreshes a linked account behind the task gateway and enforces each tool decision before dispatch', async () => {
    server.close();
    const called = vi.fn();
    server = await startFakeRemoteMcp({ tools: ['echo', 'blocked'], callTool: called });
    expect(await remote().authorize({ serverUrl: server.url, openUrl })).toEqual({ state: 'succeeded' });
    const oauth = remote();
    const lifetime = new AbortController();
    const gateway = await startMcpLoopbackGateway({ servers: {
      account: {
        kind: 'connection',
        connection: { signal: lifetime.signal, connect: signal => oauth.connect(server.url, signal) },
        authorize: async call => call.name === 'echo' ? { decision: 'allow' }
          : { decision: 'deny', code: 'tool_authorization_denied', reason: 'Blocked by Host' },
      },
    } });
    const client = new McpStdioClient(gateway.servers.account!, { env: {} });
    try {
      await client.connect();
      expect(client.serverInfo().name).toBe('fake-remote-mcp');
      expect(server.refreshes).toEqual(['refresh-1']);
      expect((await client.listTools()).map(tool => tool.name)).toEqual(['echo', 'blocked']);
      await expect(client.callTool('blocked', {})).resolves.toMatchObject({ isError: true });
      expect(called).not.toHaveBeenCalled();
      await expect(client.callTool('echo', { value: 'ok' })).resolves.toMatchObject({
        content: [{ type: 'text', text: '{"value":"ok"}' }],
      });
      expect(called).toHaveBeenCalledTimes(1);
      server.rejectRefresh();
      await expect(client.callTool('echo', {})).rejects.toThrow();
      expect(await oauth.status(server.url)).toBe('expired');
      expect(called).toHaveBeenCalledTimes(1);
      expect(server.registrations).toHaveLength(1);
      lifetime.abort();
      await oauth.disconnect(server.url);
      await expect(client.listTools()).rejects.toThrow();
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('rotates on restart and revokes the latest refresh token on disconnect', async () => {
    expect(await remote().authorize({ serverUrl: server.url, openUrl })).toEqual({ state: 'succeeded' });
    const restarted = remote();
    const [first, second] = await Promise.all([restarted.connect(server.url), restarted.connect(server.url)]);
    await Promise.all([first.close(), second.close()]);
    expect(server.refreshes).toEqual(['refresh-1']);
    expect(stored).toContain('refresh-2');
    const restartedAgain = remote();
    await (await restartedAgain.connect(server.url)).close();
    await restartedAgain.disconnect(server.url);
    expect(server.refreshes).toEqual(['refresh-1', 'refresh-2']);
    expect(server.revoked).toEqual(['refresh-3']);
    expect(await restartedAgain.status(server.url)).toBe('none');
  });

  it('marks invalid_grant expired and never retries the rejected refresh token', async () => {
    const oauth = remote();
    expect(await oauth.authorize({ serverUrl: server.url, openUrl })).toEqual({ state: 'succeeded' });
    const client = await oauth.connect(server.url);
    server.rejectRefresh();
    try {
      await expect(client.listTools()).rejects.toThrow();
    } finally {
      await client.close();
    }
    expect(await oauth.status(server.url)).toBe('expired');
    await expect(remote().connect(server.url)).rejects.toThrow();
    expect(server.refreshes).toEqual(['refresh-1']);
    expect(stored).not.toContain('refresh-1');
  });

  it('reports a damaged stored sign-in without quoting it', async () => {
    stored = 'refresh-secret';
    await expect(remote().status(server.url)).rejects.toThrow(/^The stored MCP sign-in is damaged$/u);
  });

  it('rejects a mismatched callback state and cancels without a stored grant', async () => {
    const oauth = remote();
    const controller = new AbortController();
    const result = await oauth.authorize({
      serverUrl: server.url, signal: controller.signal,
      async openUrl(url) {
        const location = new URL(url).searchParams.get('redirect_uri')!;
        const response = await fetch(`${location}?code=another-code&state=wrong`);
        expect(response.status).toBe(400);
        controller.abort();
      },
    });
    expect(result).toEqual({ state: 'cancelled' });
    expect(stored).toBeUndefined();
  });

  it('rejects an oversized SSE event before parsing it', async () => {
    const oauth = remote();
    expect(await oauth.authorize({ serverUrl: server.url, openUrl })).toEqual({ state: 'succeeded' });
    const client = await oauth.connect(server.url);
    try {
      server.oversizeSse(MCP_MAX_READ_BYTES + 1);
      await expect(client.listTools()).rejects.toThrow('MCP HTTP frame exceeds');
    } finally {
      await client.close();
    }
  });
});
