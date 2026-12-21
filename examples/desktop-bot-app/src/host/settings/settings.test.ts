import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import {
  SkillRegistry, type Daemon, type DaemonConfig, type DiagnosticsSnapshot, type McpToolsetConfig, type McpToolsetStatus, type RuntimeAdapter, type RuntimeObservation,
} from '@byok-sdk/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { SettingsMethods, SkillsLibraryView, SkillsMutationResult } from '../../bridge/domains/settings.ts';
import { BRIDGE_VERSION, encodeMessage, type MainMethod } from '../../bridge/protocol.ts';
import { serveBridge } from '../../bridge/server.ts';
import { LateNextPrompt, type HostContext } from '../domains.ts';
import { deviceSettings, deviceView } from './device.ts';
import { createSettingsDomain, McpToolsetsController } from './domain.ts';
import { EXTERNAL_EFFECT_SERVER_NAMES, externalEffectRefusal, identifyMcpServer } from './mcp-identify.ts';
import { mcpToolsetsFile, mcpToolsetsStore } from './mcp-store.ts';
import { readSkillsLibrary, SkillsController } from './skills-controller.ts';
import { skillsFile, skillsStore } from './skills-store.ts';
import { DEFAULT_SETTINGS, dreamingOption, SettingsDamagedError, settingsStore } from './store.ts';
import type { McpToolsetsFile } from './types.ts';

const status = {
  paired: true, deviceId: 'dev-1', lifecycle: { phase: 'running', connection: 'open' }, activeTaskCount: 2, pendingTerminalCommits: 0,
  runtimes: [
    {
      id: 'claude',
      present: true,
      outcome: 'available',
      version: '2.1.0',
      authPresent: true,
      executablePath: '/usr/local/bin/claude',
      executableSource: 'path',
      versionVerdict: { state: 'allow', minimumVersion: '2.1.0' },
      steer: true,
      resume: true,
    },
    {
      id: 'codex',
      present: true,
      outcome: 'available',
      version: '0.50.0',
      authPresent: false,
      steer: true,
      resume: true,
    },
    {
      id: 'opencode',
      present: true,
      outcome: 'available',
      version: '0.9.0',
      steer: false,
      resume: true,
    },
    {
      id: 'grok',
      present: false,
      outcome: 'timeout',
      steer: false,
      resume: true,
    },
    {
      id: 'pi',
      present: false,
      outcome: 'refused',
      reason: 'version_unsupported',
      unsupportedVersion: { installedVersion: '1.3.0', requiredVersion: '1.8.0' },
      upgrade: { state: 'required', installedVersion: '1.3.0', minimumVersion: '1.8.0', command: 'npm i -g pi' },
      steer: true,
      resume: true,
    },
    {
      id: 'dsh',
      present: true,
      outcome: 'available',
      version: '0.2.2-rc.1',
      versionVerdict: { state: 'block', minimumVersion: '0.2.2-rc.1', matched: '0.2.2-rc.1' },
      steer: false,
      resume: false,
    },
    {
      id: 'agy',
      present: false,
      outcome: 'not-found',
      steer: false,
      resume: false,
    },
    {
      id: 'refused-rt',
      present: false,
      outcome: 'refused',
      reason: 'app_server_unavailable',
      steer: false,
      resume: false,
    },
  ] satisfies RuntimeObservation[],
} as unknown as Parameters<typeof deviceView>[0];
const doctor = {
  generatedAt: '2026-11-11T00:00:00Z',
  clockSkew: { status: 'measured', deviceAheadMs: 40, uncertaintyMs: 5, observedAt: '2026-11-11T00:00:00Z' },
  checks: [{ id: 'device', status: 'pass', summary: 'ok' }, { id: 'clock-skew', status: 'warn', summary: 'skew' }],
} as unknown as DiagnosticsSnapshot;

describe('device view', () => {
  it('projects every RuntimeObservation branch without inferring absent fields', () => {
    const view = deviceView(status, doctor);
    expect(view.doctor.worst).toBe('warn');
    expect(view.clockSkew).toEqual(doctor.clockSkew);

    const byId = Object.fromEntries(view.runtimes.map(runtime => [runtime.id, runtime]));
    expect(byId.claude).toEqual({
      id: 'claude',
      present: true,
      outcome: 'available',
      version: '2.1.0',
      verdict: 'allow',
      minimumVersion: '2.1.0',
      authPresent: true,
      executablePath: '/usr/local/bin/claude',
      executableSource: 'path',
    });
    expect(byId.codex).toEqual({
      id: 'codex',
      present: true,
      outcome: 'available',
      version: '0.50.0',
      authPresent: false,
    });
    expect('verdict' in byId.codex!).toBe(false);
    expect('minimumVersion' in byId.codex!).toBe(false);
    expect(byId.opencode).toEqual({
      id: 'opencode',
      present: true,
      outcome: 'available',
      version: '0.9.0',
    });
    expect('authPresent' in byId.opencode!).toBe(false);
    expect(byId.grok).toEqual({
      id: 'grok',
      present: false,
      outcome: 'timeout',
    });
    expect('authPresent' in byId.grok!).toBe(false);
    expect(byId.pi).toEqual({
      id: 'pi',
      present: false,
      outcome: 'refused',
      reason: 'version_unsupported',
      minimumVersion: '1.8.0',
      unsupportedVersion: { installedVersion: '1.3.0', requiredVersion: '1.8.0' },
      upgrade: { state: 'required', installedVersion: '1.3.0', minimumVersion: '1.8.0', command: 'npm i -g pi' },
    });
    expect(byId.dsh).toEqual({
      id: 'dsh',
      present: true,
      outcome: 'available',
      version: '0.2.2-rc.1',
      verdict: 'block',
      minimumVersion: '0.2.2-rc.1',
    });
    expect(byId.agy).toEqual({
      id: 'agy',
      present: false,
      outcome: 'not-found',
    });
    expect(byId['refused-rt']).toEqual({
      id: 'refused-rt',
      present: false,
      outcome: 'refused',
      reason: 'app_server_unavailable',
    });
  });

  it('re-probes configured adapters only when checkAuth is true and keeps timeout distinct', async () => {
    const storeDir = await mkdtemp(path.join(tmpdir(), 'device-check-auth-'));
    const detectClaude = vi.fn<RuntimeAdapter['detect']>().mockResolvedValue({
      kind: 'available',
      version: '2.1.0',
      authPresent: true,
      executablePath: '/opt/bin/claude',
      executableSource: 'path',
    });
    const detectSlow = vi.fn<RuntimeAdapter['detect']>(
      (signal?: AbortSignal) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    );
    const adapters: RuntimeAdapter[] = [
      {
        descriptor: {
          id: 'claude',
          selectionModes: ['subscription'],
          capabilities: { steer: true, resume: true, approvalInteractive: false },
        },
        detect: detectClaude,
      } as unknown as RuntimeAdapter,
      {
        descriptor: {
          id: 'codex',
          selectionModes: ['subscription'],
          capabilities: { steer: true, resume: true, approvalInteractive: false },
        },
        detect: detectSlow,
      } as unknown as RuntimeAdapter,
    ];
    const daemon = {
      status: () => ({
        ...status,
        runtimes: [
          { id: 'claude', present: true, outcome: 'available', version: '2.1.0', authPresent: false, steer: true, resume: true },
          { id: 'codex', present: true, outcome: 'available', version: '0.50.0', authPresent: false, steer: true, resume: true },
        ],
      }),
    } as unknown as Daemon;
    const config = {
      productId: 'test',
      productName: 'Test',
      deviceName: 'Test',
      serverUrl: 'http://127.0.0.1:1',
      storeDir,
    } as DaemonConfig;
    const settings = deviceSettings(daemon, config, adapters, {
      adapters: [],
      runtimeProbeTimeoutMs: 40,
    });

    const initial = await settings.device();
    expect(detectClaude).not.toHaveBeenCalled();
    expect(detectSlow).not.toHaveBeenCalled();
    expect(initial.runtimes.find(r => r.id === 'claude')?.authPresent).toBe(false);

    const noProbe = await settings.device({ checkAuth: false });
    expect(detectClaude).not.toHaveBeenCalled();
    expect(noProbe.runtimes.find(r => r.id === 'claude')?.authPresent).toBe(false);

    const reprobed = await settings.device({ checkAuth: true });
    expect(detectClaude).toHaveBeenCalledOnce();
    expect(detectSlow).toHaveBeenCalledOnce();
    expect(reprobed.runtimes.find(r => r.id === 'claude')).toMatchObject({
      present: true,
      outcome: 'available',
      authPresent: true,
      executablePath: '/opt/bin/claude',
      executableSource: 'path',
    });
    expect(reprobed.runtimes.find(r => r.id === 'codex')).toEqual({
      id: 'codex',
      present: false,
      outcome: 'timeout',
    });
  });

  it('skips Pi full detection on checkAuth and keeps its existing observation', async () => {
    const storeDir = await mkdtemp(path.join(tmpdir(), 'device-skip-pi-'));
    const detectPi = vi.fn<RuntimeAdapter['detect']>().mockResolvedValue({
      kind: 'available',
      version: '9.9.9',
      authPresent: true,
    });
    const detectClaude = vi.fn<RuntimeAdapter['detect']>().mockResolvedValue({
      kind: 'available',
      version: '2.1.0',
      authPresent: true,
    });
    const adapters: RuntimeAdapter[] = [
      {
        descriptor: {
          id: 'pi',
          selectionModes: ['byok-profile'],
          capabilities: { steer: true, resume: true, approvalInteractive: false },
        },
        detect: detectPi,
      } as unknown as RuntimeAdapter,
      {
        descriptor: {
          id: 'claude',
          selectionModes: ['subscription'],
          capabilities: { steer: true, resume: true, approvalInteractive: false },
        },
        detect: detectClaude,
      } as unknown as RuntimeAdapter,
    ];
    const daemon = {
      status: () => ({
        ...status,
        runtimes: [
          { id: 'pi', present: true, outcome: 'available', version: '1.3.0', authPresent: false, steer: true, resume: true },
          { id: 'claude', present: true, outcome: 'available', version: '2.1.0', authPresent: false, steer: true, resume: true },
        ],
      }),
    } as unknown as Daemon;
    const config = {
      productId: 'test',
      productName: 'Test',
      deviceName: 'Test',
      serverUrl: 'http://127.0.0.1:1',
      storeDir,
    } as DaemonConfig;
    const settings = deviceSettings(daemon, config, adapters, {
      adapters: [],
      runtimeProbeTimeoutMs: 500,
    });

    const reprobed = await settings.device({ checkAuth: true });
    expect(detectPi).not.toHaveBeenCalled();
    expect(detectClaude).toHaveBeenCalledOnce();
    expect(reprobed.runtimes).toHaveLength(2);
    expect(reprobed.runtimes[0]).toEqual({ id: 'pi', present: true, outcome: 'available', version: '1.3.0', authPresent: false });
    expect(reprobed.runtimes[1]).toMatchObject({ id: 'claude', present: true, outcome: 'available', version: '2.1.0', authPresent: true });
  });

  it('cancels an in-flight checkAuth recheck on Host shutdown with method_failed before draining RPCs', async () => {
    const storeDir = await mkdtemp(path.join(tmpdir(), 'device-shutdown-store-'));
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'device-shutdown-host-'));
    let probeStarted!: () => void;
    const started = new Promise<void>(resolve => { probeStarted = resolve; });
    let probeAborted = false;
    const adapters: RuntimeAdapter[] = [
      {
        descriptor: {
          id: 'claude',
          selectionModes: ['subscription'],
          capabilities: { steer: true, resume: true, approvalInteractive: false },
        },
        detect: (signal?: AbortSignal) => new Promise((_resolve, reject) => {
          probeStarted();
          signal?.addEventListener('abort', () => {
            probeAborted = true;
            reject(new Error('aborted'));
          });
        }),
      } as unknown as RuntimeAdapter,
    ];
    const daemon = {
      status: () => ({
        ...status,
        runtimes: [
          { id: 'claude', present: true, outcome: 'available', version: '2.1.0', authPresent: false, steer: true, resume: true },
        ],
      }),
    } as unknown as Daemon;
    const daemonConfig: DaemonConfig = {
      productId: 'test',
      productName: 'Test',
      deviceName: 'Test',
      serverUrl: 'http://127.0.0.1:1',
      storeDir,
      runtimeAllowlist: [],
      localAgentRelease: { version: '0.0.1' },
    };
    const shutdown = new AbortController();
    const domain = await createSettingsDomain({
      daemon,
      daemonConfig,
      adapters,
      shutdownSignal: shutdown.signal,
      hostStorageRoot,
    } as unknown as HostContext);

    const input = new PassThrough();
    const output = new PassThrough();
    const replies: Array<{ id: number; result?: unknown; error?: { code: string; message: string } }> = [];
    const lines = createInterface({ input: output });
    lines.on('line', line => replies.push(JSON.parse(line) as (typeof replies)[number]));

    const inflight = new Set<Promise<unknown>>();
    const track = (handler: (params: unknown) => unknown) => (params: unknown) => {
      const call = Promise.resolve().then(() => handler(params));
      inflight.add(call);
      call.then(() => inflight.delete(call), () => inflight.delete(call));
      return call;
    };
    const serving = serveBridge({
      greeted: () => {},
      methods: {
        'settings.device': track(domain.handlers['settings.device'] as (params: unknown) => unknown),
      } as never,
      shutdown: async () => {
        shutdown.abort();
        await Promise.allSettled(inflight);
      },
    }, { input, output });

    input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
    input.write(encodeMessage({ id: 2, method: 'settings.device', params: { checkAuth: true } }));
    await started;

    input.write(encodeMessage({ id: 3, method: 'shutdown' }));
    await serving;

    expect(probeAborted).toBe(true);
    expect(replies.find(reply => reply.id === 2)).toEqual({
      id: 2,
      error: { code: 'method_failed', message: 'Host is shutting down' },
    });
    expect(replies.find(reply => reply.id === 3)).toEqual({ id: 3, result: null });
  });
});

describe('settings store', () => {
  it('defaults when missing, persists dreaming, and refuses a damaged file', async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), 'settings-')), 'sub', 'settings.json');
    const store = settingsStore(file);
    expect(await store.read()).toEqual(DEFAULT_SETTINGS);
    await store.setDreaming({ enabled: false, models: ['cheap'] });
    expect(await store.read()).toEqual({ dreaming: { enabled: false, models: ['cheap'] }, nextPrompt: { enabled: true } });
    await expect(store.setDreaming({ enabled: true, models: ['a', 'a'] })).rejects.toThrow(RangeError);
    await writeFile(file, '{"dreaming":{"enabled":"yes","models":[]}}');
    await expect(store.read()).rejects.toThrow(SettingsDamagedError);
    expect(await readFile(file, 'utf8')).toContain('"yes"');
    await writeFile(file, '{"dreaming":{"enabled":true,"models":[]},"nextPrompt":{"enabled":"no"}}');
    await expect(store.read()).rejects.toThrow(SettingsDamagedError);
  });

  it('maps to the K8 dreaming option', () => {
    expect(dreamingOption({ enabled: false, models: ['x'] })).toBe(false);
    expect(dreamingOption({ enabled: true, models: ['x'] })).toEqual({ models: ['x'] });
  });
});

describe('settings domain', () => {
  it('serves skill library edits and a stale broken-entry remove over the bridge', async () => {
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'skill-settings-'));
    onTestFinished(() => rm(hostStorageRoot, { recursive: true, force: true }));
    const store = skillsStore(skillsFile(hostStorageRoot));
    const folder = path.join(hostStorageRoot, 'review');
    const missing = path.join(hostStorageRoot, 'missing');
    await mkdir(folder);
    await writeFile(path.join(folder, 'SKILL.md'), '---\nname: review\ndescription: Review changes\n---\nReview changes.\n');
    await store.write({ schemaVersion: 1, skills: { missing: { path: missing } } });
    const library = await readSkillsLibrary(store);
    const registry = new SkillRegistry(library.verified, { dataDir: hostStorageRoot });
    const skills = new SkillsController({
      status: () => ({ skills: registry.status() }),
      reloadSkills: (config, revision) => registry.reload(config, revision),
    }, store, library, vi.fn());
    skills.bindPolicy({ bots: () => [], active: () => [] });
    const { handlers } = await createSettingsDomain({ hostStorageRoot, adapters: [], skills } as unknown as HostContext);
    const input = new PassThrough(), output = new PassThrough();
    const lines = createInterface({ input: output });
    const replies = lines[Symbol.asyncIterator]();
    const serving = serveBridge<Omit<SettingsMethods, MainMethod>>({ greeted: () => {}, methods: handlers, shutdown: async () => {} }, { input, output });
    let id = 0;
    const call = async (method: string, params?: unknown) => {
      input.write(encodeMessage({ id: ++id, method, params }));
      return JSON.parse((await replies.next()).value as string) as { result?: unknown; error?: { code: string } };
    };
    try {
      expect((await call('hello', { bridgeVersion: BRIDGE_VERSION })).result).toEqual({ bridgeVersion: BRIDGE_VERSION });
      const before = (await call('settings.skills', null)).result as SkillsLibraryView;
      expect(before.skills).toMatchObject([{ id: 'missing', status: 'missing', code: 'path_not_found' }]);
      const add = { id: 'review', path: folder, expectedRevision: before.revision };
      expect((await call('settings.addSkillFolder', { ...add, path: 3 })).error?.code).toBe('invalid_params');
      expect((await call('settings.locateSkill', { id: 'missing', expectedRevision: before.revision })).error?.code).toBe('invalid_params');
      const added = (await call('settings.addSkillFolder', add)).result as SkillsMutationResult;
      if (!added.ok) throw new Error(added.message);
      expect(added.library.skills).toMatchObject([{ id: 'missing' }, { id: 'review', status: 'verified' }]);
      await mkdir(missing);
      const reloaded = (await call('settings.reloadSkills')).result as SkillsMutationResult;
      if (!reloaded.ok) throw new Error(reloaded.message);
      expect(reloaded.library.skills.find(skill => skill.id === 'missing')).toMatchObject({ status: 'invalid', code: 'entry_missing' });
      expect(reloaded.library.revision).not.toBe(added.library.revision);
      expect((await call('settings.removeSkill', { id: 'missing', expectedRevision: added.library.revision })).result)
        .toMatchObject({ ok: false, code: 'skill_library_revision_conflict' });
      expect((await call('settings.removeSkill', { id: 'review', expectedRevision: reloaded.library.revision })).result)
        .toMatchObject({ ok: true, library: { skills: [{ id: 'missing', status: 'invalid' }] } });
      await writeFile(store.file, '{');
      expect((await call('settings.reloadSkills')).error).toEqual({ code: 'method_failed', message: 'The saved Skills library is damaged.' });
    } finally {
      input.end();
      await serving;
      lines.close();
    }
  });

  it('validates renderer params and persists dreaming under the Host directory', async () => {
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'settings-domain-'));
    const { handlers } = await createSettingsDomain({ hostStorageRoot, adapters: [] } as unknown as HostContext);
    expect(await handlers['settings.get'](undefined)).toEqual(DEFAULT_SETTINGS);
    await expect(handlers['settings.device']({ checkAuth: 'yes' } as unknown as undefined)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['settings.device']({ extra: true } as unknown as undefined)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['settings.device'](['bad'] as unknown as undefined)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['settings.setDreaming']({ enabled: 'on', models: [] })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['settings.setDreaming']({ enabled: true, models: ['a', 'a'] })).rejects.toMatchObject({ code: 'invalid_params' });
    await handlers['settings.setDreaming']({ enabled: false, models: ['cheap'] });
    expect(JSON.parse(await readFile(path.join(hostStorageRoot, 'host', 'settings.json'), 'utf8'))).toEqual({
      dreaming: { enabled: false, models: ['cheap'] }, nextPrompt: { enabled: true },
    });
  });

  it('saves the next-message switch beside dreaming and applies it to K8 at once', async () => {
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'settings-domain-'));
    const nextPrompt = new LateNextPrompt();
    const applied: boolean[] = [];
    nextPrompt.bind(async enabled => { applied.push(enabled); });
    const { handlers } = await createSettingsDomain({ hostStorageRoot, adapters: [], nextPrompt } as unknown as HostContext);
    await expect(handlers['settings.setNextPrompt']({ enabled: 'off' } as unknown as { enabled: boolean })).rejects.toMatchObject({ code: 'invalid_params' });
    await handlers['settings.setDreaming']({ enabled: false, models: [] });
    expect(await handlers['settings.setNextPrompt']({ enabled: false })).toEqual({
      dreaming: { enabled: false, models: [] }, nextPrompt: { enabled: false },
    });
    expect(applied).toEqual([false]);
    expect(await handlers['settings.get'](undefined)).toEqual({ dreaming: { enabled: false, models: [] }, nextPrompt: { enabled: false } });
  });

  it('reads a settings file saved before the next-message switch as the switch on', async () => {
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'settings-domain-'));
    await mkdir(path.join(hostStorageRoot, 'host'), { recursive: true });
    await writeFile(path.join(hostStorageRoot, 'host', 'settings.json'), JSON.stringify({ dreaming: { enabled: true, models: [] } }));
    const { handlers } = await createSettingsDomain({ hostStorageRoot, adapters: [] } as unknown as HostContext);
    expect(await handlers['settings.get'](undefined)).toEqual(DEFAULT_SETTINGS);
  });
});

describe('Settings › MCP external-effect refusal (ADR-058 D6)', () => {
  const fake = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url));
  const server = (mode: string) => ({ command: process.execPath, args: [fake, mode] });
  const toolset = (mode: string): McpToolsetConfig => ({ mcpServers: { main: server(mode) } });

  it('reads serverInfo.name, and identifies nothing for a server that does not start, exits, or stays silent', async () => {
    await expect(Promise.all([...EXTERNAL_EFFECT_SERVER_NAMES, 'docs'].map(name => identifyMcpServer(server(name)))))
      .resolves.toEqual(['agent-browser', 'agent-desktop', 'cua-driver', 'byok-desktop-browser', 'byok-desktop-computer', 'docs']);
    const missing = path.join(tmpdir(), 'no-such-mcp-server');
    await expect(identifyMcpServer({ command: missing })).resolves.toBeUndefined();
    await expect(identifyMcpServer(server('--exit'))).resolves.toBeUndefined();
    const started = Date.now();
    await expect(identifyMcpServer(server('--silent'), 300)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
    // A command the SDK would refuse is never started.
    await expect(externalEffectRefusal({ rel: { config: { mcpServers: { main: { command: 'agent-browser', args: ['mcp'] } } } } })).resolves.toBeUndefined();
  });

  it('refuses each external-effect server before the daemon or the file sees it, and saves any other server', async () => {
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'mcp-refusal-'));
    onTestFinished(() => rm(hostStorageRoot, { recursive: true, force: true }));
    const store = mcpToolsetsStore(mcpToolsetsFile(hostStorageRoot));
    // A stub daemon: each reload installs the given ids under a new SDK revision.
    let revision = 0;
    let rows: { id: string; definitionRevision: string }[] = [];
    const reloads: (readonly string[])[] = [];
    const sdkRevision = () => `sha256:${String(revision).padStart(64, '0')}`;
    const daemon = {
      status: () => ({ toolsets: { revision: sdkRevision(), toolsets: rows } }),
      reloadMcpToolsets: (toolsets: Record<string, McpToolsetConfig>) => {
        reloads.push(Object.keys(toolsets));
        revision += 1;
        rows = Object.keys(toolsets).map(id => ({ id, definitionRevision: `def-${id}` }));
        return { previousRevision: '', revision: sdkRevision(), changed: true, toolsets: rows };
      },
    } as unknown as Pick<Daemon, 'status' | 'reloadMcpToolsets'>;
    const empty: McpToolsetsFile = { schemaVersion: 2, toolsets: {} };
    const controller = new McpToolsetsController(daemon, store, empty, vi.fn(), []);
    controller.bindPolicy({ bots: () => [], active: () => [], pluginToolsets: () => [] });

    let view = await controller.toolsets();
    for (const name of EXTERNAL_EFFECT_SERVER_NAMES) {
      const refused = await controller.saveToolset({ id: 'web', config: toolset(name), expectedRevision: view.revision });
      expect(refused).toEqual({
        ok: false, code: 'mcp_toolset_external_effect_server',
        message: `MCP toolset "web" server "main" is ${name}. Bots use browser and desktop control through the Host's isolated external-operations runner: turn them on or off in Settings › Browser and computer.`,
      });
    }
    expect(reloads).toEqual([]);
    await expect(store.read()).resolves.toEqual(empty);

    // An allowed name and a server that does not start both save: identification refuses, it does not gate on health.
    const docs = await controller.saveToolset({ id: 'docs', config: toolset('docs'), expectedRevision: view.revision });
    if (!docs.ok) throw new Error(docs.message);
    const broken = { mcpServers: { main: { command: path.join(hostStorageRoot, 'not-installed') } } };
    const saved = await controller.saveToolset({ id: 'later', config: broken, expectedRevision: docs.registry.revision });
    if (!saved.ok) throw new Error(saved.message);
    expect(saved.registry.toolsets.map(({ id }) => id)).toEqual(['docs', 'later']);
    expect(reloads).toEqual([['docs'], ['docs', 'later']]);

    // A hand-edited file goes through the same check on reload, and the installed registry stays.
    view = saved.registry;
    const written = JSON.parse(await readFile(store.file, 'utf8')) as McpToolsetsFile;
    await store.write({ ...written, toolsets: { ...written.toolsets, desk: { config: toolset('agent-desktop') } } });
    await expect(controller.reloadToolsets()).rejects.toMatchObject({
      code: 'method_failed', message: expect.stringContaining('MCP toolset "desk" server "main" is agent-desktop.'),
    });
    expect(await controller.toolsets()).toEqual(view);
    expect(reloads).toHaveLength(2);
  });
});

describe('Settings › MCP toolsets beside the plugin toolsets a Bot gets (#3400)', () => {
  it('keeps plugin toolsets out of a Bot\'s own selection and checks server names over both', async () => {
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'mcp-plugin-bots-'));
    onTestFinished(() => rm(hostStorageRoot, { recursive: true, force: true }));
    const store = mcpToolsetsStore(mcpToolsetsFile(hostStorageRoot));
    let revision = 0;
    let rows: { id: string; definitionRevision: string }[] = [];
    const sdkRevision = () => `sha256:${String(revision).padStart(64, '0')}`;
    const daemon = {
      status: () => ({ toolsets: { revision: sdkRevision(), toolsets: rows } }),
      reloadMcpToolsets: (toolsets: Record<string, McpToolsetConfig>) => {
        revision += 1;
        rows = Object.keys(toolsets).map(id => ({ id, definitionRevision: `def-${id}` }));
        return { previousRevision: '', revision: sdkRevision(), changed: true, toolsets: rows };
      },
    } as unknown as Pick<Daemon, 'status' | 'reloadMcpToolsets'>;
    const docs = { mcpServers: { docs: { command: '/opt/docs-mcp' } } };
    const file: McpToolsetsFile = { schemaVersion: 2, toolsets: { docs: { config: docs }, copy: { config: docs } } };
    const controller = new McpToolsetsController(daemon, store, file, vi.fn(), []);
    const plugin = 'p-0123abcd-renewals';
    // What the installed plugins give each Bot. `reader` stands for a Bot whose plugin toolset shares a server name
    // with one it selects itself, which the plugin reservations below keep from happening.
    const given: Record<string, readonly string[]> = { writer: [plugin], reader: ['docs'] };
    let bots = [{ id: 'writer', name: 'Writer', archived: false, toolsets: ['docs'] }];
    controller.bindPolicy({ bots: () => bots, active: () => [], pluginToolsets: botId => given[botId] ?? [] });
    await controller.replacePluginToolsets({ [plugin]: { exposure: 'direct', mcpServers: { [plugin]: { connectionId: 'c'.repeat(64) } } } });

    // A plugin toolset is never part of a Bot's own selection; its own selection saves beside it.
    expect(() => controller.checkBotToolsets([plugin], undefined, 'writer')).toThrow(`MCP toolset ${plugin} is not available for Bots`);
    expect(controller.checkBotToolsets(['docs'], undefined, 'writer')).toBeUndefined();
    expect(controller.checkBotToolsets([], undefined, 'writer')).toBeUndefined();

    // The server-name check covers what the Bot gets from its plugins, at its save and at a toolset save.
    expect(controller.checkBotToolsets(['copy'], undefined, 'reader')).toEqual({
      ok: false, code: 'mcp_toolset_server_name_collision', message: 'Selected toolsets share server name "docs"',
    });
    bots = [...bots, { id: 'reader', name: 'Reader', archived: false, toolsets: ['notes'] }];
    const view = await controller.toolsets();
    await expect(controller.saveToolset({ id: 'notes', config: docs, expectedRevision: view.revision }))
      .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_server_name_collision', bots: [{ id: 'reader', name: 'Reader' }] });
    // Once that Bot is archived, the toolset saves: a registered plugin toolset holds back no other save.
    bots = bots.map(bot => (bot.id === 'reader' ? { ...bot, archived: true } : bot));
    await expect(controller.saveToolset({ id: 'notes', config: docs, expectedRevision: view.revision })).resolves.toMatchObject({ ok: true });

    // No saved toolset can take a plugin toolset's id or server name, so the two never meet for real.
    const latest = await controller.toolsets();
    await expect(controller.saveToolset({ id: 'clash', config: { mcpServers: { [plugin]: { command: '/opt/x' } } }, expectedRevision: latest.revision }))
      .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_reserved_server' });
  });
});

describe('Settings › MCP observed tools', () => {
  it('shows what the servers listed for the committed definition, and null before a task probes them', async () => {
    const hostStorageRoot = await mkdtemp(path.join(tmpdir(), 'mcp-observed-tools-'));
    onTestFinished(() => rm(hostStorageRoot, { recursive: true, force: true }));
    const store = mcpToolsetsStore(mcpToolsetsFile(hostStorageRoot));
    const file: McpToolsetsFile = { schemaVersion: 2, toolsets: { docs: { config: { mcpServers: { main: { command: '/opt/docs-mcp' } } } } } };
    const revision = `sha256:${'1'.repeat(64)}`;
    let row: McpToolsetStatus = { id: 'docs', serverCount: 1, definitionRevision: `sha256:${'a'.repeat(64)}` };
    const daemon = {
      status: () => ({ toolsets: { revision, toolsets: [row] } }),
      reloadMcpToolsets: () => ({ previousRevision: revision, revision, changed: false, toolsets: [row] }),
    } as unknown as Pick<Daemon, 'status' | 'reloadMcpToolsets'>;
    const controller = new McpToolsetsController(daemon, store, file, vi.fn(), []);
    controller.bindPolicy({ bots: () => [], active: () => [], pluginToolsets: () => [] });

    expect((await controller.toolsets()).toolsets[0]).toMatchObject({ lifecycle: 'unobserved', observedTools: null });
    const observedTools = { observedAt: '2026-12-05T07:01:00.000Z', servers: { main: ['get_doc', 'list_docs'] } };
    row = { ...row, observedTools };
    // The SDK's tool list says nothing about the Host lifecycle.
    expect((await controller.toolsets()).toolsets[0]).toMatchObject({ lifecycle: 'unobserved', observedTools });
  });
});
