import { execFileSync, spawnSync, type ChildProcess, type spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as processTree from '../adapters/process-tree';
import { accessSync, chmodSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, promises as fs, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyEnvironment } from '../adapters/antigravity/agy-profile';
import { dshEnvironment } from '../adapters/dsh/dsh-profile';
import { projectPiMcpEnvironment } from '../adapters/pi/mcp-environment';
import { CursorAdapter, type CursorAdapterOptions } from '../adapters/cursor/cursor-adapter';
import { createCursorReaderEnvironment, prepareCursorExecutionEnvironment, sanitizeCursorExecutionEnv } from '../adapters/cursor/cursor-execution-environment';
import { CursorSession } from '../adapters/cursor/cursor-session';
import { cursorVersionToken } from '../adapters/cursor/cursor-version';
import { compareCursorCalVer, parseCursorCalVer } from '../runtime-version-order';
import { resolveCursorBin } from '../adapters/cursor/resolve-bin';
import { CURSOR_AUTH_ENV_NAMES, isCursorAuthEnvironmentName } from '../adapters/provider-credential-environment';
import { createRuntimeAdapters } from '../adapters/runtime-adapters';
import * as runtimeInvocation from '../adapters/runtime-invocation';
import * as jobObject from '../adapters/win32-job-object';
import { CURSOR_ASK_QUESTION_SKIP_OPTION_ID, CURSOR_SESSIONLESS_REPLIES, cursorSession } from '../runtime/cursor-acp-profile';
import { requireByokHost, runWithByokOarHost } from '../runtime/oar-host';
import { buildAllowlistedEnv } from '../runtime/environment';
import { observeAdmissionDetection } from '../runtime-detection';
import { RuntimeExecutionFailure } from '../runtime-failure';
import { spawnOwnedLineProcess } from '../runtime/owned-line-process';
import { SteerUnsupportedError, type Session, type RuntimeOperationStartInput, type RuntimeOperationInstructionStartInput, type RuntimeTaskInput } from '../types';
import { testExecutionScratch } from './fixtures/execution-scratch';
import { startPreparedOperation, type PreparedOperationResources } from './fixtures/prepared-operation';
import { scriptCommand } from './fixtures/script-command';
import { captureProcessIdentity, expectProcessNotLive } from './support/process-liveness';
import { resolveBunBin } from './support/test-bun-bin';

const AUTO = { lane: 'auto' } as const;
const TARGET = { lane: 'harness', harnessId: 'cursor', selection: { mode: 'device-default' } } as const;
const MODEL = { lane: 'harness', harnessId: 'cursor', selection: { mode: 'adapter-model', modelId: 'fixture-model' } } as const;
const VERSION = '2026.09.18-9a7762b';
const SESSION = 'cursor-fixture-session';
const LOGIN_FAILURE = { phase: 'start', retry: 'non-retryable', failure: { class: 'auth' }, message: expect.stringContaining('cursor-agent login') };
const fixture = path.join(import.meta.dirname, 'fixtures/fake-cursor-agent.mjs');
const { observeOwnedProcessTable } = processTree;
const { resolveRuntimeInvocation } = runtimeInvocation;
const sessions: Session[] = [];
const dirs: string[] = [];

afterEach(async () => {
  try { await Promise.all(sessions.splice(0).map(session => session.close())); }
  finally {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

interface Fact {
  argv?: string[];
  pid?: number;
  credentialNames?: string[];
  environmentNames?: string[];
  cursorDirs?: Record<string, string>;
  method?: string;
  params?: unknown;
  descendant?: number;
  permission?: unknown;
  planReply?: unknown;
  questionReply?: unknown;
  extensionReplies?: unknown[];
  terminal?: { result?: unknown; error?: { code: number } };
}

function setup(extra: Record<string, string> = {}, options: CursorAdapterOptions = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'cursor-'));
  dirs.push(cwd);
  const log = path.join(cwd, 'wire.jsonl');
  const bin = path.join(cwd, 'cursor-agent');
  // Node treats extensionless entrypoints as ESM when they contain imports.
  copyFileSync(fixture, bin);
  chmodSync(bin, 0o755);
  const env = { PATH: process.env.PATH ?? '', HOME: cwd, FAKE_CURSOR_LOG: log, ...extra };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const adapter = new CursorAdapter({ resolveBin: () => ({ command: bin, source: 'path' }),
    runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_CURSOR_*', 'CURSOR_*', 'cursor_*'] }, ...options });
  const facts = (): Fact[] => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Fact) : [];
  const start = async (offer: Partial<RuntimeTaskInput> = {}, resources: Partial<PreparedOperationResources> = {}) => {
    const session = await startPreparedOperation(adapter, { target: TARGET, instruction: 'go', ...offer }, { workspaceDir: cwd, env, agentHome: cwd, ...resources });
    sessions.push(session);
    return session;
  };
  return { cwd, bin, env, adapter, facts, start };
}

async function turn(session: Session) {
  const events = [];
  for await (const event of session.events) {
    events.push(event);
    if (event.type === 'turn_end') break;
  }
  return events;
}

const bun = resolveBunBin();
describe.skipIf(bun === undefined)('Cursor live qualification command with a fake CLI', () => {
  it.each([
    ['qualified', 'pass', 0],
    ['not-offered', `not offered by backend (Cursor CLI ${VERSION})`, 0],
    ['tool-only', 'fail', 1],
    ['permission-only', 'fail', 1],
    ['logged-out', 'not-run', 1],
  ] as const)('sanitizes launches and reports the %s result', (scenario, askQuestion, exitCode) => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'cursor-qualification-test-'));
    dirs.push(cwd);
    const log = path.join(cwd, 'wire.jsonl');
    const wrapper = path.join(cwd, 'fixture.mjs');
    const secret = 'opaque-test-credential';
    const account = 'test-account@example.invalid';
    writeFileSync(wrapper, `#!/usr/bin/env node
Object.assign(process.env, ${JSON.stringify({
      FAKE_CURSOR_LOG: log,
      FAKE_CURSOR_VERSION: `cursor-agent ${VERSION}\n${account} ${secret}`,
      FAKE_CURSOR_STATUS: JSON.stringify({ isAuthenticated: scenario !== 'logged-out', email: account, token: secret }),
      FAKE_CURSOR_LIVE_QUESTION: scenario,
    })});
await import(${JSON.stringify(pathToFileURL(fixture).href)});
`, { mode: 0o700 });
    const bin = scriptCommand(wrapper, cwd);
    const credentialNames = ['GITHUB_TOKEN', 'gh_token', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'cursor_api_key'];
    const runner = path.join(import.meta.dirname, 'runtime-contract/cursor-live.ts');
    const launched = spawnSync(bun!, ['--no-env-file', runner], {
      cwd, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, BYOK_CURSOR_BIN: bin, ...Object.fromEntries(credentialNames.map(name => [name, secret])) },
    });
    expect(launched.error).toBeUndefined();
    expect(launched.stderr).toBe('');
    expect(launched.status).toBe(exitCode);
    const authenticated = scenario !== 'logged-out';
    const afterDetection = authenticated ? 'pass' : 'not-run';
    expect(JSON.parse(launched.stdout)).toEqual({
      platform: process.platform, arch: process.arch, version: VERSION,
      checks: {
        authenticatedDetection: authenticated ? 'pass' : 'fail', admission: afterDetection,
        credentialedMcpRefusal: afterDetection, authenticatedTurn: afterDetection,
        askQuestion,
        processTreeCleanup: afterDetection, scratchCleanup: 'pass',
      },
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Fact);
    expect(calls.flatMap(({ argv }) => argv ? [argv] : [])).toEqual([
      ['--version'], ['acp', '--help'], ['status', '--format', 'json'],
      ...(authenticated ? [['--version'], ['acp', '--help'], ['--force', 'acp'], ['--force', 'acp'], ['--force', 'acp']] : []),
    ]);
    const denied = new Set(credentialNames.map(name => name.toUpperCase()));
    for (const call of calls.filter(({ argv }) => argv !== undefined)) {
      expect(call.environmentNames?.filter(name => denied.has(name.toUpperCase()))).toEqual([]);
    }
    expect(calls.some(({ method }) => method === 'authenticate')).toBe(false);
  }, 70_000);
});

describe.skipIf(process.platform === 'win32')('Cursor fake CLI', () => {
  it.each([
    ['authenticated', '{"status":"authenticated","isAuthenticated":true}', false, true],
    ['partially authenticated', '{"status":"partially-authenticated","isAuthenticated":false,"hasRefreshToken":true}', false, false],
    ['unauthenticated', '{"status":"unauthenticated","isAuthenticated":false}', false, false],
    ['malformed', '{not JSON', false, false],
    ['offline failure', '{"isAuthenticated":true}', true, false],
  ] as const)('reports %s status and skips status during admission', async (_label, status, nonzero, authPresent) => {
    const box = setup({ FAKE_CURSOR_STATUS: status, ...(nonzero ? { FAKE_CURSOR_STATUS_EXIT: '1' } : {}) });
    expect(await box.adapter.detect()).toMatchObject({ kind: 'available', version: VERSION, authPresent, executableSource: 'config', executablePath: box.bin });
    const detected = await observeAdmissionDetection(box.adapter);
    expect(detected).not.toHaveProperty('authPresent');
    expect(box.facts().flatMap(({ argv }) => argv ? [argv] : [])).toEqual([
      ['--version'], ['acp', '--help'], ['status', '--format', 'json'], ['--version'], ['acp', '--help'],
    ]);
  });

  it('uses the override, then cursor-agent on PATH, then the installer link and ignores bare agent', async () => {
    const { bin, cwd, env } = setup();
    const installer = path.join(cwd, '.local', 'bin', 'cursor-agent');
    mkdirSync(path.dirname(installer), { recursive: true });
    copyFileSync(bin, installer);
    copyFileSync(bin, path.join(cwd, 'agent'));
    const runtimeEnv = { ...env, PATH: cwd };
    vi.stubEnv('BYOK_CURSOR_BIN', `  ${path.join(cwd, 'agent')}  `);
    expect(resolveCursorBin(runtimeEnv)).toEqual({ command: path.join(cwd, 'agent'), source: 'env' });
    vi.stubEnv('BYOK_CURSOR_BIN', '   ');
    expect(resolveCursorBin(runtimeEnv)).toEqual({ command: bin, source: 'path' });
    rmSync(bin);
    expect(resolveCursorBin(runtimeEnv)).toEqual({ command: installer, source: 'path' });
    vi.stubEnv('HOME', cwd);
    expect(resolveCursorBin({ ...runtimeEnv, HOME: '' })).toEqual({ command: installer, source: 'path' });
    rmSync(installer);
    expect(() => resolveCursorBin(runtimeEnv)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it.each([['FAKE_CURSOR_NO_ACP', '1'], ['FAKE_CURSOR_VERSION', 'unexpected']])('refuses incompatible installations (%s=%s)', async (name, value) => {
    const { adapter } = setup({ [name]: value });
    await expect(adapter.detect()).resolves.toEqual({ kind: 'refused', reason: 'acp_unavailable' });
  });

  it('builds only when opted in and accepts a Host CalVer version policy', async () => {
    const box = setup({ FAKE_CURSOR_VERSION: `cursor-agent ${VERSION}` });
    const [adapter] = createRuntimeAdapters({ runtimeAllowlist: ['cursor'], runtimes: { cursor: {
      executable: box.bin, model: 'fixture-model', runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_CURSOR_*'] },
      versionPolicy: { minimumVersion: '2026.08.01-e9042b2', block: [{ kind: 'exact', version: VERSION }] },
    } } });
    expect(adapter?.descriptor).toMatchObject({ id: 'cursor', platforms: ['darwin', 'linux', 'win32'], defaultModelModes: ['adapter-model'], supportsEffort: true });
    expect(createRuntimeAdapters({}).map(({ descriptor }) => descriptor.id)).toEqual(['pi', 'claude', 'codex', 'agy']);
    await expect(adapter?.detect()).resolves.toMatchObject({ version: VERSION, versionVerdict: { state: 'block', minimumVersion: '2026.08.01-e9042b2', matched: VERSION } });
  });

  it('opens with picker metadata and user login, confirms model/effort, projects a turn and follows up', async () => {
    const box = setup();
    const imagePath = path.join(box.cwd, 'fixture.png');
    writeFileSync(imagePath, 'hello');
    const session = await box.start({ target: MODEL, effort: 'high', images: [{ path: imagePath, mediaType: 'image/png' }] });
    expect(session.capabilities?.images).toBe(true);
    expect(session.sessionRef).toBe(SESSION);
    expect(await turn(session)).toEqual(expect.arrayContaining([
      { type: 'message_draft_delta', text: 'hello ', startsMessage: false },
      expect.objectContaining({ type: 'tool_use', toolCallId: 'shell' }),
      expect.objectContaining({ type: 'tool_result', toolCallId: 'shell' }),
      { type: 'progress', text: 'world' }, { type: 'turn_end' },
    ]));
    await session.followUp({ target: MODEL, effort: 'high', instruction: 'second' });
    expect(await turn(session)).toContainEqual({ type: 'turn_end' });
    await expect(session.steer('steer')).rejects.toBeInstanceOf(SteerUnsupportedError);
    expect(box.facts().find(({ method }) => method === 'initialize')?.params).toMatchObject({ clientCapabilities: { terminal: false, _meta: { parameterizedModelPicker: true } } });
    expect(box.facts().filter(({ method }) => method === 'session/set_config_option').map(({ params }) => params)).toEqual([
      { sessionId: SESSION, configId: 'model', value: 'fixture-model' }, { sessionId: SESSION, configId: 'reasoning_effort', value: 'high' },
    ]);
    expect(box.facts().find(({ method }) => method === 'session/prompt')?.params).toMatchObject({ prompt: [
      { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }, { type: 'text', text: 'go' },
    ] });
    expect(box.facts().some(({ method }) => method === 'authenticate')).toBe(false);
  });

  it('opens and follows up on auto-lane offers with the configured device default', async () => {
    const box = setup({}, { model: 'fixture-model' });
    const session = await box.start({ target: AUTO });
    expect(await turn(session)).toContainEqual({ type: 'turn_end' });
    await session.followUp({ target: AUTO, instruction: 'auto follow-up' });
    expect(await turn(session)).toContainEqual({ type: 'turn_end' });
    expect(box.facts().filter(({ method }) => method === 'session/set_config_option').map(({ params }) => params)).toEqual([
      { sessionId: SESSION, configId: 'model', value: 'fixture-model' },
    ]);
  });

  it('refuses service tier and fallback in offers, sealed starts, and follow-ups', async () => {
    const box = setup();
    const { descriptor } = box.adapter;
    expect(descriptor).not.toHaveProperty('supportsServiceTier');
    expect(descriptor).not.toHaveProperty('supportsServiceTierFallback');
    const offer = { target: TARGET, instruction: 'go' };
    const tier = { serviceTier: 'fast', serviceTierFallback: 'default' } as const;
    const prepare = (requested: RuntimeTaskInput) => box.adapter.prepare({ offer: requested, descriptor, requiredToolsetIds: [] });
    for (const request of [{ ...offer, ...tier }, { ...offer, target: { ...TARGET, ...tier } }]) {
      await expect(prepare(request)).resolves.toMatchObject({ kind: 'reject', reason: 'Cursor does not support serviceTier', retryable: false });
    }
    expect(box.facts()).toHaveLength(0);
    await expect(box.start({}, { startTierOptions: tier })).rejects.toMatchObject({
      phase: 'start', retry: 'non-retryable', message: 'Cursor does not support serviceTier',
    });
    expect(box.facts().some(({ method }) => method === 'initialize')).toBe(false);
    const session = await box.start();
    await turn(session);
    await expect(session.followUp({ ...offer, ...tier })).rejects.toThrow('Cursor does not support serviceTier');
    expect(box.facts().filter(({ method }) => method === 'session/prompt')).toHaveLength(1);
  });

  it('refuses unsupported platforms before resolving a binary', async () => {
    const resolveBin = vi.fn();
    const { adapter } = setup({}, { resolveBin });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'freebsd' });
    try {
      await expect(adapter.detect()).resolves.toEqual({ kind: 'refused', reason: 'platform_unsupported' });
      expect(resolveBin).not.toHaveBeenCalled();
    } finally { Object.defineProperty(process, 'platform', platform); }
  });

  it('refuses image input when the CLI omits image capability', async () => {
    const box = setup({ FAKE_CURSOR_NO_IMAGES: '1' });
    const imagePath = path.join(box.cwd, 'fixture.png');
    writeFileSync(imagePath, 'hello');
    await expect(box.start({ images: [{ path: imagePath, mediaType: 'image/png' }] })).rejects.toMatchObject({ phase: 'start' });
    expect(box.facts().some(({ method }) => method === 'session/prompt')).toBe(false);
  });

  it('loads the same session and forwards uncredentialed MCP on both open paths', async () => {
    const box = setup();
    const mcpServers = { local: { command: 'tool', args: ['--stdio'], env: {} } };
    const fresh = await box.start({}, { mcpServers });
    await turn(fresh);
    await fresh.close();
    expect(existsSync(path.join(box.cwd, '.byok', 'cursor', 'acp-sessions', SESSION, 'store.db'))).toBe(true);
    const resumed = await box.start({ sessionRef: fresh.sessionRef }, { mcpServers });
    expect(resumed.sessionRef).toBe(fresh.sessionRef);
    expect(await turn(resumed)).not.toContainEqual({ type: 'progress', text: 'old reply' });
    const mcp = [{ name: 'local', command: 'tool', args: ['--stdio'], env: [] }];
    expect(box.facts().filter(({ method }) => method === 'session/new' || method === 'session/load').map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'session/new', params: { cwd: box.cwd, mcpServers: mcp } },
      { method: 'session/load', params: { sessionId: SESSION, cwd: box.cwd, mcpServers: mcp } },
    ]);
  });

  it('refuses invalid model and wrong model/effort readback before prompt', async () => {
    const box = setup({ FAKE_CURSOR_WRONG_MODEL: '1', FAKE_CURSOR_WRONG_EFFORT: '1' });
    const invalid = { ...MODEL, selection: { ...MODEL.selection, modelId: 'missing' } };
    const modelFailure = { phase: 'start', retry: 'non-retryable', failure: { class: 'model_unavailable' } };
    await expect(box.start({ target: invalid })).rejects.toMatchObject(modelFailure);
    await expect(box.start({ target: MODEL })).rejects.toMatchObject(modelFailure);
    await expect(box.start({ effort: 'high' })).rejects.toMatchObject({ phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' } });
    expect(box.facts().some(({ method }) => method === 'session/prompt')).toBe(false);
  });

  it('reads the catalog through owned ACP and strips Cursor credential and endpoint names from every subprocess', async () => {
    const credentials = Object.fromEntries(CURSOR_AUTH_ENV_NAMES.flatMap(name => [[name, 'ambient'], [name.toLowerCase(), 'alias']]));
    const ambientDirs = { CURSOR_CONFIG_DIR: '/cli-config', cursor_config_dir: '/cli-config-lower', CURSOR_DATA_DIR: '/cli-data', cursor_data_dir: '/cli-data-lower' };
    const box = setup({ ...credentials, ...ambientDirs });
    expect(CURSOR_AUTH_ENV_NAMES).toContain('CURSOR_WEBSITE_URL');
    const malformed = { 'CURSOR_API_KEY=alias': 'dummy', 'OPENAI_API_KEY=alias': 'dummy' };
    expect(sanitizeCursorExecutionEnv({ ...credentials, ...malformed, ...ambientDirs, SAFE_VAR: 'keep' })).toEqual({ SAFE_VAR: 'keep' });
    expect(buildAllowlistedEnv({ ambient: malformed, allow: ['CURSOR_*', 'OPENAI_*'] })).toEqual({});
    const { env, report } = await box.adapter.runtimeEnvironment();
    expect(report.removed).toEqual(expect.arrayContaining(Object.keys(credentials).map(name => ({ name, rule: 'deny' }))));
    for (const filtered of [env, agyEnvironment(credentials, box.cwd), dshEnvironment(credentials, box.cwd, 'read-only'), projectPiMcpEnvironment(credentials)]) {
      expect(Object.keys(filtered).filter(name => Object.hasOwn(credentials, name))).toEqual([]);
    }
    await box.adapter.detect();
    expect(await box.adapter.listModels()).toEqual({ kind: 'ok', models: [
      { id: 'default', displayName: 'Auto' },
      { id: 'fixture-model', displayName: 'Fixture', effortLevels: ['medium', 'high', 'extra-high'], defaultEffort: 'medium' },
    ] });
    await box.start({}, { env: { ...box.env, ...malformed } });
    const launches = box.facts().filter(({ argv }) => argv !== undefined);
    expect(launches.map(({ argv }) => argv)).toEqual([
      ['--version'], ['acp', '--help'], ['status', '--format', 'json'], ['--version'], ['--force', 'acp'],
      ['--version'], ['acp', '--help'], ['--force', 'acp'],
    ]);
    expect(launches.flatMap(({ credentialNames }) => credentialNames ?? []).filter(name => isCursorAuthEnvironmentName(name))).toEqual([]);
    // detect() keeps ambient CURSOR_CONFIG_DIR / CURSOR_DATA_DIR untouched for OS-managed login probes.
    for (const detectLaunch of launches.slice(0, 3)) {
      expect(detectLaunch.cursorDirs).toEqual(ambientDirs);
    }
    // listModels() isolates both directory vars in a temporary 0o700 dir and deletes it on close.
    for (const readerLaunch of launches.slice(3, 5)) {
      expect(Object.keys(readerLaunch.cursorDirs ?? {}).sort()).toEqual(['CURSOR_CONFIG_DIR', 'CURSOR_DATA_DIR']);
      const configDir = readerLaunch.cursorDirs?.CURSOR_CONFIG_DIR;
      expect(configDir).toBeTruthy();
      expect(configDir).not.toBe('/cli-config');
      expect(existsSync(path.dirname(configDir!))).toBe(false);
    }
    // start() isolates both directory vars per execution rather than inheriting ambient values.
    const startLaunch = launches[7]!;
    expect(Object.keys(startLaunch.cursorDirs ?? {}).sort()).toEqual(['CURSOR_CONFIG_DIR', 'CURSOR_DATA_DIR']);
    expect(startLaunch.cursorDirs?.CURSOR_CONFIG_DIR).not.toBe('/cli-config');
    expect(startLaunch.cursorDirs?.CURSOR_DATA_DIR).not.toBe('/cli-data');
    expect(box.facts().some(({ method }) => method === 'authenticate')).toBe(false);
  });

  it('isolates CURSOR_CONFIG_DIR and CURSOR_DATA_DIR per execution, links acp-sessions into canonicalHome, and omits the link without an Agent home', async () => {
    const box = setup({ CURSOR_CONFIG_DIR: '/ambient-config', cursor_data_dir: '/ambient-data' });
    const session = await box.start();
    const firstLaunch = box.facts().find(({ argv }) => argv?.join(' ') === '--force acp')!;
    const firstConfig = firstLaunch.cursorDirs?.CURSOR_CONFIG_DIR!;
    const firstData = firstLaunch.cursorDirs?.CURSOR_DATA_DIR!;
    expect(statSync(firstConfig).mode & 0o777).toBe(0o700);
    expect(statSync(firstData).mode & 0o777).toBe(0o700);
    const storeDir = path.join(box.cwd, '.byok', 'cursor', 'acp-sessions');
    const sessionLink = path.join(firstConfig, 'acp-sessions');
    expect(lstatSync(sessionLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(sessionLink)).toBe(storeDir);
    expect(statSync(storeDir).mode & 0o777).toBe(0o700);
    await turn(session);
    await session.close();
    expect(existsSync(firstConfig)).toBe(false);
    expect(existsSync(storeDir)).toBe(true);

    // Ephemeral non-Agent execution without canonicalHome keeps acp-sessions inside scratch without a symlink.
    const ephemeral = await box.start({}, { agentHome: undefined });
    const secondLaunch = box.facts().filter(({ argv }) => argv?.join(' ') === '--force acp')[1]!;
    const secondConfig = secondLaunch.cursorDirs?.CURSOR_CONFIG_DIR!;
    const ephemeralStore = path.join(secondConfig, 'acp-sessions');
    expect(statSync(secondConfig).mode & 0o777).toBe(0o700);
    expect(lstatSync(ephemeralStore).isDirectory()).toBe(true);
    expect(lstatSync(ephemeralStore).isSymbolicLink()).toBe(false);
    expect(existsSync(path.join(ephemeralStore, SESSION, 'store.db'))).toBe(true);
    await turn(ephemeral);
    await ephemeral.close();
    expect(existsSync(secondConfig)).toBe(false);
  });

  it('fails closed before opening ACP on missing home, unsafe sessionRef, missing or symlinked session dirs, or symlinked acp-sessions', async () => {
    const box = setup();
    await expect(box.start({ sessionRef: SESSION }, { agentHome: undefined })).rejects.toMatchObject({
      phase: 'start', retry: 'non-retryable', message: expect.stringContaining('canonical Agent home'),
    });
    for (const badRef of ['', '.', '..', '../escape', 'nested/id', 'bad\\id', 'bad\0id']) {
      await expect(box.start({ sessionRef: badRef })).rejects.toMatchObject({
        phase: 'start', retry: 'non-retryable', message: expect.stringContaining('single safe path segment'),
      });
    }
    await expect(box.start({ sessionRef: 'missing-session' })).rejects.toMatchObject({
      phase: 'start', retry: 'non-retryable', message: expect.stringContaining('does not exist'),
    });
    const outside = mkdtempSync(path.join(os.tmpdir(), 'cursor-outside-'));
    dirs.push(outside);
    const storeRoot = path.join(box.cwd, '.byok', 'cursor', 'acp-sessions');
    symlinkSync(outside, path.join(storeRoot, 'linked-session'));
    await expect(box.start({ sessionRef: 'linked-session' })).rejects.toMatchObject({
      phase: 'start', retry: 'non-retryable', message: expect.stringContaining('not a real directory'),
    });
    writeFileSync(path.join(storeRoot, 'file-session'), 'not-a-dir');
    await expect(box.start({ sessionRef: 'file-session' })).rejects.toMatchObject({
      phase: 'start', retry: 'non-retryable', message: expect.stringContaining('not a real directory'),
    });
    const cursorRoot = path.join(box.cwd, '.byok', 'cursor');
    rmSync(storeRoot, { recursive: true, force: true });
    symlinkSync(outside, path.join(cursorRoot, 'acp-sessions'));
    await expect(box.start()).rejects.toMatchObject({ phase: 'start', retry: 'non-retryable' });
    expect(box.facts().some(({ argv }) => argv?.join(' ') === '--force acp')).toBe(false);
  });

  it('cleans up the isolated listModels reader directory even when discovery fails', async () => {
    const box = setup({ FAKE_CURSOR_LOGGED_OUT: '1' });
    await expect(box.adapter.listModels()).resolves.toEqual({ kind: 'unauthenticated' });
    const readerLaunch = box.facts().find(({ argv }) => argv?.join(' ') === '--force acp')!;
    const readerConfig = readerLaunch.cursorDirs?.CURSOR_CONFIG_DIR!;
    expect(existsSync(path.dirname(readerConfig))).toBe(false);
  });

  it('accepts an 83-character CURSOR_DATA_DIR and fails closed at 84 characters before creating directories or session links', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cursor-len-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    mkdirSync(home);
    const padLength = 83 - 'cursor-data'.length - 1 - root.length - 1;
    expect(padLength).toBeGreaterThan(0);
    const sdk83 = path.join(root, 'a'.repeat(padLength));
    const sdk84 = path.join(root, 'b'.repeat(padLength + 1));
    mkdirSync(sdk83);
    mkdirSync(sdk84);

    const failure = await prepareCursorExecutionEnvironment({
      env: {}, sdkDir: sdk84, canonicalHome: home, sessionRef: undefined,
    }).catch(error => error);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({
      phase: 'start',
      retry: 'non-retryable',
      message: expect.stringMatching(/CURSOR_DATA_DIR.*83.*84.*DaemonConfig\.storage\.scratchRoot/),
    });
    expect(existsSync(path.join(sdk84, 'cursor-config'))).toBe(false);
    expect(existsSync(path.join(sdk84, 'cursor-data'))).toBe(false);
    expect(existsSync(path.join(home, '.byok', 'cursor', 'acp-sessions'))).toBe(false);

    const env83 = await prepareCursorExecutionEnvironment({
      env: {}, sdkDir: sdk83, canonicalHome: home, sessionRef: undefined,
    });
    expect(env83.CURSOR_DATA_DIR).toBe(path.join(sdk83, 'cursor-data'));
    expect(env83.CURSOR_DATA_DIR!.length).toBe(83);
    expect(statSync(env83.CURSOR_CONFIG_DIR!).mode & 0o777).toBe(0o700);
    expect(statSync(env83.CURSOR_DATA_DIR!).mode & 0o777).toBe(0o700);
    expect(lstatSync(path.join(env83.CURSOR_CONFIG_DIR!, 'acp-sessions')).isSymbolicLink()).toBe(true);
  });

  it('keeps createCursorReaderEnvironment in a 51-char os.tmpdir() and falls back to a short POSIX temp root at 57 chars', async () => {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cr-')));
    dirs.push(base);
    const pad51 = 51 - base.length - 1;
    expect(pad51).toBeGreaterThan(0);
    const tmp51 = path.join(base, 'a'.repeat(pad51));
    const tmp57 = path.join(base, 'b'.repeat(pad51 + 6));
    mkdirSync(tmp51);
    mkdirSync(tmp57);
    const shortRoot = realpathSync(process.platform === 'darwin' ? '/private/tmp' : '/tmp');

    for (const [candidateTmp, expectedParent] of [[tmp51, tmp51], [tmp57, shortRoot]] as const) {
      vi.spyOn(os, 'tmpdir').mockReturnValue(candidateTmp);
      const reader = await createCursorReaderEnvironment({ SAFE_VAR: 'keep', CURSOR_DATA_DIR: '/ambient' });
      const readerRoot = path.dirname(reader.env.CURSOR_DATA_DIR!);
      try {
        expect(path.dirname(readerRoot)).toBe(expectedParent);
        expect(reader.env.CURSOR_DATA_DIR!.length).toBeLessThanOrEqual(83);
        expect(statSync(readerRoot).mode & 0o777).toBe(0o700);
        expect(statSync(reader.env.CURSOR_CONFIG_DIR!).mode & 0o777).toBe(0o700);
        expect(statSync(reader.env.CURSOR_DATA_DIR!).mode & 0o777).toBe(0o700);
        expect(reader.env.SAFE_VAR).toBe('keep');
      } finally {
        await reader.close();
      }
      expect(existsSync(readerRoot)).toBe(false);
    }
  });

  it('reports missing login for create, resume and model discovery without starting authentication', async () => {
    const box = setup({ FAKE_CURSOR_LOGGED_OUT: '1' });
    await expect(box.start()).rejects.toMatchObject(LOGIN_FAILURE);
    mkdirSync(path.join(box.cwd, '.byok', 'cursor', 'acp-sessions', SESSION), { recursive: true });
    await expect(box.start({ sessionRef: SESSION })).rejects.toMatchObject(LOGIN_FAILURE);
    await expect(box.adapter.listModels()).resolves.toEqual({ kind: 'unauthenticated' });
    expect(box.facts().some(({ method }) => method === 'authenticate')).toBe(false);
  });

  it('answers non-blocking sessionless vendor extension requests structurally and finishes the turn', async () => {
    const box = setup();
    const session = await box.start({ instruction: 'extensions' });
    expect(await turn(session)).toContainEqual({ type: 'turn_end' });
    expect(box.facts()).toContainEqual({
      extensionReplies: [
        CURSOR_SESSIONLESS_REPLIES['cursor/update_todos'],
        CURSOR_SESSIONLESS_REPLIES['cursor/task'],
        CURSOR_SESSIONLESS_REPLIES['cursor/generate_image'],
      ],
    });
  });

  it('normalizes auto model and xhigh effort in Cursor ACP dialect config options', async () => {
    const box = setup();
    const session = await box.start({
      target: { lane: 'harness', harnessId: 'cursor', selection: { mode: 'adapter-model', modelId: 'auto' } },
      effort: 'xhigh',
    });
    expect(await turn(session)).toContainEqual({ type: 'turn_end' });
    const configCalls = box.facts().filter(({ method }) => method === 'session/set_config_option').map(({ params }) => params);
    expect(configCalls).toContainEqual(expect.objectContaining({ configId: 'model', value: 'default' }));
    expect(configCalls).toContainEqual(expect.objectContaining({ configId: 'reasoning_effort', value: 'extra-high' }));
  });

  it.each([
    ['plan', 'planReply', 'rejected'],
    ['question', 'questionReply', 'skipped'],
  ] as const)('answers the Cursor %s request and fails the turn closed', async (instruction, fact, outcome) => {
    const box = setup();
    const session = await box.start({ instruction });
    await expect(turn(session)).rejects.toMatchObject({ phase: 'run', retry: 'non-retryable' });
    expect(box.facts().find(entry => entry[fact] !== undefined)?.[fact]).toEqual({ outcome: { outcome } });
  });

  it('selects an explicit skip in a native question permission request', async () => {
    const fallbackBox = setup();
    const fallbackSession = await fallbackBox.start({ instruction: 'question-permission-fallback' });
    await expect(turn(fallbackSession)).rejects.toMatchObject({ phase: 'run', retry: 'non-retryable' });
    expect(fallbackBox.facts()).toContainEqual({ permission: { outcome: { outcome: 'cancelled' } } });

    const skipBox = setup({ FAKE_CURSOR_QUESTION_SKIP_OPTION: '1' });
    const skipSession = await skipBox.start({ instruction: 'question-permission-fallback' });
    await expect(turn(skipSession)).rejects.toMatchObject({ phase: 'run', retry: 'non-retryable' });
    expect(skipBox.facts()).toContainEqual({ permission: { outcome: { outcome: 'selected', optionId: CURSOR_ASK_QUESTION_SKIP_OPTION_ID } } });
  });

  it('refuses a reverse terminal request without spawning a terminal', async () => {
    const box = setup();
    const session = await box.start({ instruction: 'terminal' });
    expect(await turn(session)).toContainEqual({ type: 'turn_end' });
    const terminal = box.facts().find(fact => fact.terminal)?.terminal;
    expect(terminal?.error?.code).toBe(-32601);
    expect(terminal?.result).toBeUndefined();
  });

  it('fails closed if end_turn follows a blocked interaction even while interrupting, while native cancelled turns stay clean', async () => {
    const boxEndTurn = setup({ FAKE_CURSOR_END_TURN_ON_CANCEL: '1' });
    const endTurnSession = await boxEndTurn.start({ instruction: 'plan-on-cancel' });
    await vi.waitFor(() => expect(boxEndTurn.facts()).toContainEqual({ planReply: CURSOR_SESSIONLESS_REPLIES['cursor/create_plan'] }));
    await endTurnSession.interrupt();
    await expect(turn(endTurnSession)).rejects.toMatchObject({
      phase: 'run', retry: 'non-retryable', message: expect.stringContaining('cursor/create_plan'),
    });

    const boxCancel = setup();
    const cancelSession = await boxCancel.start({ instruction: 'plan-on-cancel' });
    await vi.waitFor(() => expect(boxCancel.facts()).toContainEqual({ planReply: CURSOR_SESSIONLESS_REPLIES['cursor/create_plan'] }));
    await cancelSession.interrupt();
    expect(await turn(cancelSession)).toContainEqual({ type: 'turn_end' });
  });

  it('cancels unexpected permissions and fails closed on both cancelled and end_turn replies', async () => {
    const box = setup();
    const session = await box.start({ instruction: 'permission' });
    await expect(turn(session)).rejects.toMatchObject({ phase: 'run', retry: 'non-retryable' });
    expect(box.facts()).toContainEqual({ permission: { outcome: { outcome: 'cancelled' } } });

    const endTurnBox = setup({ FAKE_CURSOR_PERMISSION_END_TURN: '1' });
    const endTurnSession = await endTurnBox.start({ instruction: 'permission' });
    await expect(turn(endTurnSession)).rejects.toMatchObject({ phase: 'run', retry: 'non-retryable' });
    expect(endTurnBox.facts()).toContainEqual({ permission: { outcome: { outcome: 'cancelled' } } });
  });

  it('aborts a live prompt using session/cancel and reports unexpected child exit', async () => {
    const box = setup();
    const session = await box.start({ instruction: 'wait' });
    await session.interrupt();
    expect(await turn(session)).toContainEqual({ type: 'turn_end' });
    expect(box.facts().some(({ method }) => method === 'session/cancel')).toBe(true);
    await session.followUp({ target: TARGET, instruction: 'exit' });
    await expect(turn(session)).rejects.toMatchObject({ failure: { class: 'runtime_exited' } });
  });

  it('disposes the Cursor process group and its tool child', async () => {
    const box = setup();
    const session = await box.start({ instruction: 'tree' });
    await vi.waitFor(() => expect(box.facts().find(({ descendant }) => descendant)).toBeDefined());
    const child = captureProcessIdentity(box.facts().find(({ descendant }) => descendant)!.descendant!);
    const cli = captureProcessIdentity(box.facts().find(({ argv }) => argv?.join(' ') === '--force acp')!.pid!);
    await session.close();
    expectProcessNotLive(child);
    expectProcessNotLive(cli);
  });

  it('remembers a detached child before native session close reparents it', async () => {
    const box = setup({ FAKE_CURSOR_SESSION_CLOSE: '1' });
    const session = await box.start({ instruction: 'detached-tree' });
    await turn(session);
    const child = captureProcessIdentity(box.facts().find(({ descendant }) => descendant)!.descendant!);
    const cli = box.facts().find(({ argv }) => argv?.join(' ') === '--force acp')!.pid!;
    try {
      expect(observeOwnedProcessTable().table.get(child.pid)).toMatchObject({ ppid: cli, pgid: child.pid });
      await session.close();
      expect(box.facts().some(({ method }) => method === 'session/close')).toBe(true);
      expectProcessNotLive(child);
    } finally {
      const current = observeOwnedProcessTable().table.get(child.pid);
      if (current !== undefined && current.start === child.start && current.zombie !== true) process.kill(child.pid, 'SIGKILL');
    }
  });

  it('uses the shared 10 second ACP cancel fallback if the child ignores cancel', async () => {
    const box = setup({ FAKE_CURSOR_IGNORE_CANCEL: '1' });
    const session = await box.start({ instruction: 'wait' });
    const nativeTimer = globalThis.setTimeout;
    const observed = vi.fn();
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
      if (ms === 10_000) observed();
      return nativeTimer(fn, ms === 10_000 ? 50 : ms, ...args);
    });
    await session.interrupt();
    expect(observed).toHaveBeenCalled();
    await expect(turn(session)).rejects.toMatchObject({ failure: { class: 'runtime_exited' } });
  });

  it('reuses shared ACP queue and withdraw without sending a withdrawn prompt', async () => {
    const box = setup();
    const scratch = await testExecutionScratch();
    const raw = await runWithByokOarHost({ spawnLineProcess: spawnOwnedLineProcess }, () => cursorSession(
      { kind: 'available', via: 'executable', command: box.bin },
      { cwd: box.cwd, env: { ...box.env, ...scratch.env }, retainedBytes: 1_000_000 },
    ));
    const withdrawId = '00000000-0000-4000-8000-000000000001';
    const keepId = '00000000-0000-4000-8000-000000000002';
    try {
      await raw.prompt('wait');
      await expect(raw.queue('withdrawn', { inputId: withdrawId })).resolves.toMatchObject({ response: { body: { kind: 'accepted' } } });
      await expect(raw.withdraw?.(withdrawId)).resolves.toMatchObject({ response: { body: { kind: 'accepted' } } });
      await expect(raw.queue('queued', { inputId: keepId })).resolves.toMatchObject({ response: { body: { kind: 'accepted' } } });
      await raw.abort();
      await vi.waitFor(() => expect(box.facts().filter(({ method }) => method === 'session/prompt').map(({ params }) => params)).toMatchObject([
        { prompt: [{ type: 'text', text: 'wait' }] }, { prompt: [{ type: 'text', text: 'queued' }] },
      ]));
      expect(raw.steer).toBeUndefined();
      expect(raw.records()).toContainEqual(expect.objectContaining({ kind: 'frame', body: expect.objectContaining({
        events: expect.arrayContaining([expect.objectContaining({ kind: 'reasoning', content: { kind: 'text', text: 'working' } })]),
      }) }));
    } finally {
      await raw.dispose();
      await scratch.release();
    }
  });

  it('intercepts and records cursor/create_plan and cursor/ask_question through cursorSession', async () => {
    const box = setup();
    const scratch = await testExecutionScratch();
    const raw = await runWithByokOarHost({ spawnLineProcess: spawnOwnedLineProcess }, () => cursorSession(
      { kind: 'available', via: 'executable', command: box.bin },
      { cwd: box.cwd, env: { ...box.env, ...scratch.env }, retainedBytes: 1_000_000 },
    ));
    try {
      const promptDoneCount = () => raw.records().filter(record => record.kind === 'frame'
        && (record.body as { type?: string }).type === 'session/prompt').length;
      await raw.prompt('plan');
      await vi.waitFor(() => {
        expect(raw.records()).toContainEqual(expect.objectContaining({
          kind: 'frame',
          body: expect.objectContaining({ type: 'cursor/create_plan' }),
        }));
        expect(promptDoneCount()).toBe(1);
      });
      await raw.prompt('question');
      await vi.waitFor(() => {
        expect(raw.records()).toContainEqual(expect.objectContaining({
          kind: 'frame',
          body: expect.objectContaining({ type: 'cursor/ask_question' }),
        }));
        expect(promptDoneCount()).toBe(2);
      });
      expect(box.facts()).toContainEqual({ planReply: CURSOR_SESSIONLESS_REPLIES['cursor/create_plan'] });
      expect(box.facts()).toContainEqual({ questionReply: CURSOR_SESSIONLESS_REPLIES['cursor/ask_question'] });
    } finally {
      await raw.dispose();
      await scratch.release();
    }
  });

  it('refuses credentialed MCP in prepare and a changed credentialed authority at start before opening ACP', async () => {
    const box = setup();
    const offer = { target: TARGET, instruction: 'go' };
    const admission = { offer, descriptor: box.adapter.descriptor, requiredToolsetIds: [] };
    for (const credential of [{ env: { TOKEN: 'secret' } }, { headers: { Authorization: 'secret' } }]) {
      const mcpServers = { server: { command: 'tool', ...credential } };
      await expect(box.adapter.prepare({ ...admission, mcpServers })).resolves.toMatchObject({ kind: 'reject', retryable: false });
    }
    expect(box.facts()).toHaveLength(0);
    const prepared = await box.adapter.prepare(admission);
    if (prepared.kind !== 'prepared') throw new Error(prepared.reason);
    const scratch = await testExecutionScratch();
    try {
      const input: RuntimeOperationInstructionStartInput = { kind: 'instruction', instruction: 'go', scratch, env: box.env,
        manifest: { taskId: 'cursor-start', runtimeId: 'cursor', descriptor: box.adapter.descriptor,
          selection: TARGET.selection, requiredToolsetIds: [], requiredSkillIds: [], cwd: box.cwd, workspace: { workspaceDir: box.cwd }, forwardedEnvironmentNames: [] } };
      const unsupported: ReadonlyArray<Partial<RuntimeOperationStartInput> | Record<string, unknown>> = [
        { toolAuthorization: {} }, { approvalChannel: {} }, { systemPrompt: 'system' }, { appendSystemPrompt: 'append' },
        { outputSchema: {} }, { launchArgs: ['invalid'] }, { fork: {} }, { serviceTier: 'fast' }, { serviceTierFallback: 'default' },
        { nativeInteractions: {} }, { kind: 'prepared' }, { mcpServers: { local: { command: 'tool', env: { TOKEN: 'secret' } } } },
        { manifest: { ...input.manifest, homeAccess: 'memory-reader' } },
      ];
      for (const option of unsupported) {
        await expect(prepared.operation.start({ ...input, ...option } as RuntimeOperationStartInput)).rejects.toMatchObject({ phase: 'start', retry: 'non-retryable' });
      }
      expect(box.facts().some(({ argv }) => argv?.join(' ') === '--force acp')).toBe(false);
    } finally {
      await scratch.release();
    }
  });
});

describe('Cursor CalVer version helpers', () => {
  it('parses valid Cursor CalVer tokens and skips invalid or suffixed tokens during extraction', () => {
    expect(parseCursorCalVer('2024.02.29-E9042B2a')).toEqual({
      year: 2024, month: 2, day: 29, sha: 'e9042b2a', token: '2024.02.29-E9042B2a',
    });
    expect(cursorVersionToken('2026.11.22-e9042b2-dev')).toBeUndefined();
    expect(cursorVersionToken('2026.11.22-e9042b2+local')).toBeUndefined();
    expect(cursorVersionToken('2026.02.30-9a7762b cursor-agent 2026.11.22-e9042b2-dev 2026.11.22-e9042b2')).toBe('2026.11.22-e9042b2');
  });

  it.each([
    ['non-CalVer string', '1.2.3'],
    ['short SHA', '2026.11.22-e9042b'],
    ['non-hex SHA', '2026.11.22-e9042bz'],
    ['unpadded month', '2026.9.18-9a7762b'],
    ['month 00', '2026.00.18-9a7762b'],
    ['month 13', '2026.13.01-9a7762b'],
    ['day 00', '2026.11.00-9a7762b'],
    ['February 30', '2026.02.30-9a7762b'],
    ['non-leap February 29', '2026.02.29-9a7762b'],
    ['April 31', '2026.04.31-9a7762b'],
    ['surrounding text', 'cursor-agent 2026.11.22-e9042b2'],
  ] as const)('rejects invalid CalVer token (%s)', (_label, token) => {
    expect(parseCursorCalVer(token)).toBeUndefined();
  });

  it('compares CalVer dates and marks same-day differing SHAs non-comparable', () => {
    expect(compareCursorCalVer('2026.09.18-9a7762b', '2026.11.22-e9042b2')).toBe(-1);
    expect(compareCursorCalVer('2026.11.23-1111111', '2026.11.22-e9042b2')).toBe(1);
    expect(compareCursorCalVer('2026.11.22-E9042B2', '2026.11.22-e9042b2')).toBe(0);
    expect(compareCursorCalVer('2026.11.22-aaaaaaa', '2026.11.22-e9042b2')).toBe('same-day-different-build');
    expect(compareCursorCalVer('2026.02.30-aaaaaaa', '2026.11.22-e9042b2')).toBeUndefined();
  });
});

describe('Cursor on Windows', () => {
  it('resolves a PATH shim without a shell and finds the native installer executable off PATH', () => {
    vi.stubEnv('BYOK_CURSOR_BIN', undefined);
    const shim = 'C:\\CLI Tools\\cursor-agent.cmd';
    const native = 'D:\\User Data\\cursor-agent\\cursor-agent.exe';
    const env = { Path: '"C:\\CLI Tools"', Pathext: '.CMD;.EXE', LOCALAPPDATA: 'D:\\User Data' };
    const host: runtimeInvocation.RuntimeInvocationHost = {
      platform: 'win32', env, isFile: file => [shim, native].includes(file), isExecutable: () => false,
      readFile: () => ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL',
        'CALL :find_dp0', '"%dp0%\\bin\\cursor-agent.exe"   %*', ''].join('\r\n'),
    };
    const resolved = resolveCursorBin(env, host);
    expect(resolved).toEqual({ command: shim, source: 'path' });
    expect(resolveRuntimeInvocation(resolved.command, host)).toEqual({
      command: 'C:\\CLI Tools\\bin\\cursor-agent.exe', args: [], executable: shim,
    });
    const noPath = { ...env, Path: '' };
    const installer = resolveCursorBin(noPath, { ...host, env: noPath });
    expect(resolveRuntimeInvocation(installer.command, host)).toEqual({ command: native, args: [], executable: native });
  });

  it('assigns the ACP child to a Windows job and releases it on close, not on interrupt', async () => {
    const cwd = 'D:\\Workspace';
    const bin = 'D:\\Cursor\\cursor-agent.exe';
    const releaseScratch = vi.fn(async () => {});
    const input: RuntimeOperationInstructionStartInput = { kind: 'instruction', instruction: 'wait', env: {},
      scratch: { token: 'test', sdkDir: cwd, runtimeDir: cwd, env: { TMPDIR: cwd, TEMP: cwd, TMP: cwd }, release: releaseScratch },
      manifest: { taskId: 'cursor-windows', runtimeId: 'cursor', descriptor: new CursorAdapter().descriptor,
        selection: TARGET.selection, requiredToolsetIds: [], requiredSkillIds: [], cwd, workspace: { workspaceDir: cwd }, forwardedEnvironmentNames: [] } };
    const session = new CursorSession(input, cwd, undefined, undefined, 1_000);
    const child = Object.assign(new EventEmitter(), {
      pid: 0x7fffffff, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    }) as unknown as ChildProcess;
    const spawnFn = vi.fn(() => { queueMicrotask(() => child.emit('spawn')); return child; }) as typeof spawn;
    const releaseJob = vi.fn();
    const assign = vi.spyOn(jobObject, 'assignOwnedProcessToJob').mockResolvedValue({ release: releaseJob });
    const dispose = processTree.disposeOwnedProcessTree;
    vi.spyOn(processTree, 'disposeOwnedProcessTree').mockImplementation(options => dispose({ ...options,
      killFn: () => { throw Object.assign(new Error('process exited'), { code: 'ESRCH' }); },
      spawnFn: (() => {
        const taskkill = new EventEmitter() as ChildProcess;
        queueMicrotask(() => { child.emit('close', 0); taskkill.emit('close', 0); });
        return taskkill;
      }) as typeof spawn,
    }));
    vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    vi.spyOn(runtimeInvocation, 'runtimeInvocationHost').mockImplementation(env => ({
      platform: 'win32', env, isFile: file => file === bin, isExecutable: () => false, readFile: () => '',
    }));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      await session.open(async (installation, options) => {
        const host = requireByokHost('cursor test');
        const cleanEnv = Object.fromEntries(Object.entries(options.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        const transport = host.spawnLineProcess!(installation.command, ['--force', 'acp'], { cwd: options.cwd, env: cleanEnv });
        await transport.spawned;
        const accepted = async () => ({ response: { body: { kind: 'accepted' } } });
        host.onReady?.(SESSION);
        return { id: SESSION, capabilities: { images: false }, prompt: accepted, queue: accepted, records: () => [],
          dispose: async () => {}, abort: async () => {
            host.onRecord?.({ seq: 1, sessionId: SESSION, agentPath: [], kind: 'frame',
              body: { events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }] } });
            return accepted();
          } };
      }, bin, { spawnFn, nativeAssetRoot: 'D:\\SDK Assets' }, 1024);
      expect(assign).toHaveBeenCalledWith(child.pid, { nativeAssetRoot: 'D:\\SDK Assets' });
      expect(releaseJob).not.toHaveBeenCalled();
      await session.prompt(input.instruction);
      await session.interrupt();
      expect(releaseJob).not.toHaveBeenCalled();
      await session.close();
      expect(releaseJob).toHaveBeenCalledTimes(1);
      expect(releaseScratch).toHaveBeenCalledTimes(1);
    } finally {
      try { await session.close(); }
      finally { Object.defineProperty(process, 'platform', platform); }
    }
  });

  it('allocates drive-letter scratch paths beyond the POSIX length limit', async () => {
    const mkdir = vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    const sdkDir = `D:/BYOK Scratch/${'x'.repeat(90)}`;
    await expect(prepareCursorExecutionEnvironment({ env: {}, sdkDir, canonicalHome: 'D:\\Agent Home', sessionRef: 'session:stream' }, 'win32'))
      .rejects.toThrow('Cursor sessionRef must be a single safe path segment');
    expect(mkdir).not.toHaveBeenCalled();
    const env = await prepareCursorExecutionEnvironment({ env: {}, sdkDir, canonicalHome: undefined, sessionRef: undefined }, 'win32');
    expect(env).toEqual({
      CURSOR_CONFIG_DIR: `D:\\BYOK Scratch\\${'x'.repeat(90)}\\cursor-config`,
      CURSOR_DATA_DIR: `D:\\BYOK Scratch\\${'x'.repeat(90)}\\cursor-data`,
    });
    expect(mkdir.mock.calls.map(([dir]) => dir)).toEqual([env.CURSOR_CONFIG_DIR, env.CURSOR_DATA_DIR]);
  });
});

function isExecutableFile(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    accessSync(candidate, fsConstants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function detectRealCursorBin(): string | undefined {
  if (process.platform === 'win32') return undefined;
  const direct = [
    process.env.BYOK_CURSOR_BIN?.trim(),
    path.join(os.homedir(), '.local', 'bin', 'cursor-agent'),
  ];
  for (const candidate of direct) {
    if (isExecutableFile(candidate)) return candidate;
  }
  try {
    const resolved = resolveCursorBin(process.env).command;
    return isExecutableFile(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

const REAL_CURSOR_BIN = detectRealCursorBin();

describe('Cursor live binary pre-auth ACP handshake', () => {
  it.skipIf(!REAL_CURSOR_BIN)('completes ACP initialize with isolated config/data roots, handles session/new safely, and reaps owned children', async () => {
    const tmpBase = path.join(os.tmpdir(), 'cl-000000', 'd').length > 83
      ? (process.platform === 'darwin' ? '/private/tmp' : '/tmp')
      : os.tmpdir();
    const root = mkdtempSync(path.join(tmpBase, 'cl-'));
    dirs.push(root);
    const homeDir = path.join(root, 'h');
    const homeCursorDir = path.join(homeDir, '.cursor');
    const verConfigDir = path.join(root, 'vc');
    const verDataDir = path.join(root, 'vd');
    const acpConfigDir = path.join(root, 'c');
    const acpDataDir = path.join(root, 'd');
    const cacheDir = path.join(root, 'k');
    const tmpDir = path.join(root, 't');
    const workspaceDir = path.join(root, 'w');
    expect(acpDataDir.length).toBeLessThanOrEqual(83);
    for (const dir of [homeDir, homeCursorDir, verConfigDir, verDataDir, acpConfigDir, acpDataDir, cacheDir, tmpDir, workspaceDir]) {
      mkdirSync(dir, { mode: 0o700 });
    }
    const homeSentinel = '{"sentinel":"home-untouched"}\n';
    const homeSentinelPath = path.join(homeCursorDir, 'cli-config.json');
    writeFileSync(homeSentinelPath, homeSentinel);

    const baseEnv = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: homeDir,
      NODE_COMPILE_CACHE: cacheDir,
      TMPDIR: tmpDir,
      TERM: 'dumb',
    };

    const versionOut = execFileSync(REAL_CURSOR_BIN!, ['--version'], {
      env: { ...baseEnv, CURSOR_CONFIG_DIR: verConfigDir, CURSOR_DATA_DIR: verDataDir },
      encoding: 'utf8',
      timeout: 15_000,
    });
    const versionToken = cursorVersionToken(versionOut);
    expect(versionToken).toBeDefined();
    expect(parseCursorCalVer(versionToken!)).toBeDefined();

    const acpEnv = { ...baseEnv, CURSOR_CONFIG_DIR: acpConfigDir, CURSOR_DATA_DIR: acpDataDir };
    const child = spawnOwnedLineProcess(REAL_CURSOR_BIN!, ['--force', 'acp'], {
      cwd: workspaceDir,
      env: acpEnv,
    });
    const queued: string[] = [];
    const waiters: Array<(line: string) => void> = [];
    child.onLine((line) => {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(line);
      else queued.push(line);
    });
    const nextLine = (ms = 20_000): Promise<string> => new Promise((resolve, reject) => {
      if (queued.length > 0) {
        resolve(queued.shift()!);
        return;
      }
      const timer = setTimeout(() => reject(new Error('Timed out waiting for live cursor-agent ACP line')), ms);
      waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
    const readRpcResponse = async (id: number): Promise<Record<string, unknown>> => {
      for (;;) {
        const parsed = JSON.parse(await nextLine()) as Record<string, unknown>;
        if (parsed.id === id) return parsed;
      }
    };

    let cli: ReturnType<typeof captureProcessIdentity> | undefined;
    let cliPgid: number | undefined;
    try {
      await child.spawned;
      cli = captureProcessIdentity(child.pid!);
      cliPgid = observeOwnedProcessTable().table.get(cli.pid)?.pgid;

      await child.writeAcknowledged(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientInfo: { name: 'byok-cursor-live-test', version: '1.0.0' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            _meta: { parameterizedModelPicker: true },
          },
        },
      })}\n`);

      const initResp = await readRpcResponse(1);
      expect(initResp.result).toMatchObject({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true },
        },
      });

      expect(readFileSync(homeSentinelPath, 'utf8')).toBe(homeSentinel);
      expect(readdirSync(homeCursorDir)).toEqual(['cli-config.json']);
      expect(existsSync(path.join(acpConfigDir, 'acp-config.json'))).toBe(false);
      const isolatedConfigPath = path.join(acpConfigDir, 'cli-config.json');
      if (existsSync(isolatedConfigPath)) {
        const isolatedConfig = JSON.parse(readFileSync(isolatedConfigPath, 'utf8')) as Record<string, unknown>;
        expect(isolatedConfig).not.toHaveProperty('selectedModel');
      }

      await child.writeAcknowledged(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: workspaceDir, mcpServers: [] },
      })}\n`);

      const newResp = await readRpcResponse(2);
      if (newResp.error !== undefined) {
        expect(newResp.error).toMatchObject({
          code: -32000,
          message: expect.stringMatching(/auth|login/i),
        });
      } else {
        expect(newResp.result).toMatchObject({
          sessionId: expect.any(String),
        });
      }
      expect(readFileSync(homeSentinelPath, 'utf8')).toBe(homeSentinel);
    } finally {
      await child.dispose();
    }

    expect(cli).toBeDefined();
    expectProcessNotLive(cli!);
    const remaining = [...observeOwnedProcessTable().table.values()].filter(
      entry => entry.ppid === cli!.pid || (cliPgid !== undefined && entry.pgid === cliPgid),
    );
    expect(remaining).toEqual([]);
  }, 30_000);
});
