import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import type { OwnedTreeJob } from '@byok-sdk/client/adapters';
import { TASK_ASSERTION_SCHEMA_ID, taskAssertionSigningInput, type TaskAssertionClaims } from '@byok-sdk/core';
import { createEnvelope, PROTOCOL_VERSION, type Envelope, type ToolsetId } from '@byok-sdk/protocol';
import { createByokServer, type ByokServer } from '@byok-sdk/server';
import {
  BROWSER_TOOLSET_ID, DESKTOP_TOOLSET_ID, EFFECTS_BROWSER_ROUTE,
  EFFECTS_DESKTOP_ROUTE, EFFECTS_TOOLSET_AUDIENCE,
} from '../../effects/protocol.ts';
import { browserRuntimePaths, SHARED_BROWSER_SESSION, ensurePrivateDir } from '../../effects/private-dir.ts';
import { fakeBrowserCdp, fakeBrowserViewer } from '../browser/fake-cdp.test-support.ts';
import type { HostContext } from '../domains.ts';
import { EFFECT_SHOTS_PER_BOT, HostStore } from '../store/store.ts';
import { cleanupBrowserSession } from './browser-cleanup.ts';
import { installTools, offlineFetch } from './fake-tools.ts';
import { createEffectsDomain } from './domain.ts';
import { effectsMcpToolRules, effectsReservedToolsets } from './mcp-endpoint.ts';
import { UNTRUSTED_NOTICE } from './report.ts';
import { RunnerProcess, runnerEnvironment } from './runner-process.ts';
import { EffectsService, effectsLayout, type EffectsBinding, type EffectsServiceOptions } from './service.ts';
import { DESKTOP_QUEUE_REASON, EffectSessions } from './sessions.ts';
import {
  DEFAULT_EFFECTS_SETTINGS, effectsSettingsFile, effectsSettingsStore, EffectsSettingsDamagedError,
} from './settings.ts';
import { EffectsTools, type BrowserTools, type DesktopTools, type InstalledTools } from './tools.ts';
import type { EffectsSettings } from './types.ts';

const FAKE_RUNNER = fileURLToPath(new URL('./fake-runner.mjs', import.meta.url));
const SERVER_URL = 'http://127.0.0.1:43123';
const PRODUCT_ID = 'desktop-bot-app';
const SETTINGS = DEFAULT_EFFECTS_SETTINGS;
const FAKE_CHROME = '/opt/chrome/chrome';

async function configuredTools(root: string, agentBrowser?: string) {
  const installed = await installTools(root, agentBrowser);
  const tools = new EffectsTools({ root: path.join(root, 'tools'), changed: () => {}, fetch: offlineFetch });
  return { installed, tools };
}

interface AuthRequest {
  readonly taskId: string;
  readonly summary: string;
  readonly signal: AbortSignal | undefined;
}

interface Fixture {
  root: string;
  runtimeRoot: string | undefined;
  log: string;
  store: HostStore;
  service: EffectsService;
  installed: InstalledTools;
  authRequests: AuthRequest[];
  authHandler: (req: AuthRequest) => Promise<{ approved: boolean; reason?: string }>;
  skipClose?: boolean;
}

let fixtures: Fixture[] = [];
const extraPids: number[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of fixtures) {
    if (!f.skipClose) await f.service.close();
    f.store.close();
    if (f.runtimeRoot) await rm(f.runtimeRoot, { recursive: true, force: true });
    await rm(f.root, { recursive: true, force: true });
  }
  fixtures = [];
  for (const pid of extraPids.splice(0)) {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  for (const dir of extraDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function fakeBinding(
  store: HostStore,
  onAuth: (req: AuthRequest) => Promise<{ approved: boolean; reason?: string }>,
  route?: { readonly server: ByokServer; readonly deviceId: string },
): EffectsBinding {
  return {
    store,
    server: route?.server ?? {} as ByokServer,
    serverUrl: SERVER_URL,
    daemon: {
      status: () => ({ deviceId: route?.deviceId }) as never,
      requestToolAuthorization: (taskId, summary, signal) => onAuth({ taskId, summary, signal }),
    },
  };
}

async function pairEffectsDevice(server: ByokServer) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { code: pairingCode } = await server.pairing.createPairingCode({ productId: PRODUCT_ID });
  const pairing = await server.hono.request('/byok/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode, deviceName: 'effects-test', devicePublicKey: publicKey.export({ format: 'jwk' }).x, expectedDeviceDigest: null }),
  });
  expect(pairing.status).toBe(200);
  const { deviceId, accessToken } = await pairing.json() as { deviceId: string; accessToken: string };
  const agentRef = { agentId: 'writer', profileRevision: 'rev-1' };
  const send = async (envelope: Envelope) => {
    const response = await server.hono.request('/byok/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ messages: [envelope] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accepted: 1 });
  };
  await send(createEnvelope('conn.hello', {
    deviceId, productId: PRODUCT_ID, protocolVersions: [PROTOCOL_VERSION],
    capabilities: ['agent-home-contract', 'agent-home-readers', 'toolset-selection'],
    harnesses: [{ id: 'pi', capabilities: {
      steer: false, resume: true, approvalInteractive: false, selectionModes: ['device-default'], effort: false,
    } }],
  }));

  const startTask = async (taskId: string, homeAccess?: 'memory-reader') => {
    await server.dispatch({ taskId, deviceId, agentRef, instruction: 'effects test', target: { lane: 'auto' },
      sessionRef: `session-${taskId}`, ...(homeAccess === undefined ? {} : { homeAccess }) });
    await send(createEnvelope('task.claim', { deviceId, agentRef, executor: { id: 'pi' } }, { taskId }));
    await send(createEnvelope('task.started', {}, { taskId }));
  };
  const assertion = (taskId: string, toolsetId: ToolsetId) => {
    const now = Date.now();
    const claims: TaskAssertionClaims = {
      version: 1,
      issuer: new URL(SERVER_URL).origin,
      productId: PRODUCT_ID,
      deviceId,
      audience: EFFECTS_TOOLSET_AUDIENCE,
      jti: randomBytes(16).toString('base64url'),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      taskId, agentRef, toolsetId,
    };
    return {
      schema: TASK_ASSERTION_SCHEMA_ID,
      algorithm: 'ed25519',
      protected: claims,
      signature: sign(null, taskAssertionSigningInput(claims), privateKey).toString('base64url'),
    };
  };
  return { deviceId, startTask, assertion };
}

async function open(modes: string[] = [], options: Partial<EffectsServiceOptions> = {}, route?: Parameters<typeof fakeBinding>[2], agentBrowser?: string, askPerson?: EffectsBinding['askPerson']): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-'));
  const { installed, tools } = await configuredTools(root, agentBrowser);
  const log = path.join(root, 'runner.log');
  await writeFile(log, '');
  const store = HostStore.open(':memory:');
  const runtimeBase = options.runtimeBase ?? root;
  const layout = effectsLayout(root, runtimeBase, options.sessions?.platform);
  const authRequests: AuthRequest[] = [];
  const fixture = {
    root,
    runtimeRoot: layout.runtimeRoot,
    log,
    store,
    authRequests,
    installed,
    authHandler: async () => ({ approved: true }),
  } as unknown as Fixture;
  const service = new EffectsService({
    hostStorageRoot: root,
    runner: { command: process.execPath, args: [FAKE_RUNNER, log, ...modes] },
    store: effectsSettingsStore(effectsSettingsFile(root)),
    settings: SETTINGS,
    changed: () => {},
    tools,
    runtimeBase,
    connectBrowser: async () => fakeBrowserCdp(),
    openBrowserViewer: fakeBrowserViewer().start,
    ...options,
    sessions: { idleMs: 60_000, abortGraceMs: 200, closeGraceMs: 1_000, cleanupGraceMs: 2_000, ...options.sessions },
  });
  await service.bind({
    ...fakeBinding(store, async req => {
      fixture.authRequests.push(req);
      return fixture.authHandler(req);
    }, route),
    ...(askPerson ? { askPerson } : {}),
  }, []);
  fixture.service = service;
  fixtures.push(fixture);
  return fixture;
}

function callBrowser(
  f: Fixture,
  botId: string,
  tool: string,
  args: Record<string, unknown> = {},
  extra: { taskId?: string; turnId?: string; threadId?: string; signal?: AbortSignal } = {},
) {
  return f.service.callTool({
    kind: 'browser',
    taskId: extra.taskId ?? `task-${botId}`,
    botId,
    turnId: extra.turnId ?? `turn-${botId}`,
    threadId: extra.threadId ?? `thread-${botId}`,
    tool,
    arguments: args,
    signal: extra.signal ?? new AbortController().signal,
  });
}

function callDesktop(
  f: Fixture,
  botId: string,
  tool: string,
  args: Record<string, unknown> = {},
  extra: { taskId?: string; turnId?: string; threadId?: string; signal?: AbortSignal } = {},
) {
  return f.service.callTool({
    kind: 'desktop',
    taskId: extra.taskId ?? `task-${botId}`,
    botId,
    turnId: extra.turnId ?? `turn-${botId}`,
    threadId: extra.threadId ?? `thread-${botId}`,
    tool,
    arguments: args,
    signal: extra.signal ?? new AbortController().signal,
  });
}

async function events(f: Fixture): Promise<Array<Record<string, unknown> & { pid: number; event: string; at: number }>> {
  return (await readFile(f.log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
}

/** A killed process that nobody reaped yet is a zombie: dead for this purpose. */
const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'linux') return true;
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};

it('defaults both switches on, persists grants while turning a backend off, and rejects damaged settings', async () => {
  const settings: EffectsSettings = {
    ...SETTINGS,
    grants: { writer: { sites: ['https://example.com'], apps: ['TextEdit'] } },
  };
  const f = await open([], { settings });
  const file = effectsSettingsFile(f.root);
  const store = effectsSettingsStore(file);
  expect(await store.read()).toEqual(SETTINGS);
  expect((await callBrowser(f, 'writer', 'agent_browser_get_url')).ok).toBe(true);

  const disabled = { ...settings, browser: false };
  expect(await f.service.setEnabled({ backend: 'browser', enabled: false })).toMatchObject({
    settings: disabled, tools: { browser: 'off', desktop: 'ready' }, browserSessions: {},
  });
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ schemaVersion: 1, ...disabled });
  expect(await store.read()).toEqual(disabled);
  expect(await callBrowser(f, 'writer', 'agent_browser_get_url')).toMatchObject({ ok: false, code: 'effects_not_configured' });
  expect((await f.service.setEnabled({ backend: 'browser', enabled: true })).tools.browser).toBe('ready');

  for (const malformed of [
    { schemaVersion: 1, browser: { agentBrowser: '/x' }, desktop: true },
    { schemaVersion: 1, browser: true, desktop: true, grants: { writer: { sites: ['https://example.com/path'] } } },
  ]) {
    await writeFile(file, JSON.stringify(malformed));
    await expect(store.read()).rejects.toBeInstanceOf(EffectsSettingsDamagedError);
  }
});

class ManualTools extends EffectsTools {
  #finished = false;
  #release = () => {};
  readonly #gate = new Promise<void>(resolve => { this.#release = resolve; });

  finish(): void {
    this.#finished = true;
    this.#release();
  }

  override installed(kind: 'browser'): BrowserTools | undefined;
  override installed(kind: 'desktop'): DesktopTools | undefined;
  override installed(kind: 'browser' | 'desktop'): BrowserTools | DesktopTools | undefined {
    return kind === 'desktop' ? super.installed('desktop') : this.#finished ? super.installed('browser') : undefined;
  }

  override ensure(kind: 'browser'): Promise<BrowserTools>;
  override ensure(kind: 'desktop'): Promise<DesktopTools>;
  override async ensure(kind: 'browser' | 'desktop'): Promise<BrowserTools | DesktopTools> {
    if (kind === 'desktop') return super.ensure('desktop');
    await this.#gate;
    return super.ensure('browser');
  }
}

it('refuses a tool call waiting on installation when switched off, even after switching back on', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-pending-'));
  extraDirs.push(root);
  await installTools(root);
  const tools = new ManualTools({ root: path.join(root, 'tools'), changed: () => {}, fetch: offlineFetch });
  const f = await open([], { tools });
  const call = callBrowser(f, 'writer', 'agent_browser_get_url');
  await f.service.setEnabled({ backend: 'browser', enabled: false });
  await f.service.setEnabled({ backend: 'browser', enabled: true });
  tools.finish();
  expect(await call).toMatchObject({ ok: false, code: 'effects_not_configured' });
  expect(await events(f)).toEqual([]);
  expect((await callBrowser(f, 'writer', 'agent_browser_get_url')).ok).toBe(true);
});

it('registers assertion-enabled toolsets and keeps approval prompts in the runner', () => {
  const reserved = effectsReservedToolsets({ command: '/app/host', args: ['byok-effects-runner'] }, SERVER_URL);
  expect(Object.keys(reserved).sort()).toEqual([BROWSER_TOOLSET_ID, DESKTOP_TOOLSET_ID]);
  // A user's own codex server under a vendor name must not share a task server's name, or codex refuses the start.
  const taskServers = Object.values(reserved).flatMap(toolset => Object.keys(toolset.mcpServers));
  expect(taskServers.filter(name => ['agent-browser', 'agent-desktop', 'cua-driver'].includes(name))).toEqual([]);
  expect(reserved[BROWSER_TOOLSET_ID]).toEqual({
    exposure: 'direct',
    mcpServers: {
      [BROWSER_TOOLSET_ID]: {
        command: '/app/host',
        args: ['byok-effects-runner', 'mcp', 'browser', SERVER_URL],
        taskContext: true,
      },
    },
  });
  expect(reserved[DESKTOP_TOOLSET_ID]).toEqual({
    exposure: 'direct',
    mcpServers: {
      [DESKTOP_TOOLSET_ID]: {
        command: '/app/host',
        args: ['byok-effects-runner', 'mcp', 'desktop', SERVER_URL],
        taskContext: true,
      },
    },
  });

  const rules = effectsMcpToolRules({
    [`${BROWSER_TOOLSET_ID}/agent_browser_click`]: 'ask',
    [`${DESKTOP_TOOLSET_ID}/kill_app`]: 'allow',
    [`${DESKTOP_TOOLSET_ID}/drag`]: 'deny',
  });
  const byKey = new Map(rules.map(rule => [`${rule.server}/${rule.tool}`, rule]));
  expect(byKey.get(`${BROWSER_TOOLSET_ID}/agent_browser_snapshot`)).toMatchObject({ access: 'read', decision: 'allow' });
  expect(byKey.get(`${BROWSER_TOOLSET_ID}/agent_browser_open`)).toMatchObject({ access: 'write', decision: 'allow' });
  expect(byKey.get(`${BROWSER_TOOLSET_ID}/agent_browser_click`)).toMatchObject({ access: 'write', decision: 'ask' });
  expect(byKey.get(`${DESKTOP_TOOLSET_ID}/list_windows`)).toMatchObject({ access: 'read', decision: 'allow' });
  expect(byKey.get(`${DESKTOP_TOOLSET_ID}/click`)).toMatchObject({ access: 'write', decision: 'allow' });
  expect(byKey.get(`${DESKTOP_TOOLSET_ID}/drag`)).toMatchObject({ access: 'write', decision: 'deny' });
  expect(byKey.get(`${DESKTOP_TOOLSET_ID}/kill_app`)).toMatchObject({ access: 'write', decision: 'allow' });
  // AGPL perception tool and excluded browser tools are never exposed.
  expect(byKey.has(`${DESKTOP_TOOLSET_ID}/parse_visual_regions`)).toBe(false);
  expect(byKey.has(`${BROWSER_TOOLSET_ID}/agent_browser_eval`)).toBe(false);
  expect(byKey.has(`${BROWSER_TOOLSET_ID}/agent_browser_close`)).toBe(false);
});

it('checks signed reader assertions on the effects routes and refuses writer offers', async () => {
  const server = createByokServer({ productId: PRODUCT_ID, hostMcpTaskContext: { enabled: true } });
  try {
    const device = await pairEffectsDevice(server);
    await device.startTask('task-main');
    await device.startTask('task-reader', 'memory-reader');
    const f = await open(['shot'], {}, { server, deviceId: device.deviceId });
    const post = (route: string, body: unknown) => new Request(SERVER_URL + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const call = (route: string, taskId: string, toolset: ToolsetId, tool: string, args: object = {}) =>
      f.service.handleRoute(post(route, { assertion: device.assertion(taskId, toolset), tool, arguments: args }));

    expect(f.service.matchesRoute(post(EFFECTS_BROWSER_ROUTE, {}))).toBe(true);
    expect(f.service.matchesRoute(post(EFFECTS_DESKTOP_ROUTE, {}))).toBe(true);
    expect(f.service.matchesRoute(post('/other', {}))).toBe(false);

    const writer = await call(EFFECTS_BROWSER_ROUTE, 'task-main', BROWSER_TOOLSET_ID, 'agent_browser_get_url');
    expect(writer.status).toBe(200);
    expect(await writer.json()).toMatchObject({ ok: false, structuredContent: { code: 'task_inactive' } });
    expect(await events(f)).toEqual([]);

    const assertion = device.assertion('task-reader', BROWSER_TOOLSET_ID);
    const request = { assertion, tool: 'agent_browser_open', arguments: { url: 'https://example.com/' } };
    const forged = await f.service.handleRoute(post(EFFECTS_BROWSER_ROUTE, {
      ...request, assertion: { ...assertion, signature: Buffer.alloc(64).toString('base64url') },
    }));
    expect(forged.status).toBe(401);
    expect(await forged.json()).toEqual({ error: 'unauthorized' });

    const reader = await f.service.handleRoute(post(EFFECTS_BROWSER_ROUTE, request));
    expect(reader.status).toBe(200);
    const payload = await reader.json() as { ok: boolean; text: string };
    expect(payload.ok).toBe(true);
    expect(payload.text).toContain(UNTRUSTED_NOTICE);
    expect(JSON.stringify(payload)).not.toMatch(/iVBOR/);
    expect(f.service.threadPreviews('task-reader')).toMatchObject([{ botId: 'writer' }]);

    const replay = await f.service.handleRoute(post(EFFECTS_BROWSER_ROUTE, request));
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: 'unauthorized' });

    const override = await call(EFFECTS_BROWSER_ROUTE, 'task-reader', BROWSER_TOOLSET_ID, 'agent_browser_open', {
      url: 'https://example.com/', session: 'other-bot', profile: '/tmp/stolen',
    });
    expect(await override.json()).toMatchObject({ ok: false, code: 'invalid_arguments' });
    const excluded = await call(EFFECTS_DESKTOP_ROUTE, 'task-reader', DESKTOP_TOOLSET_ID, 'parse_visual_regions');
    expect(await excluded.json()).toMatchObject({ ok: false, code: 'invalid_arguments' });

    await server.tasks.cancel('task-reader');
    const cancelled = await call(EFFECTS_BROWSER_ROUTE, 'task-reader', BROWSER_TOOLSET_ID, 'agent_browser_get_url');
    expect(await cancelled.json()).toMatchObject({ ok: false, structuredContent: { code: 'task_inactive' } });
  } finally {
    await server.close();
  }
});

it('binds the shared browser session and profile, marks external data untrusted, records Preview shots, and handles store errors gracefully', async () => {
  const f = await open(['shot']);
  const first = await callBrowser(f, 'writer', 'agent_browser_open', { url: 'https://example.com/' }, { turnId: 't1', threadId: 'th-1' });
  expect(first).toMatchObject({
    ok: true,
    structuredContent: {
      untrusted: true,
      notice: UNTRUSTED_NOTICE,
      target: 'https://example.com',
      shotId: expect.any(String),
    },
  });
  expect(JSON.stringify(first)).not.toMatch(/iVBOR/);
  const shotId = first.structuredContent.shotId as string;
  expect(f.service.shot(shotId)).toMatchObject({ width: 2, height: 1, png: expect.stringMatching(/^iVBORw0KGgo/) });
  expect(f.service.threadPreviews('th-1')).toMatchObject([{
    kind: 'browser', botId: 'writer', threadId: 'th-1', turnId: 't1', tool: 'agent_browser_open',
    target: 'https://example.com', ok: true, shot: shotId,
  }]);
  expect(f.service.view().threadPreviews['th-1']).toHaveLength(1);

  const layout = effectsLayout(f.root, f.root);
  expect((await events(f)).find(event => event.event === 'open')!.config).toEqual({
    backend: 'agent-browser',
    executable: f.installed.browser.agentBrowser,
    chromeExecutable: f.installed.browser.chrome,
    session: SHARED_BROWSER_SESSION,
    profileDir: layout.profileDir,
    stateDir: layout.browserStateDir,
    runtimeDir: layout.browserRuntimeDir,
  });
  expect((await stat(layout.profileDir)).isDirectory()).toBe(true);

  // Screenshot store failure still returns the call result with previewUnavailable: true and no shotId.
  const recordShots = vi.spyOn(f.store, 'recordShots').mockImplementation(() => { throw new Error('disk full'); });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const second = await callBrowser(f, 'writer', 'agent_browser_snapshot', {}, { turnId: 't2', threadId: 'th-1' });
  expect(recordShots).toHaveBeenCalledTimes(1);
  expect(second).toMatchObject({
    ok: true,
    structuredContent: { untrusted: true, previewUnavailable: true },
  });
  expect(second.structuredContent.shotId).toBeUndefined();
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not be stored'), expect.any(Error));
});

it('asks once for a per-Bot browser site grant, persists it to effects.json, asks every time for high-risk actions, and blocks backend on deny', async () => {
  const f = await open(['ask-site']);
  // 1) First write on https://example.com asks once and persists grant for `writer`.
  const openRes = await callBrowser(f, 'writer', 'agent_browser_open', { url: 'https://example.com/cart' }, { taskId: 'task-w1' });
  expect(openRes.ok).toBe(true);
  expect(f.authRequests).toHaveLength(1);
  expect(f.authRequests[0]).toMatchObject({ taskId: 'task-w1', summary: expect.stringContaining('https://example.com') });
  expect(f.service.grantsForBot('writer')).toEqual({ sites: ['https://example.com'], apps: [] });
  expect(await effectsSettingsStore(effectsSettingsFile(f.root)).read()).toMatchObject({
    grants: { writer: { sites: ['https://example.com'] } },
  });

  // 2) Second routine write on the same origin passes without asking again.
  const clickRes = await callBrowser(f, 'writer', 'agent_browser_click', { selector: '@e1' }, { taskId: 'task-w2' });
  expect(clickRes.ok).toBe(true);
  expect(f.authRequests).toHaveLength(1);

  // 3) Another Bot (`critic`) on the same origin still asks once (grants are per-Bot).
  const criticRes = await callBrowser(f, 'critic', 'agent_browser_open', { url: 'https://example.com/' }, { taskId: 'task-c1' });
  expect(criticRes.ok).toBe(true);
  expect(f.authRequests).toHaveLength(2);
  expect(f.authRequests[1]!.taskId).toBe('task-c1');

  // 4) High-risk action asks every time; when denied, backend is never called.
  const payOk = await callBrowser(f, 'writer', 'agent_browser_click', { selector: '@pay' }, { taskId: 'task-w3' });
  expect(payOk.ok).toBe(true);
  expect(f.authRequests).toHaveLength(3);

  f.authHandler = async () => ({ approved: false, reason: 'Owner declined payment' });
  const payDenied = await callBrowser(f, 'writer', 'agent_browser_click', { selector: '@pay' }, { taskId: 'task-w4' });
  expect(payDenied).toMatchObject({ ok: false, code: 'tool_authorization_denied' });
  expect(payDenied.text).toContain('Owner declined payment');
  expect(f.authRequests).toHaveLength(4);

  const log = await events(f);
  const backendCalls = log.filter(event => event.event === 'backend-call');
  // 3 approved browser calls ran on the backend (`writer` open, `writer` click, `critic` open, `writer` @pay approved = 4),
  // and the denied `@pay` NEVER reached `backend-call`.
  expect(backendCalls).toHaveLength(4);
  expect(backendCalls.filter(event => (event.arguments as Record<string, unknown>)?.selector === '@pay')).toHaveLength(1);
});

it('asks once for a desktop app grant naming "will act as you in <app>", asks every time for kill_app, and fails closed when auth rejects', async () => {
  const f = await open(['ask-app']);
  const first = await callDesktop(f, 'writer', 'launch_app', { name: 'TextEdit' }, { taskId: 'task-d1' });
  expect(first.ok).toBe(true);
  expect(f.authRequests).toHaveLength(1);
  expect(f.authRequests[0]!.summary).toContain('will act as you in TextEdit');
  expect(f.service.grantsForBot('writer')).toEqual({ sites: [], apps: ['TextEdit'] });

  // Routine desktop action in already-granted app passes without asking again.
  const second = await callDesktop(f, 'writer', 'click', { x: 10, y: 20 }, { taskId: 'task-d2' });
  expect(second.ok).toBe(true);
  expect(f.authRequests).toHaveLength(1);

  // High-risk `kill_app` asks every time even after app grant, and denial performs nothing.
  f.authHandler = async () => ({ approved: false, reason: 'Do not kill app' });
  const deniedKill = await callDesktop(f, 'writer', 'kill_app', { pid: 42 }, { taskId: 'task-d3' });
  expect(deniedKill).toMatchObject({ ok: false, code: 'tool_authorization_denied' });
  expect(f.authRequests).toHaveLength(2);
  expect(f.authRequests[1]!.summary).toContain('will act as you in TextEdit');

  // Authorization transport error fails closed without invoking backend.
  f.authHandler = async () => { throw new Error('approval channel closed'); };
  const unavailable = await callDesktop(f, 'critic', 'launch_app', { name: 'Notes' }, { taskId: 'task-d4' });
  expect(unavailable).toMatchObject({ ok: false, code: 'tool_authorization_denied' });
  expect(unavailable.text).toContain('Tool authorization is unavailable');

  const backendTools = (await events(f)).filter(event => event.event === 'backend-call').map(event => event.tool);
  expect(backendTools).toEqual(['launch_app', 'click']);
});

it('serializes browser calls across Bots and desktop calls Host-wide with a visible queue reason', async () => {
  const f = await open(['delay=250']);
  const a1p = callBrowser(f, 'writer', 'agent_browser_get_url', {}, { taskId: 'a1', threadId: 'th-a1' });
  const a2p = callBrowser(f, 'writer', 'agent_browser_get_url', {}, { taskId: 'a2', threadId: 'th-a2' });
  const b1p = callBrowser(f, 'critic', 'agent_browser_get_url', {}, { taskId: 'b1', threadId: 'th-b1' });
  const d1p = callDesktop(f, 'writer', 'list_apps', {}, { taskId: 'd1', threadId: 'th-d1' });
  const d2p = callDesktop(f, 'critic', 'list_windows', {}, { taskId: 'd2', threadId: 'th-d2' });

  // While d1 is executing and d2 is queued, the desktop queue reason is visible to waiting threads and Preview.
  await vi.waitFor(() => {
    expect(f.service.desktopQueueReason({ taskId: 'd2' })).toBe(DESKTOP_QUEUE_REASON);
    expect(f.service.desktopQueueReason({ threadId: 'th-d2' })).toBe(DESKTOP_QUEUE_REASON);
    expect(f.service.desktopQueueReason({ taskId: 'd1' })).toBeUndefined();
    expect(f.service.view().desktopSession?.queueReason).toBe(DESKTOP_QUEUE_REASON);
  }, { timeout: 5_000 });

  const results = await Promise.all([a1p, a2p, b1p, d1p, d2p]);
  expect(results.every(r => r.ok)).toBe(true);
  expect(f.service.desktopQueueReason()).toBeUndefined();

  const log = await events(f);
  const starts = log.filter(event => event.event === 'call-start');
  const ends = log.filter(event => event.event === 'call-end');
  const byCallId = (callId: string) => ({
    pid: starts.find(e => e.callId === callId)!.pid,
    from: starts.find(e => e.callId === callId)!.at,
    to: ends.find(e => e.callId === callId)!.at,
  });
  const browserCalls = starts.filter(e => e.tool === 'agent_browser_get_url');
  expect(new Set(browserCalls.map(event => event.pid)).size).toBe(1);
  expect(new Set(browserCalls.map(event => event.targetId)).size).toBe(3);
  const [first, second, third] = browserCalls.map(event => byCallId(event.callId as string));
  expect(second!.from).toBeGreaterThanOrEqual(first!.to);
  expect(third!.from).toBeGreaterThanOrEqual(second!.to);

  const d1Span = byCallId(starts.find(e => e.tool === 'list_apps')!.callId as string);
  const d2Span = byCallId(starts.find(e => e.tool === 'list_windows')!.callId as string);
  expect(d2Span.pid).toBe(d1Span.pid);
  expect(d2Span.from).toBeGreaterThanOrEqual(d1Span.to);
  expect(Object.keys(f.service.view().browserSessions).sort()).toEqual(['critic', 'writer']);
  expect(f.service.view().desktopSession).toMatchObject({ state: 'ready', running: null, queued: [], queueReason: null });
});

it('ends an idle desktop session and opens a fresh runner on the next call', async () => {
  const f = await open([], { sessions: { idleMs: 150, closeGraceMs: 1_000 } });
  expect((await callDesktop(f, 'writer', 'list_apps')).ok).toBe(true);
  const first = (await events(f)).find(event => event.event === 'open')!.pid;
  await vi.waitFor(() => expect(f.service.view().desktopSession).toBeNull(), { timeout: 5_000 });
  await vi.waitFor(() => expect(alive(first)).toBe(false));

  expect((await callDesktop(f, 'writer', 'list_apps')).ok).toBe(true);
  const opens = (await events(f)).filter(event => event.event === 'open').map(event => event.pid);
  expect(opens).toHaveLength(2);
  expect(opens[1]).not.toBe(first);
});

it('closes the archived Bot tab and deletes its previews and grants while keeping the shared browser', async () => {
  const f = await open(['shot', 'ask-site']);
  const res = await callBrowser(f, 'writer', 'agent_browser_open', { url: 'https://example.com/' }, { threadId: 'th-w' });
  expect(res.ok).toBe(true);
  const shot = res.structuredContent.shotId as string;
  expect((await callBrowser(f, 'critic', 'agent_browser_get_url')).ok).toBe(true);
  const profile = effectsLayout(f.root).profileDir;
  expect(f.service.grantsForBot('writer').sites).toEqual(['https://example.com']);

  await f.service.botArchived('writer');
  expect((await stat(profile)).isDirectory()).toBe(true);
  expect((await f.service.browser.view(true, false)).tabs.map(tab => tab.opener)).toEqual([
    { kind: 'bot', botId: 'critic', threadId: 'thread-critic', threadTitle: null },
  ]);
  expect(f.service.shot(shot)).toBeNull();
  expect(f.service.threadPreviews('th-w')).toEqual([]);
  expect(f.service.grantsForBot('writer')).toEqual({ sites: [], apps: [] });
  expect((await effectsSettingsStore(effectsSettingsFile(f.root)).read()).grants).toBeUndefined();
  expect((await events(f)).filter(event => event.event === 'open')).toHaveLength(1);
});

it('refuses a queued browser dispatch after the person takes over during authorization', async () => {
  const f = await open(['ask-site']);
  let approve!: (verdict: { approved: boolean }) => void;
  f.authHandler = () => new Promise(resolve => { approve = resolve; });
  const opening = callBrowser(f, 'writer', 'agent_browser_open', { url: 'https://example.com' });
  await vi.waitFor(() => expect(f.authRequests).toHaveLength(1));
  const [tab] = (await f.service.browser.view(true, false)).tabs;
  f.service.browser.setControl(tab!.id, 'user');
  approve({ approved: true });
  expect(await opening).toMatchObject({ ok: false, code: 'person_in_control' });
  expect((await events(f)).filter(event => event.event === 'backend-call')).toEqual([]);
  expect(await callBrowser(f, 'writer', 'agent_browser_get_url')).toMatchObject({ ok: false, code: 'person_in_control' });
  f.service.browser.setControl(tab!.id, 'bot');
  expect((await callBrowser(f, 'writer', 'agent_browser_get_url')).ok).toBe(true);
});

it('hands the thread page to the person and raises the existing ask path', async () => {
  const request = vi.fn(async () => true);
  const f = await open([], {}, undefined, undefined, request);
  const result = await callBrowser(f, 'writer', 'browser_ask_person', { reason: 'Sign in to continue' });
  expect(result.ok).toBe(true);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ botId: 'writer', threadId: 'thread-writer' }), 'Sign in to continue');
  expect((await f.service.browser.view(true, false)).tabs[0]).toMatchObject({
    control: 'user', needsYou: 'Sign in to continue',
  });
});

it.skipIf(process.platform === 'win32')('kills the whole process group when a session ends, a backend daemon included', async () => {
  const f = await open(['daemon']);
  expect((await callBrowser(f, 'writer', 'agent_browser_get_url')).ok).toBe(true);
  const daemon = (await events(f)).find(event => event.event === 'daemon')!.daemonPid as number;
  expect(alive(daemon)).toBe(true);
  await f.service.closeSession({ botId: 'writer' });
  await vi.waitFor(() => expect(alive(daemon)).toBe(false));
});

it('reports runner crash, tools_mismatch refusal, and malformed wire lines as closed failures', async () => {
  const crashed = await open(['crash']);
  const crashRes = await callBrowser(crashed, 'writer', 'agent_browser_get_url');
  expect(crashRes).toMatchObject({ ok: false, code: 'backend_failed' });
  expect(crashRes.text).toContain('exited with code 3');
  expect(crashed.service.view().browserSessions).toEqual({});

  const refused = await open(['refuse']);
  const refuseRes = await callBrowser(refused, 'writer', 'agent_browser_get_url');
  expect(refuseRes).toMatchObject({ ok: false, code: 'tools_mismatch' });
  expect(refuseRes.text).toContain('agent-browser lacks required tools');

  for (const [modes, reason] of [
    [['garbage'], 'not JSON'],
    [['oversized'], 'over the byte limit'],
    [['wrong-call'], 'unexpected result'],
    [['bad-shot'], 'not a canonical PNG'],
    [['big-text'], 'over 16384 bytes'],
  ] as const) {
    const f = await open([...modes], { sessions: { lineMaxBytes: 32 * 1024, closeGraceMs: 1_000 } });
    const res = await callBrowser(f, 'writer', 'agent_browser_get_url');
    expect(res).toMatchObject({ ok: false, code: 'backend_failed' });
    expect(res.text).toContain(reason);
    const pid = (await events(f)).find(event => event.event === 'open')!.pid;
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  }
});

it('aborts a running call, drops a queued call, ends a hung runner, and keeps an opening session alive on early cancel', async () => {
  const f = await open(['delay=5000']);
  const running = new AbortController(), waiting = new AbortController();
  const c1 = callBrowser(f, 'writer', 'agent_browser_get_url', {}, { signal: running.signal });
  const c2 = callBrowser(f, 'writer', 'agent_browser_get_url', {}, { signal: waiting.signal });
  await vi.waitFor(async () => expect((await events(f)).some(event => event.event === 'call-start')).toBe(true));
  waiting.abort();
  expect(await c2).toMatchObject({ ok: false, code: 'aborted' });
  running.abort();
  expect(await c1).toMatchObject({ ok: false, code: 'aborted' });
  expect((await events(f)).filter(event => event.event === 'call-start')).toHaveLength(1);

  const hung = await open(['hang']);
  const hangSignal = new AbortController();
  const h1 = callBrowser(hung, 'writer', 'agent_browser_get_url', {}, { signal: hangSignal.signal });
  await vi.waitFor(async () => expect((await events(hung)).some(event => event.event === 'call-start')).toBe(true));
  hangSignal.abort();
  const h1Res = await h1;
  expect(h1Res).toMatchObject({ ok: false, code: 'backend_failed' });
  expect(h1Res.text).toContain('did not stop after it was cancelled');

  const slowOpen = await open(['ready-delay=300']);
  const early = new AbortController();
  const e1 = callBrowser(slowOpen, 'writer', 'agent_browser_get_url', {}, { signal: early.signal });
  await vi.waitFor(async () => expect((await events(slowOpen)).some(event => event.event === 'open')).toBe(true));
  early.abort();
  expect(await e1).toMatchObject({ ok: false, code: 'aborted' });
  await vi.waitFor(async () => expect((await slowOpen.service.browser.view(true, false)).state).toBe('ready'));
  expect((await callBrowser(slowOpen, 'writer', 'agent_browser_get_url')).ok).toBe(true);
});

it('refuses unconfigured backends and ends every runner on Host close', async () => {
  const unconfigured = await open([], { settings: { browser: true, desktop: false } });
  expect(await callDesktop(unconfigured, 'writer', 'list_apps')).toMatchObject({
    ok: false,
    code: 'effects_not_configured',
  });

  const closing = await open(['delay=5000']);
  const inFlight = callBrowser(closing, 'writer', 'agent_browser_get_url');
  await vi.waitFor(async () => expect((await events(closing)).some(event => event.event === 'call-start')).toBe(true));
  await closing.service.close();
  expect((await inFlight).ok).toBe(false);
  for (const pid of new Set((await events(closing)).map(event => event.pid))) expect(alive(pid)).toBe(false);
  expect(await callBrowser(closing, 'writer', 'agent_browser_get_url')).toMatchObject({ ok: false, code: 'aborted' });
});

it('gives a runner only allowlisted environment variables', () => {
  const env = runnerEnvironment({ PATH: '/bin', HOME: '/home/me', ANTHROPIC_API_KEY: 'sk-secret', NODE_OPTIONS: '--inspect', BYOK_PI_BIN: '/x' }, 'darwin');
  expect(env).toEqual({ PATH: '/bin', HOME: '/home/me' });
  expect(runnerEnvironment({ Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows', OPENAI_API_KEY: 'k' }, 'win32')).toEqual({ Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows' });
});

it('keeps each Bot\'s newest screenshots in a schema 18 store', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-store-'));
  try {
    const file = path.join(root, 'store.sqlite');
    const store = HostStore.open(file);
    try {
      const png = new Uint8Array([1, 2, 3]);
      const owner = { botId: 'writer', turnId: 't', cardId: 'c' };
      const first = store.recordShots(owner, [{ step: 0, png, width: 1, height: 1 }])[0]!;
      const rest = store.recordShots(owner, Array.from({ length: EFFECT_SHOTS_PER_BOT }, (_, step) => ({ step: step % 12, png, width: 1, height: 1 })));
      const other = store.recordShots({ ...owner, botId: 'critic' }, [{ step: 0, png, width: 1, height: 1 }])[0]!;
      expect(store.shot(first)).toBeUndefined();
      expect(store.shot(rest[0]!)).toMatchObject({ botId: 'writer', png: new Uint8Array([1, 2, 3]) });
      store.deleteShots('writer');
      expect(store.shot(rest.at(-1)!)).toBeUndefined();
      expect(store.shot(other)).toMatchObject({ botId: 'critic' });
    } finally { store.close(); }
    const db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get()).toEqual({ value: 18 });
    db.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('derives every session directory under the Host storage root', () => {
  const layout = effectsLayout('/data/host-root');
  expect([layout.profileDir, layout.browserStateDir, layout.desktopStateDir]).toEqual([
    path.join('/data/host-root', 'host', 'effects', 'browser', 'profile'),
    path.join('/data/host-root', 'host', 'effects', 'browser', 'run'),
    path.join('/data/host-root', 'host', 'effects', 'desktop', 'run'),
  ]);
  const runtime = layout.browserRuntimeDir;
  if (process.platform !== 'win32') {
    expect(runtime).toMatch(/^\/tmp\/byok-\d+-[0-9a-f]{8}\/shared$/);
    const session = SHARED_BROWSER_SESSION;
    expect(Buffer.byteLength(path.join(runtime, 's', 'namespaces', session, 'run', `${session}.sock`))).toBeLessThanOrEqual(103);
  }
});

it('clears all persistent storage in the managed profile and preserves the browser setting', async () => {
  const cdp = fakeBrowserCdp();
  const f = await open([], { connectBrowser: async () => cdp });
  expect((await callBrowser(f, 'writer', 'agent_browser_get_url')).ok).toBe(true);
  const layout = effectsLayout(f.root, f.root);
  await writeFile(path.join(layout.profileDir, 'fixture'), 'managed profile data');
  await f.service.dismissBrowserImport();
  await f.service.clearBrowserData();
  expect(cdp.commands.map(command => command.method)).toEqual(expect.arrayContaining(['Storage.clearCookies', 'Network.clearBrowserCache']));
  await expect(stat(layout.profileDir)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(await readFile(layout.browserSettingsFile, 'utf8'))).toEqual({ importDismissed: true });
});

it('serves the effects bridge methods and refuses malformed params', async () => {
  const settings = { browser: false, desktop: false };
  const f = await open([], { settings });
  const { handlers } = await createEffectsDomain({ effects: f.service } as unknown as HostContext);
  const call = (method: keyof typeof handlers, params: unknown) => Promise.resolve().then(() => handlers[method](params));
  expect(await call('effects.settings', undefined)).toEqual({
    settings, tools: { browser: 'off', desktop: 'off' }, browserSessions: {}, desktopSession: null, threadPreviews: {},
  });
  await expect(call('effects.setEnabled', { backend: 'desktop', enabled: '/x' })).rejects.toMatchObject({ code: 'invalid_params' });
  await expect(call('effects.retryInstall', { backend: 'cua' })).rejects.toMatchObject({ code: 'invalid_params' });
  expect(await call('effects.setEnabled', { backend: 'desktop', enabled: true }))
    .toMatchObject({ settings: { browser: false, desktop: true }, tools: { browser: 'off', desktop: 'ready' } });
  expect(await call('effects.retryInstall', { backend: 'browser' })).toMatchObject({ tools: { browser: 'off' } });
  await expect(call('effects.closeSession', { botId: 'writer', desktop: true })).rejects.toMatchObject({ code: 'invalid_params' });
  expect(await call('effects.closeSession', { desktop: true })).toBeNull();
  await expect(call('effects.shot', {})).rejects.toMatchObject({ code: 'invalid_params' });
  expect(await call('effects.shot', { id: 'shot-unknown' })).toBeNull();
});

it('on Windows, assigns the runner to a kill-on-close Job Object before sending open and releases it on session end', async () => {
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const assigned: number[] = [];
  const released: number[] = [];
  const f = await open([], {
    sessions: {
      platform: 'win32',
      jobObject: {
        async assign(pid): Promise<OwnedTreeJob> {
          assigned.push(pid);
          await gate;
          let done = false;
          return {
            release() {
              if (done) return;
              done = true;
              released.push(pid);
              try { process.kill(pid, 'SIGKILL'); } catch {}
            },
          };
        },
      },
    },
  });
  const call = callBrowser(f, 'writer', 'agent_browser_get_url');
  await vi.waitFor(() => expect(assigned).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 60));
  expect((await events(f)).filter(event => event.event === 'open')).toEqual([]);
  releaseGate();
  expect((await call).ok).toBe(true);

  const runnerPid = assigned[0]!;
  expect(released).toEqual([]);
  await f.service.closeSession({ botId: 'writer' });
  expect(released).toEqual([runnerPid]);
  await vi.waitFor(() => expect(alive(runnerPid)).toBe(false));
});

it('on Windows, releases the Job Object after crash, fails closed on assignment failure, and drains early close', async () => {
  const released: number[] = [];
  const crashed = await open(['crash'], {
    sessions: {
      platform: 'win32',
      jobObject: {
        async assign(pid) {
          return { release() { released.push(pid); try { process.kill(pid, 'SIGKILL'); } catch {} } };
        },
      },
    },
  });
  expect(await callBrowser(crashed, 'writer', 'agent_browser_get_url')).toMatchObject({ ok: false, code: 'backend_failed' });
  await vi.waitFor(() => expect(released).toHaveLength(1));

  const failedPids: number[] = [];
  const failing = await open([], {
    sessions: {
      platform: 'win32',
      jobObject: {
        async assign(pid) {
          failedPids.push(pid);
          throw new Error('job assignment denied');
        },
      },
    },
  });
  const failRes = await callBrowser(failing, 'writer', 'agent_browser_get_url');
  expect(failRes).toMatchObject({ ok: false, code: 'backend_failed' });
  expect(failRes.text).toContain('job assignment denied');
  expect(failedPids).toHaveLength(1);
  await vi.waitFor(() => expect(alive(failedPids[0]!)).toBe(false));
  expect((await events(failing)).filter(event => event.event === 'open')).toEqual([]);

  let finishAssign!: () => void;
  const assignPending = new Promise<void>(resolve => { finishAssign = resolve; });
  const inFlightPids: number[] = [];
  const inFlightReleased: number[] = [];
  const closingEarly = await open([], {
    sessions: {
      platform: 'win32',
      jobObject: {
        async assign(pid) {
          inFlightPids.push(pid);
          await assignPending;
          return { release() { inFlightReleased.push(pid); try { process.kill(pid, 'SIGKILL'); } catch {} } };
        },
      },
    },
  });
  const pendingCall = callBrowser(closingEarly, 'writer', 'agent_browser_get_url');
  await vi.waitFor(() => expect(inFlightPids).toHaveLength(1));
  const closing = closingEarly.service.close();
  finishAssign();
  await closing;
  await pendingCall;
  expect(inFlightReleased).toEqual(inFlightPids);
  await vi.waitFor(() => expect(alive(inFlightPids[0]!)).toBe(false));
  expect((await events(closingEarly)).filter(event => event.event === 'open')).toEqual([]);
});

it('on Windows, passes nativeAssetRoot into assignOwnedProcessToJob and fails closed when assets are missing; never touches jobObject on POSIX', async () => {
  const missingAssets = await open([], {
    nativeAssetRoot: path.join(os.tmpdir(), 'byok-nonexistent-native-assets'),
    sessions: { platform: 'win32' },
  });
  const res = await callBrowser(missingAssets, 'writer', 'agent_browser_get_url');
  expect(res).toMatchObject({ ok: false, code: 'backend_failed' });
  expect(res.text).toContain('win32 runtime process ownership requires valid SDK native assets');
  expect((await events(missingAssets)).filter(event => event.event === 'open')).toEqual([]);

  if (process.platform !== 'win32') {
    const posix = await open([], {
      sessions: {
        jobObject: { assign: async () => { throw new Error('POSIX must not call jobObject'); } },
      },
    });
    expect((await callBrowser(posix, 'writer', 'agent_browser_get_url')).ok).toBe(true);
  }
});

/** Executable fake `agent-browser` CLI: logs every invocation and sends `close` to the session socket it derives from its own args/env. */
async function createFakeAgentBrowser(): Promise<{
  readonly executable: string;
  readonly log: string;
  invocations(): Promise<Array<{ readonly argv: readonly string[]; readonly cwd: string; readonly env: Record<string, string | undefined> }>>;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fake-ab-'));
  extraDirs.push(dir);
  const log = path.join(dir, 'cli.jsonl');
  await writeFile(log, '');
  const script = path.join(dir, 'cli.mjs');
  const executable = path.join(dir, 'agent-browser');
  await writeFile(script, `
    import { appendFileSync } from 'node:fs';
    import net from 'node:net';
    import path from 'node:path';
    const [logFile, ...argv] = process.argv.slice(2);
    appendFileSync(logFile, JSON.stringify({
      argv,
      cwd: process.cwd(),
      env: {
        AGENT_BROWSER_SOCKET_DIR: process.env.AGENT_BROWSER_SOCKET_DIR,
        AGENT_BROWSER_SESSION: process.env.AGENT_BROWSER_SESSION,
        AGENT_BROWSER_NAMESPACE: process.env.AGENT_BROWSER_NAMESPACE,
        TMPDIR: process.env.TMPDIR,
        BYOK_TEST_HOST_SECRET: process.env.BYOK_TEST_HOST_SECRET,
      },
    }) + '\\n');
    const flag = name => {
      const idx = argv.indexOf(name);
      return idx === -1 ? undefined : argv[idx + 1];
    };
    const session = flag('--session') ?? process.env.AGENT_BROWSER_SESSION;
    const namespace = flag('--namespace') ?? process.env.AGENT_BROWSER_NAMESPACE ?? session;
    const socketDir = process.env.AGENT_BROWSER_SOCKET_DIR;
    if (!argv.includes('close') || !session || !namespace || !socketDir) process.exit(2);
    const socketPath = path.join(socketDir, 'namespaces', namespace, 'run', \`\${session}.sock\`);
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => {
      socket.write(JSON.stringify({ id: 'cli-close', action: 'close' }) + '\\n');
    });
    socket.on('data', chunk => {
      if (chunk.includes(0x0a)) { socket.destroy(); process.exit(0); }
    });
    socket.once('error', () => process.exit(1));
  `);
  await writeFile(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(log)} "$@"\n`);
  await chmod(executable, 0o755);
  return {
    executable,
    log,
    invocations: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)),
  };
}

/**
 * Simulates a Host killed before its session cleanup could run: starts `fake-runner` directly under `root`'s private
 * `runtimeRoot`, opens one `setsid` fake daemon session, then SIGKILLs only the runner process group so the detached
 * daemon and Chrome stay behind with zero Host `onExit` cleanup having run.
 */
async function spawnKilledHostLeftover(mode: 'setsid-daemon' | 'setsid-daemon-hang', executable: string): Promise<{
  readonly root: string;
  readonly log: string;
  readonly runtimeRoot: string;
  readonly session: string;
  readonly sessionDir: string;
  readonly daemonPid: number;
  readonly chromePid: number;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-killed-'));
  extraDirs.push(root);
  const log = path.join(root, 'runner.log');
  await writeFile(log, '');
  const layout = effectsLayout(root, '/tmp');
  const runtimeRoot = layout.runtimeRoot!;
  extraDirs.push(runtimeRoot);
  const session = SHARED_BROWSER_SESSION;
  const sessionDir = layout.browserRuntimeDir;
  await mkdir(layout.browserStateDir, { recursive: true, mode: 0o700 });
  await mkdir(layout.profileDir, { recursive: true, mode: 0o700 });
  ensurePrivateDir(sessionDir, { parentToo: true });

  const child = spawn(process.execPath, [FAKE_RUNNER, log, mode], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const ready = new Promise<void>((resolve, reject) => {
    const rl = createInterface({ input: child.stdout });
    rl.on('line', line => {
      if (JSON.parse(line).type === 'ready') { rl.close(); resolve(); }
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`fake-runner exited (${code}) before ready`)));
  });
  child.stdin.write(`${JSON.stringify({
    type: 'open',
    config: {
      backend: 'agent-browser', executable, chromeExecutable: FAKE_CHROME,
      session, profileDir: layout.profileDir, stateDir: layout.browserStateDir, runtimeDir: sessionDir,
    },
  })}\n`);
  await ready;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  process.kill(-child.pid!, 'SIGKILL');
  await exited;

  const logEntries = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  const entry = logEntries.find(item => item.event === 'setsid-daemon')!;
  const daemonPid = entry.daemonPid as number;
  const chromePid = entry.chromePid as number;
  extraPids.push(daemonPid, chromePid);
  return { root, log, runtimeRoot, session, sessionDir, daemonPid, chromePid };
}

it.skipIf(process.platform === 'win32')('next Host start closes owned leftover browser sessions via agent-browser CLI without touching another Host or signalling any process', async () => {
  const cli = await createFakeAgentBrowser();
  const killed = await spawnKilledHostLeftover('setsid-daemon', cli.executable);
  const host2 = await open(['setsid-daemon'], { runtimeBase: '/tmp' }, undefined, cli.executable);
  expect((await callBrowser(host2, 'writer', 'agent_browser_get_url')).ok).toBe(true);

  const log2 = await events(host2);
  const d2 = log2.find(event => event.event === 'setsid-daemon')!;
  const daemon2 = d2.daemonPid as number, chrome2 = d2.chromePid as number;
  extraPids.push(daemon2, chrome2);

  expect(alive(killed.daemonPid)).toBe(true);
  expect(alive(killed.chromePid)).toBe(true);
  expect(await cli.invocations()).toEqual([]);

  const writerPaths = browserRuntimePaths(killed.sessionDir, killed.session);
  const writerDirReal = realpathSync(killed.sessionDir);

  const killSpy = vi.spyOn(process, 'kill');
  const nextStore = HostStore.open(':memory:');
  const nextService = new EffectsService({
    hostStorageRoot: killed.root, runtimeBase: '/tmp',
    runner: { command: process.execPath, args: [FAKE_RUNNER, killed.log] },
    store: effectsSettingsStore(effectsSettingsFile(killed.root)), settings: SETTINGS, changed: () => {},
    tools: (await configuredTools(killed.root, cli.executable)).tools,
    sessions: {
      cleanupGraceMs: 2_000,
      env: { ...process.env, BYOK_TEST_HOST_SECRET: 'must-not-leak' },
    },
  });
  try {
    await nextService.bind(fakeBinding(nextStore, async () => ({ approved: true })), []);
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
    expect(await cli.invocations()).toEqual([{
      argv: ['--session', killed.session, '--namespace', killed.session, 'close'],
      cwd: writerDirReal,
      env: {
        AGENT_BROWSER_SOCKET_DIR: writerPaths.socketDir,
        AGENT_BROWSER_SESSION: killed.session,
        AGENT_BROWSER_NAMESPACE: killed.session,
        TMPDIR: writerPaths.tmpDir,
      },
    }]);
    await vi.waitFor(() => expect(alive(killed.daemonPid)).toBe(false));
    await vi.waitFor(() => expect(alive(killed.chromePid)).toBe(false));
    const killedLog = (await readFile(killed.log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(killedLog.some(event => event.event === 'daemon-socket-close' && event.daemonPid === killed.daemonPid)).toBe(true);
    await expect(stat(killed.runtimeRoot)).rejects.toThrow(/ENOENT/);
    expect(alive(daemon2)).toBe(true);
    expect(alive(chrome2)).toBe(true);
  } finally {
    killSpy.mockRestore();
    await nextService.close();
    nextStore.close();
  }
});

it.skipIf(process.platform === 'win32')('leftover cleanup preserves an unresponsive daemon’s runtime directory without signalling it', async () => {
  const cli = await createFakeAgentBrowser();
  const hung = await spawnKilledHostLeftover('setsid-daemon-hang', cli.executable);
  expect(alive(hung.daemonPid)).toBe(true);
  expect(alive(hung.chromePid)).toBe(true);
  expect(await cli.invocations()).toEqual([]);

  const socketPath = browserRuntimePaths(hung.sessionDir, hung.session).socketPath;
  const killSpy = vi.spyOn(process, 'kill');
  const nextStore = HostStore.open(':memory:');
  const nextService = new EffectsService({
    hostStorageRoot: hung.root, runtimeBase: '/tmp',
    runner: { command: process.execPath, args: [FAKE_RUNNER, hung.log] },
    store: effectsSettingsStore(effectsSettingsFile(hung.root)), settings: SETTINGS, changed: () => {},
    tools: (await configuredTools(hung.root, cli.executable)).tools,
    sessions: { cleanupGraceMs: 1_500 },
  });
  try {
    await nextService.bind(fakeBinding(nextStore, async () => ({ approved: true })), []);
    expect(killSpy).not.toHaveBeenCalled();
    expect(await cli.invocations()).toHaveLength(1);
    expect((await cli.invocations())[0]!.argv).toEqual(['--session', hung.session, '--namespace', hung.session, 'close']);
    expect((await stat(socketPath)).isSocket()).toBe(true);
    expect((await stat(hung.sessionDir)).isDirectory()).toBe(true);
  } finally {
    await nextService.close();
    expect((await stat(hung.sessionDir)).isDirectory()).toBe(true);
    killSpy.mockRestore();
    expect(alive(hung.daemonPid)).toBe(true);
    expect(alive(hung.chromePid)).toBe(true);
    nextStore.close();
  }
});

it.skipIf(process.platform === 'win32')('session lease asks agent-browser CLI to close leftover daemons on runner crash and before opening a new lease without signalling them', async () => {
  const cli = await createFakeAgentBrowser();
  const writerSession = SHARED_BROWSER_SESSION;

  const killSpyCrash = vi.spyOn(process, 'kill');
  const crashed = await open(['setsid-daemon', 'crash'], { runtimeBase: '/tmp' }, undefined, cli.executable);
  expect(await callBrowser(crashed, 'writer', 'agent_browser_get_url')).toMatchObject({ ok: false, code: 'backend_failed' });
  const crashedLog = await events(crashed);
  const crashedRunner = crashedLog.find(event => event.event === 'open')!.pid;
  const entry = crashedLog.find(event => event.event === 'setsid-daemon')!;
  const daemon1 = entry.daemonPid as number, chrome1 = entry.chromePid as number;
  extraPids.push(daemon1, chrome1);
  await vi.waitFor(async () => {
    await expect(stat(path.join(crashed.runtimeRoot!, writerSession))).rejects.toThrow(/ENOENT/);
  }, { timeout: 5_000 });
  expect(killSpyCrash.mock.calls.every(([pid]) => pid === -crashedRunner)).toBe(true);
  killSpyCrash.mockRestore();
  await vi.waitFor(() => expect(alive(daemon1)).toBe(false));
  await vi.waitFor(() => expect(alive(chrome1)).toBe(false));
  expect((await cli.invocations()).map(call => call.argv)).toEqual([
    ['--session', writerSession, '--namespace', writerSession, 'close'],
  ]);

  const left = await spawnKilledHostLeftover('setsid-daemon', cli.executable);
  expect(alive(left.daemonPid)).toBe(true);
  expect(alive(left.chromePid)).toBe(true);

  const layout = effectsLayout(left.root, '/tmp');
  const freshSessions = new EffectSessions({
    runner: { command: process.execPath, args: [FAKE_RUNNER, left.log] },
    config: () => ({
      backend: 'agent-browser', executable: cli.executable, chromeExecutable: FAKE_CHROME,
      session: left.session, profileDir: layout.profileDir,
      stateDir: layout.browserStateDir, runtimeDir: layout.browserRuntimeDir,
    }),
    changed: () => {},
    cleanupGraceMs: 2_000,
  });
  const killSpyOpen = vi.spyOn(process, 'kill');
  try {
    const outcome = await freshSessions.call({ kind: 'browser' }, {
      callId: 'l2', taskId: 't2', botId: 'writer', tool: 'agent_browser_get_url', arguments: {},
      grants: () => [], signal: new AbortController().signal, authorize: async () => ({ approved: true }),
    });
    expect(outcome.kind).toBe('result');
    expect(killSpyOpen).not.toHaveBeenCalled();
    killSpyOpen.mockRestore();
    await vi.waitFor(() => expect(alive(left.daemonPid)).toBe(false));
    await vi.waitFor(() => expect(alive(left.chromePid)).toBe(false));
    expect((await cli.invocations()).map(call => call.argv)).toEqual([
      ['--session', writerSession, '--namespace', writerSession, 'close'],
      ['--session', writerSession, '--namespace', writerSession, 'close'],
    ]);
  } finally {
    killSpyOpen.mockRestore();
    await freshSessions.close();
  }
});

it.skipIf(process.platform === 'win32')('leftover cleanup sends close only for verified 0700 owned sessions and leaves foreign or unsafe dirs untouched', async () => {
  const cli = await createFakeAgentBrowser();
  const base = await mkdtemp(path.join('/tmp', 'fx-safe-'));
  extraDirs.push(base);

  const target = path.join(base, 'target');
  const link = path.join(base, 'link');
  await mkdir(target, { mode: 0o700 });
  await writeFile(path.join(target, 'keep'), 'safe');
  await symlink(target, link);

  const openRoot = path.join(base, 'open-root');
  await mkdir(openRoot, { mode: 0o755 });
  await chmod(openRoot, 0o755);
  const openRootSession = SHARED_BROWSER_SESSION;
  await mkdir(path.join(openRoot, openRootSession), { mode: 0o700 });
  await writeFile(path.join(openRoot, openRootSession, 'keep'), 'safe');

  const rtRoot = path.join(base, 'rt');
  await mkdir(rtRoot, { mode: 0o700 });
  await chmod(rtRoot, 0o700);

  const foreignDir = path.join(rtRoot, 'not-a-session');
  await mkdir(foreignDir, { mode: 0o700 });
  await writeFile(path.join(foreignDir, 'keep'), 'foreign');

  const symlinkSession = SHARED_BROWSER_SESSION;
  const symlinkOutside = path.join(base, 'outside');
  await mkdir(symlinkOutside, { mode: 0o700 });
  await writeFile(path.join(symlinkOutside, 'keep'), 'outside');
  const symlinkDir = path.join(rtRoot, 'link-parent', symlinkSession);
  await mkdir(path.dirname(symlinkDir), { mode: 0o700 });
  await symlink(symlinkOutside, symlinkDir);

  const unsafeSession = SHARED_BROWSER_SESSION;
  const unsafeDir = path.join(rtRoot, 'unsafe-parent', unsafeSession);
  await mkdir(path.dirname(unsafeDir), { mode: 0o700 });
  const unsafePaths = browserRuntimePaths(unsafeDir, unsafeSession);
  await mkdir(unsafePaths.runDir, { recursive: true, mode: 0o700 });
  await chmod(unsafeDir, 0o755);
  await writeFile(path.join(unsafeDir, 'keep'), 'unsafe');
  const unsafeServer = net.createServer();
  await new Promise<void>(resolve => unsafeServer.listen(unsafePaths.socketPath, resolve));

  const ownedSession = SHARED_BROWSER_SESSION;
  const ownedDir = path.join(rtRoot, ownedSession);
  const ownedPaths = browserRuntimePaths(ownedDir, ownedSession);
  await mkdir(ownedPaths.runDir, { recursive: true, mode: 0o700 });
  await chmod(ownedDir, 0o700);
  const ownedServer = net.createServer(conn => {
    conn.once('data', () => {
      conn.end(`${JSON.stringify({ id: 'cli-close', success: true })}\n`, () => {
        ownedServer.close(() => { void rm(ownedPaths.socketPath, { force: true }); });
      });
    });
  });
  await new Promise<void>(resolve => ownedServer.listen(ownedPaths.socketPath, resolve));

  const killSpy = vi.spyOn(process, 'kill');
  try {
    for (const runtimeDir of [path.join(link, SHARED_BROWSER_SESSION), path.join(openRoot, SHARED_BROWSER_SESSION), symlinkDir, unsafeDir]) {
      expect(await cleanupBrowserSession({ session: SHARED_BROWSER_SESSION, runtimeDir, executable: cli.executable }))
        .toEqual({ closeSent: false, removed: false });
    }
    expect(await cleanupBrowserSession({ session: SHARED_BROWSER_SESSION, runtimeDir: ownedDir, executable: cli.executable }))
      .toEqual({ closeSent: true, removed: true });
    expect(killSpy).not.toHaveBeenCalled();
    expect((await cli.invocations()).map(call => call.argv)).toEqual([
      ['--session', ownedSession, '--namespace', ownedSession, 'close'],
    ]);
    await expect(stat(ownedDir)).rejects.toThrow(/ENOENT/);
    expect(await readFile(path.join(target, 'keep'), 'utf8')).toBe('safe');
    expect(await readFile(path.join(openRoot, openRootSession, 'keep'), 'utf8')).toBe('safe');
    expect(await readFile(path.join(foreignDir, 'keep'), 'utf8')).toBe('foreign');
    expect(await readFile(path.join(symlinkOutside, 'keep'), 'utf8')).toBe('outside');
    expect(await readFile(path.join(unsafeDir, 'keep'), 'utf8')).toBe('unsafe');
    expect((await stat(rtRoot)).isDirectory()).toBe(true);
  } finally {
    killSpy.mockRestore();
    unsafeServer.close();
    ownedServer.close();
  }
});

it.skipIf(process.platform === 'win32')('drains in-flight pre-open browser cleanup before session end so a replacement lease cannot overlap it', async () => {
  const cli = await createFakeAgentBrowser();
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-overlap-'));
  extraDirs.push(root);
  const log = path.join(root, 'runner.log');
  await writeFile(log, '');
  const layout = effectsLayout(root, '/tmp');
  extraDirs.push(layout.runtimeRoot!);
  const session = SHARED_BROWSER_SESSION;
  const runtimeDir = layout.browserRuntimeDir;
  const paths = browserRuntimePaths(runtimeDir, session);
  ensurePrivateDir(runtimeDir, { parentToo: true });
  await mkdir(paths.runDir, { recursive: true, mode: 0o700 });

  let notifyCloseReceived!: () => void;
  const closeReceived = new Promise<void>(resolve => { notifyCloseReceived = resolve; });
  let releaseClose!: () => void;
  const closeReleased = new Promise<void>(resolve => { releaseClose = resolve; });
  let notifyCliClosed!: () => void;
  const cliClosed = new Promise<void>(resolve => { notifyCliClosed = resolve; });
  const leftoverServer = net.createServer(conn => {
    conn.once('data', () => {
      void (async () => {
        await rm(paths.socketPath, { force: true });
        notifyCloseReceived();
        await closeReleased;
        conn.once('close', () => notifyCliClosed());
        conn.end(`${JSON.stringify({ id: 'cli-close', success: true })}\n`, () => {
          leftoverServer.close();
        });
      })();
    });
  });
  await new Promise<void>(resolve => leftoverServer.listen(paths.socketPath, resolve));

  const sessions = new EffectSessions({
    runner: { command: process.execPath, args: [FAKE_RUNNER, log, 'touch-runtime'] },
    config: () => ({
      backend: 'agent-browser', executable: cli.executable, chromeExecutable: FAKE_CHROME,
      session, profileDir: layout.profileDir,
      stateDir: layout.browserStateDir, runtimeDir,
    }),
    changed: () => {},
    cleanupGraceMs: 5_000,
  });

  try {
    const call1 = sessions.call({ kind: 'browser' }, {
      callId: 'r1', taskId: 't1', botId: 'writer', tool: 'agent_browser_get_url', arguments: {},
      grants: () => [], signal: new AbortController().signal, authorize: async () => ({ approved: true }),
    });
    await closeReceived;

    let closeDone = false;
    const closing = sessions.end({ kind: 'browser' }, 'The owner closed the session')
      .then(() => { closeDone = true; });
    const call2 = sessions.call({ kind: 'browser' }, {
      callId: 'r2', taskId: 't2', botId: 'writer', tool: 'agent_browser_get_url', arguments: {},
      grants: () => [], signal: new AbortController().signal, authorize: async () => ({ approved: true }),
    });

    await Promise.race([call2, new Promise(resolve => setTimeout(resolve, 250))]);
    const closeResolvedBeforeDrain = closeDone;
    const openedBeforeDrain = (await readFile(log, 'utf8')).trim().length > 0;

    releaseClose();
    await cliClosed;
    await closing;
    expect(await call1).toEqual({ kind: 'not_run', code: 'aborted', message: 'The owner closed the session' });
    expect((await call2).kind).toBe('result');
    await new Promise(resolve => setTimeout(resolve, 100));

    const openEvents = (await readFile(log, 'utf8')).split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(event => event.event === 'open');
    expect(openEvents).toHaveLength(1);
    expect(await readFile(path.join(runtimeDir, 't', 'marker'), 'utf8')).toBe(String(openEvents[0]!.pid));
    expect(closeResolvedBeforeDrain).toBe(false);
    expect(openedBeforeDrain).toBe(false);
    expect(await cli.invocations()).toHaveLength(1);
  } finally {
    releaseClose();
    leftoverServer.close();
    await sessions.close();
  }
});

it.skipIf(process.platform === 'win32')('on POSIX, kill treats EPERM as quiesced only when a validated snapshot shows no live member in the group', async () => {
  const eperm = () => Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  const noop = () => {};

  const gone = new RunnerProcess({ command: process.execPath, args: ['-e', 'process.exit(0)'] }, {
    onMessage: noop, onMalformed: noop, onExit: noop,
    posixKill: () => { throw eperm(); },
    posixGroupLive: () => false,
  });
  await gone.exited;
  await expect(gone.kill()).resolves.toBeUndefined();

  const stillLive = new RunnerProcess({ command: process.execPath, args: ['-e', 'process.exit(0)'] }, {
    onMessage: noop, onMalformed: noop, onExit: noop,
    posixKill: () => { throw eperm(); },
    posixGroupLive: () => true,
  });
  await stillLive.exited;
  await expect(stillLive.kill()).rejects.toMatchObject({ code: 'EPERM' });

  const snapshotFailed = new RunnerProcess({ command: process.execPath, args: ['-e', 'process.exit(0)'] }, {
    onMessage: noop, onMalformed: noop, onExit: noop,
    posixKill: () => { throw eperm(); },
    posixGroupLive: () => { throw new Error('ps unavailable'); },
  });
  await snapshotFailed.exited;
  await expect(snapshotFailed.kill()).rejects.toMatchObject({ code: 'EPERM' });
});
