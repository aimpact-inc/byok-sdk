import {
  chmodSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { attemptId } from '@byok-sdk/kernel';
import { MAX_SECRET_BYTES } from '@byok-sdk/platform';
import { CONFIGURED_SKILLS_MAX_ITEMS, CONFIGURED_TOOLSETS_MAX_ITEMS, type ToolsetId } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SkillRegistry } from '../daemon/skill-registry.js';
import {
  DEFAULT_GATEWAY_LIMITS,
  Gateway,
  Grant,
  RemoteError,
  RemoteMcpStore,
  RemotePermission,
  RemoteSecret,
  createHostMcpPermissions,
  createListed,
  listedFromMcpTools,
  mcpToolApprovalSummary,
  readTaskMcpObservations,
  requestToolAuthorization,
  type RemoteToolRequest,
  type Tools,
} from '../gateway.js';
import type { Secrets } from '../identity.js';
import { createMcpHttpServer } from '../mcp-server/http.js';
import { SKILL_SELECTION_CAPABILITY, SkillError, Skills } from '../skills.js';
import { BadToolset, TASK_CONTEXT_CAPABILITY, Toolsets } from '../toolsets.js';

const tempDirs: string[] = [];
const httpServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkillDir(root: string, id: string, opts?: { name?: string; description?: string; extra?: Record<string, string> }): string {
  const dir = path.join(root, id);
  mkdirSync(dir, { recursive: true });
  const name = opts?.name ?? id;
  const description = opts?.description ?? `Description for ${id}`;
  writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`, 'utf8');
  for (const [rel, body] of Object.entries(opts?.extra ?? {})) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body, 'utf8');
  }
  return dir;
}

function createMemorySecrets(fileLabel?: string): Secrets & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    ...(fileLabel === undefined ? {} : { file: fileLabel }),
    async read(key) {
      const value = map.get(key);
      return value === undefined ? undefined : new Uint8Array(value);
    },
    async write(key, value) {
      map.set(key, new Uint8Array(value));
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

async function startHttpServer(server: Server): Promise<string> {
  httpServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('expected TCP address');
  return `http://127.0.0.1:${addr.port}`;
}

async function mcpPost(
  url: string,
  body: Record<string, unknown>,
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  if (text.trim().length > 0) {
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
      if (dataLine !== undefined) json = JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
    } else {
      json = JSON.parse(text) as Record<string, unknown>;
    }
  }
  return { status: response.status, sessionId: response.headers.get('mcp-session-id'), json };
}

async function initSession(url: string): Promise<string> {
  const init = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    },
  });
  expect(init.status).toBe(200);
  expect(init.sessionId).toBeTruthy();
  const notified = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': init.sessionId!,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  expect(notified.status).toBe(202);
  return init.sessionId!;
}

async function startRemoteMcpFixture(options: {
  serverName: string;
  tools: readonly { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } }[];
  onCall?: (name: string, args: Record<string, unknown> | undefined) => Promise<Record<string, unknown>>;
}): Promise<{ url: string; close: () => Promise<void> }> {
  let origin = '';
  let mcpHttp: ReturnType<typeof createMcpHttpServer> | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : undefined;
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    }
    const webRes = await mcpHttp!.fetch(new Request(`${origin}${req.url ?? '/'}`, {
      method: req.method ?? 'GET',
      headers,
      ...(body === undefined ? {} : { body }),
    }));
    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((value, key) => { outHeaders[key] = value; });
    res.writeHead(webRes.status, outHeaders);
    if (webRes.body === null) {
      res.end();
      return;
    }
    const reader = webRes.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } finally {
      reader.releaseLock();
      res.end();
    }
  });
  origin = await startHttpServer(server);
  mcpHttp = createMcpHttpServer({
    origin,
    sessionMode: 'stateful',
    serverInfo: { name: options.serverName, version: '1.0.0' },
    tools: options.tools,
    callTool: async (call) => {
      if (options.onCall !== undefined) return options.onCall(call.name, call.arguments);
      return { content: [{ type: 'text', text: JSON.stringify({ tool: call.name, args: call.arguments ?? null }) }] };
    },
  });
  return {
    url: `${origin}/mcp`,
    close: async () => {
      mcpHttp?.close();
    },
  };
}

afterEach(async () => {
  while (httpServers.length > 0) {
    const server = httpServers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Skills', () => {
  it('re-exports SKILL_SELECTION_CAPABILITY and matches 0.57.1 SkillRegistry contentHash', () => {
    expect(SKILL_SELECTION_CAPABILITY).toBe('skill-selection');
    const root = makeTempDir('byok-skills-');
    const betaDir = writeSkillDir(root, 'beta', { extra: { 'notes/ref.txt': 'hello' } });
    writeSkillDir(root, 'alpha');

    const skills = Skills.fromRoot(root);
    expect(skills.list().map((row) => row.id)).toEqual(['alpha', 'beta']);

    const beta = skills.list().find((row) => row.id === 'beta')!;
    const legacy = new SkillRegistry({ beta: { path: betaDir } }).snapshot().skills.get('beta' as never)!;
    expect(beta.contentHash).toBe(legacy.contentHash);
    expect(beta.files).toBe(2);
    expect(beta.bytes).toBeGreaterThan(5);
    expect(skills.contains('alpha')).toBe(true);
    expect(skills.remove('alpha')).toBe(true);
    expect(skills.remove('alpha')).toBe(false);
    expect(skills.contains('alpha')).toBe(false);
  });

  it('maps filesystem and frontmatter failures to Rust-aligned SkillError codes', () => {
    const root = makeTempDir('byok-skills-err-');
    const skills = new Skills();

    expect(() => Skills.fromRoot('relative/skills')).toThrowError(expect.objectContaining({ code: 'invalid_path' }));
    expect(() => skills.pin('bad/id', root)).toThrowError(expect.objectContaining({ code: 'invalid_id' }));

    const linkRoot = path.join(makeTempDir('byok-skills-link-'), 'link');
    symlinkSync(root, linkRoot);
    expect(() => Skills.fromRoot(linkRoot)).toThrowError(expect.objectContaining({ code: 'symlink' }));

    const fileInRoot = path.join(root, 'stray.txt');
    writeFileSync(fileInRoot, 'nope', 'utf8');
    expect(() => Skills.fromRoot(root)).toThrowError(expect.objectContaining({ code: 'unsupported_file_type' }));
    rmSync(fileInRoot);

    const missingEntry = path.join(root, 'empty-skill');
    mkdirSync(missingEntry);
    expect(() => skills.pin('empty-skill', missingEntry)).toThrowError(expect.objectContaining({ code: 'missing_entry' }));

    const hardlinkDir = writeSkillDir(root, 'hl-skill');
    const targetFile = path.join(hardlinkDir, 'data.txt');
    writeFileSync(targetFile, 'shared', 'utf8');
    linkSync(targetFile, path.join(root, 'outside-link.txt'));
    expect(() => skills.pin('hl-skill', hardlinkDir)).toThrowError(expect.objectContaining({ code: 'hardlink' }));

    const changed = new SkillError('changed', 'changed on disk', { skillId: 'hl-skill', file: 'SKILL.md' });
    expect(changed.code).toBe('changed');
    expect(changed.file).toBe('SKILL.md');
  });

  it('enforces too_many_skills at cap while allowing in-place replacement', () => {
    const root = makeTempDir('byok-skills-cap-');
    const skills = new Skills();
    for (let i = 0; i < CONFIGURED_SKILLS_MAX_ITEMS; i++) {
      const id = `skill-${i}`;
      skills.pin(id, writeSkillDir(root, id));
    }
    const extraDir = writeSkillDir(root, 'skill-overflow');
    expect(() => skills.pin('skill-overflow', extraDir)).toThrowError(expect.objectContaining({ code: 'too_many_skills' }));

    const replaced = skills.pin('skill-0', writeSkillDir(root, 'skill-0', { description: 'updated' }));
    expect(replaced.description).toBe('updated');
    expect(skills.list()).toHaveLength(CONFIGURED_SKILLS_MAX_ITEMS);
  });
});

describe('Toolsets', () => {
  const hostListed = createListed('crm', [
    { name: 'lookup', description: 'Lookup record', inputSchema: { type: 'object' }, onlyReads: true, isHarmless: true },
  ]);
  const assertions = { knows: (aud: string) => aud === 'https://host.example/crm' };

  it('re-exports TASK_CONTEXT_CAPABILITY and enforces all 7 BadToolset causes', async () => {
    expect(TASK_CONTEXT_CAPABILITY).toBe('host-mcp-task-context');
    const rootDir = makeTempDir('byok-toolsets-');
    const store = RemoteMcpStore.open({ path: rootDir }, createMemorySecrets());

    expect(() => Toolsets.create(assertions, [
      { id: 'crm' as ToolsetId, listed: hostListed, audience: 'https://host.example/unknown', path: '/mcp' },
    ])).toThrowError(expect.objectContaining({ code: 'audience' }));

    expect(() => Toolsets.create(assertions, [
      { id: 'crm' as ToolsetId, listed: hostListed, audience: 'https://host.example/crm', path: 'relative/mcp' },
    ])).toThrowError(expect.objectContaining({ code: 'path' }));

    expect(() => Toolsets.create(assertions, [
      { id: 'crm' as ToolsetId, listed: hostListed, audience: 'https://host.example/crm', path: '/mcp?x=1' },
    ])).toThrowError(expect.objectContaining({ code: 'path' }));

    const reservedListed = createListed('byokwebsearch', []);
    expect(() => Toolsets.create(assertions, [
      { id: 'search' as ToolsetId, listed: reservedListed, audience: 'https://host.example/crm', path: '/mcp' },
    ])).toThrowError(expect.objectContaining({ code: 'server' }));

    const reg = Toolsets.create(assertions, [
      { id: 'crm' as ToolsetId, listed: hostListed, audience: 'https://host.example/crm', path: '/mcp' },
    ]);
    expect(() => reg.addStdio({ id: 'local' as ToolsetId, server: 'local', program: '/bin/echo' }))
      .toThrowError(expect.objectContaining({ code: 'stdio_not_enabled' }));

    expect(() => reg.remove('crm')).toThrowError(expect.objectContaining({ code: 'id' }));

    expect(() => Toolsets.stdio({ path: rootDir }, [
      { id: 'local' as ToolsetId, server: 'local', program: 'echo' },
    ])).toThrowError(expect.objectContaining({ code: 'absolute' }));

    expect(() => Toolsets.stdio({ path: rootDir }, [
      { id: 'local' as ToolsetId, server: 'local', program: '/bin/echo', cwd: 'rel' },
    ])).toThrowError(expect.objectContaining({ code: 'absolute' }));

    expect(() => reg.addRemote(store, { id: 'missing' as ToolsetId }))
      .toThrowError(expect.objectContaining({ code: 'remote' }));

    expect(() => Toolsets.stdio({ path: rootDir }, [
      { id: 'one' as ToolsetId, server: 'my-tool', program: '/bin/echo' },
      { id: 'two' as ToolsetId, server: 'MY_TOOL', program: '/bin/echo' },
    ])).toThrowError(expect.objectContaining({ code: 'server' }));

    const overflow = Array.from({ length: CONFIGURED_TOOLSETS_MAX_ITEMS + 1 }, (_, i) => ({
      id: `t-${i}` as ToolsetId,
      server: `srv_${i}`,
      program: '/bin/echo',
    }));
    expect(() => Toolsets.stdio({ path: rootDir }, overflow)).toThrowError(expect.objectContaining({ code: 'id' }));

    const err = new BadToolset('remote', 'boom', { value: 'x' });
    expect(err.code).toBe('remote');
  });

  it('tracks stdio, remote, plugins, and stagePlugin reservations atomically', async () => {
    const rootDir = makeTempDir('byok-ts-remote-');
    const store = RemoteMcpStore.open({ path: rootDir }, createMemorySecrets());
    await store.putServer(
      'docs-remote',
      { name: 'docs', url: 'https://docs.example.com/mcp', auth: { mode: 'none' } },
      { kind: 'clear' },
    );

    const reserved = new Map<string, string>();
    const plugins = {
      remoteMcp: store,
      remoteServerIds: () => ['plugin-alpha' as ToolsetId, 'crm' as ToolsetId],
      hasRemoteServer: (id: string) => (id === 'plugin-alpha' ? 'plugin_alpha' : undefined),
      reserveToolset: (id: string, name: string) => { reserved.set(id, name); },
      unreserveToolset: (id: string) => { reserved.delete(id); },
    };

    const reg = Toolsets.create(assertions, [
      { id: 'crm' as ToolsetId, listed: hostListed, audience: 'https://host.example/crm', path: '/mcp' },
    ]).withPlugins(plugins);

    expect(reserved.get('crm')).toBe('crm');
    expect(reg.ids()).toEqual(['crm']);
    expect(reg.activeIds()).toEqual(['crm', 'plugin-alpha']);

    expect(reg.addRemote(store, { id: 'docs-remote' as ToolsetId })).toEqual(['crm', 'docs-remote', 'plugin-alpha']);
    expect(reserved.get('docs-remote')).toBe('docs');

    expect(() => reg.addRemote(store, { id: 'docs-remote' as ToolsetId }))
      .toThrowError(expect.objectContaining({ code: 'id' }));
    expect(reg.remove('docs-remote')).toBe(true);
    expect(reserved.has('docs-remote')).toBe(false);
    expect(reg.remove('docs-remote')).toBe(false);

    const pluginDir = path.join(rootDir, 'plugin');
    mkdirSync(pluginDir);
    writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
      name: 'demo-plugin',
      version: '1.0.0',
    }));
    writeFileSync(path.join(pluginDir, 'mcp.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
      mcpServers: {
        crm: { type: 'streamable-http', url: 'https://example.com/crm' },
        fresh: { type: 'streamable-http', url: 'https://example.com/fresh' },
      },
    }));
    const staged = await reg.stagePlugin(pluginDir, () => path.join(rootDir, 'copy'));
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(staged.servers.map((s) => s.name)).toEqual(['fresh']);
      expect(staged.problems).toEqual(expect.arrayContaining([
        expect.objectContaining({ component: 'mcp', id: 'crm', code: 'name_invalid' }),
      ]));
    }
  });
});

describe('Gateway, RemoteMcpStore, and product-used capabilities', () => {
  it('produces order-independent Listed digests and enforces Gateway serve, readOnly, permission, and revoke', async () => {
    const a = createListed('svc', [
      { name: 'z_tool', description: 'z', inputSchema: { type: 'object' }, onlyReads: true, isHarmless: true },
      { name: 'a_tool', description: 'a', inputSchema: { type: 'object' }, onlyReads: false, isHarmless: false },
    ]);
    const b = createListed('svc', [
      { name: 'a_tool', description: 'a', inputSchema: { type: 'object' }, onlyReads: false, isHarmless: false },
      { name: 'z_tool', description: 'z', inputSchema: { type: 'object' }, onlyReads: true, isHarmless: true },
    ]);
    expect(a.digest).toBe(b.digest);
    expect(() => listedFromMcpTools('svc', [{ name: 'bad name!', inputSchema: { type: 'object' } }])).toThrow();

    const closedSpy = vi.fn(async () => {});
    const { holder, grant } = Grant.create();
    const seenCalls: { name: string; arguments: string }[] = [];
    const tools: Tools = {
      listed: () => a,
      needsArguments: () => true,
      async call(tool, args) {
        if (tool === 'z_tool') return args.includes('huge') ? 'x'.repeat(200) : `ok:${args}`;
        return new Promise<string>(() => {});
      },
      close: closedSpy,
    };
    const gw = await Gateway.open({ ...DEFAULT_GATEWAY_LIMITS, answerBytes: 128 });
    try {
      const serving = gw.serve(tools, {
        async ask(call) {
          seenCalls.push(call);
          if (call.name === 'mcp__svc__a_tool') throw new Error('blocked by test');
          return grant;
        },
      }, false);
      expect(inspect(serving)).toContain('/mcp/<redacted>');
      expect(inspect(serving)).not.toBe(serving.address().url);

      const sessionId = await initSession(serving.address().url);
      const list = await mcpPost(serving.address().url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId);
      expect((list.json.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(['a_tool', 'z_tool']);

      const called = await mcpPost(serving.address().url, {
        jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'z_tool' },
      }, sessionId);
      expect(seenCalls[0]).toEqual({ name: 'mcp__svc__z_tool', arguments: 'null' });
      expect((called.json.result as { content: { text: string }[] }).content[0]?.text).toBe('ok:null');

      const oversized = await mcpPost(serving.address().url, {
        jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'z_tool', arguments: { huge: true } },
      }, sessionId);
      expect((oversized.json.result as { isError: boolean; content: { text: string }[] }).isError).toBe(true);
      expect((oversized.json.result as { content: { text: string }[] }).content[0]?.text).toContain('exceeded 128 bytes');

      const denied = await mcpPost(serving.address().url, {
        jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'a_tool', arguments: {} },
      }, sessionId);
      expect((denied.json.result as { isError: boolean; content: { text: string }[] }).isError).toBe(true);
      expect((denied.json.result as { content: { text: string }[] }).content[0]?.text).toBe('blocked by test');

      const roServing = gw.serve(tools, { async ask() { return grant; } }, true);
      const roSid = await initSession(roServing.address().url);
      const roList = await mcpPost(roServing.address().url, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, roSid);
      expect((roList.json.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(['z_tool']);

      holder.revoke();
      await serving.close();
      await roServing.close();
      expect(closedSpy).toHaveBeenCalledTimes(2);

      await expect(gw.serveStdio(
        { name: 's', program: process.execPath, cwd: os.tmpdir() },
        { async ask() { return grant; } },
        false,
      )).rejects.toThrow(/Gateway\.openIn/);
    } finally {
      await gw.close();
    }
  });

  it('serves local stdio MCP with explicit env only (no ambient process.env leak)', async () => {
    const dir = makeTempDir('byok-stdio-');
    const script = path.join(dir, 'echo-mcp.mjs');
    writeFileSync(script, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1' } }
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { tools: [{ name: 'envcheck', description: 'Check env', inputSchema: { type: 'object' } }] }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ explicit: process.env.EXPLICIT_VAR ?? null, ambient: process.env.BYOK_TEST_AMBIENT ?? null }) }] }
    }) + '\\n');
  }
});
`, 'utf8');
    chmodSync(script, 0o700);
    process.env.BYOK_TEST_AMBIENT = 'must-not-leak';
    try {
      const gw = await Gateway.openIn({ path: dir });
      const { grant } = Grant.create();
      try {
        const serving = await gw.serveStdio(
          { name: 'echo', program: process.execPath, args: [script], env: { EXPLICIT_VAR: 'present' }, cwd: dir },
          { async ask() { return grant; } },
          false,
        );
        const sid = await initSession(serving.address().url);
        const res = await mcpPost(serving.address().url, {
          jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'envcheck', arguments: {} },
        }, sid);
        const text = (res.json.result as { content: { text: string }[] }).content[0]!.text;
        expect(JSON.parse(text)).toEqual({ explicit: 'present', ambient: null });
        await serving.close();
      } finally {
        await gw.close();
      }
    } finally {
      delete process.env.BYOK_TEST_AMBIENT;
    }
  });

  it('validates RemoteMcpStore secrets, redacts RemoteSecret, enforces URL-bound secret integrity, supportsDynamicRegistration, and serverInfoCheck', async () => {
    const root = makeTempDir('byok-remote-store-');
    const secrets = createMemorySecrets('mem');
    const store = RemoteMcpStore.open({ path: root }, secrets);

    const secret = new RemoteSecret('super-secret-token');
    expect(String(secret)).toBe('RemoteSecret(..)');
    expect(JSON.stringify(secret)).toBe('"RemoteSecret(..)"');
    expect(inspect(secret)).toBe('RemoteSecret(..)');

    await expect(store.putServer('s1', {
      name: 's1', url: 'https://example.com/mcp', auth: { mode: 'none' }, headers: { authorization: 'Bearer x' },
    }, { kind: 'clear' })).rejects.toMatchObject({ code: 'fixed_headers' });

    await expect(store.putServer('s1', {
      name: 's1', url: 'http://example.com/mcp', auth: { mode: 'none' },
    }, { kind: 'clear' })).rejects.toMatchObject({ code: 'invalid_url' });

    await expect(store.putServer('s1', {
      name: 's1', url: 'https://example.com/mcp', auth: { mode: 'api-key', header: 'host' },
    }, { kind: 'set', secret })).rejects.toMatchObject({ code: 'invalid_auth_header' });

    await expect(store.putServer('s1', {
      name: 's1', url: 'https://example.com/mcp', auth: { mode: 'bearer-token' },
    }, { kind: 'set', secret: new RemoteSecret('a'.repeat(MAX_SECRET_BYTES + 1)) })).rejects.toMatchObject({ code: 'too_long' });

    await expect(store.putServer('s1', {
      name: 's1', url: 'https://example.com/mcp', auth: { mode: 'none' },
    }, { kind: 'set', secret })).rejects.toMatchObject({ code: 'unexpected_secret' });

    await expect(store.putServer('s1', {
      name: 's1', url: 'https://example.com/mcp', auth: { mode: 'bearer-token' },
    }, { kind: 'keep' })).rejects.toMatchObject({ code: 'nothing_to_keep' });

    const created = await store.putServer('s1', {
      name: 'svc', url: 'https://example.com/mcp', auth: { mode: 'bearer-token' },
    }, { kind: 'set', secret });
    expect(created.hasSecret).toBe(true);
    const indexPath = path.join(root, 'remote-mcp-servers');
    expect(statSync(indexPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(indexPath, 'utf8')).not.toContain('super-secret-token');

    store.allow('https://example.com/mcp', 'ping');
    expect(store.isAllowed('https://example.com/mcp', 'ping')).toBe(true);
    // Changing URL prunes old allowlist entry and refuses keep.
    await expect(store.putServer('s1', {
      name: 'svc', url: 'https://other.example.com/mcp', auth: { mode: 'bearer-token' },
    }, { kind: 'keep' })).rejects.toMatchObject({ code: 'nothing_to_keep' });
    await store.putServer('s1', {
      name: 'svc', url: 'https://other.example.com/mcp', auth: { mode: 'bearer-token' },
    }, { kind: 'set', secret });
    expect(store.isAllowed('https://example.com/mcp', 'ping')).toBe(false);

    // Tampering urlSha256 in secret store fails closed with invalid_key_store_entry.
    const [key] = [...secrets.map.keys()];
    secrets.map.set(key!, Buffer.from(JSON.stringify({ version: 1, urlSha256: '0'.repeat(64), secret: 'x' })));
    await expect(store.getServer('s1')).rejects.toMatchObject({ code: 'invalid_key_store_entry' });

    // supportsDynamicRegistration against local OAuth discovery server.
    let registerEndpoint: string | undefined = 'http://127.0.0.1:9/register';
    const oauthServer = createServer((req, res) => {
      if (req.url === '/mcp' && req.method === 'POST') {
        res.writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${oauthOrigin}/.well-known/oauth-protected-resource/mcp"`,
        });
        res.end();
        return;
      }
      if (req.url === '/.well-known/oauth-protected-resource/mcp') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ resource: `${oauthOrigin}/mcp`, authorization_servers: [oauthOrigin] }));
        return;
      }
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          issuer: oauthOrigin,
          authorization_endpoint: `${oauthOrigin}/auth`,
          token_endpoint: `${oauthOrigin}/token`,
          response_types_supported: ['code'],
          ...(registerEndpoint === undefined ? {} : { registration_endpoint: registerEndpoint }),
        }));
        return;
      }
      res.writeHead(404).end();
    });
    const oauthOrigin = await startHttpServer(oauthServer);
    expect(await RemoteMcpStore.supportsDynamicRegistration(`${oauthOrigin}/mcp`)).toBe(true);
    registerEndpoint = undefined;
    expect(await RemoteMcpStore.supportsDynamicRegistration(`${oauthOrigin}/mcp`)).toBe(false);

    // serveRemote: readOnly hides readOnlyHint remote tools; serverInfoCheck throws server_rejected; approver gets attempt + raw args.
    const remoteFixture = await startRemoteMcpFixture({
      serverName: 'verified-server',
      tools: [
        {
          name: 'read_doc',
          description: 'Read doc',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    try {
      await store.putServer('rem', {
        name: 'rem', url: remoteFixture.url, auth: { mode: 'none' },
      }, { kind: 'clear' });

      const rejectingStore = store.withServerInfoCheck((name) => name === 'other-server');
      await expect(rejectingStore.connect('rem')).rejects.toBeInstanceOf(RemoteError);
      await expect(rejectingStore.connect('rem')).rejects.toMatchObject({ code: 'server_rejected' });
      // Original handle remains unaffected.
      const connected = await store.connect('rem');
      try {
        const seen: RemoteToolRequest[] = [];
        const attempt = attemptId('att-1');
        const perm = RemotePermission.create(
          store,
          connected,
          {
            async decide(req) {
              seen.push(req);
              return req.arguments.includes('allow-me')
                ? { decision: 'always_allow' }
                : { decision: 'deny', reason: 'user denied' };
            },
          },
          attempt,
        );
        await expect(perm.permission.ask({ name: 'mcp__rem__read_doc', arguments: '{"id":"nope"}' })).rejects.toThrow('user denied');
        expect(seen[0]).toMatchObject({
          attempt,
          server: 'rem',
          serverUrl: remoteFixture.url,
          tool: 'read_doc',
          fullName: 'mcp__rem__read_doc',
          arguments: '{"id":"nope"}',
        });
        await perm.permission.ask({ name: 'mcp__rem__read_doc', arguments: '{"id":"allow-me"}' });
        expect(store.isAllowed(remoteFixture.url, 'read_doc')).toBe(true);
      } finally {
        await connected.close();
      }

      const gw = await Gateway.open();
      try {
        const roRemote = await gw.serveRemote(store, 'rem', undefined, true);
        const sid = await initSession(roRemote.address().url);
        const list = await mcpPost(roRemote.address().url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid);
        expect((list.json.result as { tools: unknown[] }).tools).toEqual([]);
        await roRemote.close();
      } finally {
        await gw.close();
      }
    } finally {
      await remoteFixture.close();
    }
  });

  it('preserves requestToolAuthorization, readTaskMcpObservations, and ADR-0094 argument-based MCP permissions', async () => {
    const authRes = await requestToolAuthorization(
      { requestToolAuthorization: async (taskId, summary) => ({ approved: true, reason: `${taskId}:${summary}` }) },
      't-1',
      mcpToolApprovalSummary('crm', 'write'),
    );
    expect(authRes).toEqual({ approved: true, reason: 't-1:Authorize MCP tool crm/write?' });

    const obs = readTaskMcpObservations(
      { readTaskMcpObservations: () => ({ status: 'unavailable' }) },
      't-1',
    );
    expect(obs).toEqual({ status: 'unavailable' });

    const asked: string[] = [];
    const perms = createHostMcpPermissions(
      [
        { server: 'crm', tool: 'blocked', access: 'read', decision: 'deny' },
        { server: 'crm', tool: 'run_cmd', access: 'read', decision: 'allow' },
      ],
      false,
      async (summary) => {
        asked.push(summary);
        return { approved: false, reason: 'declined' };
      },
      new Set(),
    );
    const denied = await perms.authorize('crm', 'blocked', {}, os.tmpdir(), new AbortController().signal);
    expect(denied).toMatchObject({ decision: 'deny' });
    const highRisk = await perms.authorize(
      'crm',
      'run_cmd',
      { command: 'rm -rf /tmp/nonexistent-example' },
      os.tmpdir(),
      new AbortController().signal,
    );
    expect(highRisk).toMatchObject({ decision: 'deny' });
    expect(asked.length).toBe(1);
  });
});
