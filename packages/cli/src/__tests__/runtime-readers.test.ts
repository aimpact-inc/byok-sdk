import { spawn, type SpawnOptions } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntimes } from '@byok-sdk/worker';
import { AgyAdapter } from '@byok-sdk/worker/agy';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { CodexAdapter } from '@byok-sdk/worker/codex';
import { OpenCodeAdapter } from '@byok-sdk/worker/opencode';
import { findRuntimeCommandOnPath, runtimeInvocationHost } from '@byok-sdk/worker/internal';
import { driverAdapterFromRuntime } from '@byok-sdk/device/internal';
import { detectRuntimes } from '../../../device/src/daemon/create-daemon/support.js';
import { createDaemonRecordProjector } from '@byok-sdk/device';
import { unmeasuredRetentionSnapshot } from '@byok-sdk/device/internal';
import { formatLiveStatusLines } from '../diagnostics/format.js';
import { parseRuntimeObservations } from '@byok-sdk/runtime/internal';
import { createRuntimeReaders } from '../../../worker/src/runtime/runtime-readers.js';
import { npmNodeShim } from '../../../worker/src/__tests__/fixtures/npm-node-shim.js';
import { expectProcessNotLive } from '../../../platform/src/__tests__/support/process-liveness.js';
import { agyModels } from '../../../worker/src/adapters/antigravity/readers.js';
import * as processTree from '../../../platform/src/platform/process-tree';
import { agyAdapterWithEndpoint } from '../../../worker/src/adapters/antigravity/agy-endpoint.js';
import { startLoopbackProvider, CONTRACT_REPLY_CHUNKS } from '../../../worker/src/__tests__/runtime-contract/loopback.js';

const dirs: string[] = [];
async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-readers-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

const credential = 'reader-api-secret-value';
const codexFixture = String.raw`
const readline = require('node:readline');
const [version, mode, command] = process.argv.slice(1);
if (command === '--version') { console.log('codex-cli ' + version); process.exit(0); }
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const key = process.env.READER_API_KEY;
  const replies = {
    initialize: {},
    'model/list': { data: [{ model: 'test-model', displayName: mode === 'oversize' ? 'x'.repeat(5 * 1024 * 1024) : 'display-' + key,
      supportedReasoningEfforts: [{ reasoningEffort: 'low', displayName: 'Low', description: 'effort-' + key }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low',
      serviceTiers: [{ id: 'priority', name: 'Priority', description: 'tier-' + key },
        { id: 'priority', name: 'Duplicate' }, { id: 'fast' }] }] },
    'config/read': { config: { model: 'test-model' } },
    'account/read': { account: { type: 'chatgpt' } },
    'account/rateLimits/read': { rateLimits: { limitId: 'codex', planType: 'test-plan', primary: { usedPercent: 25 } } },
  };
  if (mode === 'wait') return;
  const response = mode === 'error'
    ? { id: request.id, error: { code: -32603, message: 'failed ' + key } }
    : { id: request.id, result: replies[request.method] };
  console.log(JSON.stringify(response));
});`;

async function codexHarness() {
  const dir = await tempDir();
  const stateFile = path.join(dir, 'state.json');
  const logFile = path.join(dir, 'log.jsonl');
  const state = { version: '0.164.0', mode: 'ok' };
  const writeState = () => fs.writeFile(stateFile, JSON.stringify(state));
  await writeState();
  const makeBin = async (name: string) => {
    const script = path.join(dir, `${name}.cjs`);
    const body = `#!/usr/bin/env node\n`
      + `const fs = require('node:fs');\n`
      + `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));\n`
      + `const cliArgs = process.argv.slice(2);\n`
      + `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ kind: cliArgs[0] === '--version' ? 'version' : 'app-server', pid: process.pid, env: { ...process.env } }) + '\\n');\n`
      + `process.argv = [process.execPath, cfg.version, cfg.mode, ...cliArgs];\n`
      + codexFixture;
    await fs.writeFile(script, body, { mode: 0o700 });
    if (process.platform === 'win32') {
      const shim = path.join(dir, `${name}.cmd`);
      await fs.writeFile(shim, npmNodeShim(`${name}.cjs`));
      return shim;
    }
    return script;
  };
  let executable = await makeBin('codex');
  vi.stubEnv('READER_API_KEY', credential);
  vi.stubEnv('READER_DAEMON_ONLY', 'daemon-only-value');
  const adapter = new CodexAdapter({
    resolveBin: () => ({ command: executable, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', allow: ['READER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'] },
  });
  const facts = async (): Promise<Array<{ kind: 'version' | 'app-server'; pid: number; env: Record<string, string> }>> =>
    (await fs.readFile(logFile, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return {
    adapter, facts, makeBin,
    setMode: async (value: string) => { state.mode = value; await writeState(); },
    setVersion: async (value: string) => { state.version = value; await writeState(); },
    setExecutable: (value: string) => { executable = value; },
  };
}

it('queries the catalog and quota in an isolated worker using only the filtered runtime environment', async () => {
  const { adapter, facts } = await codexHarness();
  vi.stubEnv('BYOK_TOOL_AUTHORIZATION_GATE', 'private-gate-credential');
  vi.stubEnv('OPENAI_API_KEY', 'host-openai-key');
  vi.stubEnv('ANTHROPIC_API_KEY', 'host-anthropic-key');
  await expect(adapter.listModels()).resolves.toEqual({ kind: 'ok', models: [{ id: 'test-model', displayName: 'display-[redacted]',
    effortLevels: ['low', 'high'],
    effortDetails: [{ id: 'low', displayName: 'Low', description: 'effort-[redacted]' }, { id: 'high' }],
    defaultEffort: 'low', default: true, serviceTiers: ['priority', 'fast'],
    serviceTierDetails: [{ id: 'priority', displayName: 'Priority', description: 'tier-[redacted]' }, { id: 'fast' }] }] });
  await expect(adapter.accountUsage()).resolves.toMatchObject({ kind: 'available', plan: 'test-plan', windows: [{ usedRatio: 0.25 }] });
  const { env } = await adapter.runtimeEnvironment();
  expect(env.READER_API_KEY).toBe(credential);
  const { OPENAI_API_KEY, ANTHROPIC_API_KEY, ...childEnv } = env;
  expect([OPENAI_API_KEY, ANTHROPIC_API_KEY]).toEqual(['host-openai-key', 'host-anthropic-key']);
  const runs = await facts();
  expect(runs.map(entry => entry.kind)).toEqual(['version', 'app-server', 'version', 'app-server']);
  for (const entry of runs) {
    expect(entry.env.READER_API_KEY).toBe(credential);
    expect(entry.env).not.toHaveProperty('READER_DAEMON_ONLY');
    expect(entry.env).not.toHaveProperty('BYOK_TOOL_AUTHORIZATION_GATE');
    expect(entry.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(entry.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    if (process.platform !== 'win32') {
      // macOS CoreFoundation injects __CF_USER_TEXT_ENCODING into any exec'd child.
      const { __CF_USER_TEXT_ENCODING: _, ...observed } = entry.env;
      expect(observed).toEqual(childEnv);
    }
    await vi.waitFor(() => expectProcessNotLive(entry.pid), { timeout: 5000 });
  }
  expect(env).not.toHaveProperty('READER_DAEMON_ONLY');
  expect(env).not.toHaveProperty('BYOK_TOOL_AUTHORIZATION_GATE');
});

it('caches only usable catalogs for the current executable and version and honors refresh', async () => {
  const { adapter, facts, makeBin, setVersion, setExecutable } = await codexHarness();
  const appServers = async () => (await facts()).filter(entry => entry.kind === 'app-server');
  const first = await adapter.listModels();
  if (first.kind !== 'ok') throw new Error('expected a catalog');
  (first.models[0] as { displayName: string }).displayName = 'caller mutation';
  expect(await adapter.listModels()).toMatchObject({ models: [{ displayName: 'display-[redacted]' }] });
  expect(await appServers()).toHaveLength(1);
  await adapter.listModels({ refresh: true });
  expect(await appServers()).toHaveLength(2);
  await setVersion('0.165.0');
  await adapter.listModels();
  expect(await appServers()).toHaveLength(3);
  setExecutable(await makeBin('alternate-codex'));
  await adapter.listModels();
  expect(await appServers()).toHaveLength(4);
});

it('discards native errors, drops oversized results and kills the owned reader when cancelled', async () => {
  const { adapter, facts, setMode } = await codexHarness();
  await setMode('error');
  const failed = await adapter.listModels().catch((error: unknown) => error);
  expect(failed).toEqual(new Error('runtime reader failed'));
  expect(String((failed as Error).message)).not.toContain(credential);
  await setMode('oversize');
  await expect(adapter.listModels()).rejects.toEqual(new Error('runtime reader failed'));
  await setMode('wait');
  const controller = new AbortController();
  const read = adapter.listModels({ signal: controller.signal });
  const rejected = expect(read).rejects.toThrow('runtime read cancelled');
  const appServers = async () => (await facts()).filter(entry => entry.kind === 'app-server');
  await vi.waitFor(async () => expect(await appServers()).toHaveLength(3), { timeout: 5000 });
  const waitingPid = (await appServers())[2]!.pid;
  controller.abort();
  await rejected;
  await vi.waitFor(() => expectProcessNotLive(waitingPid), { timeout: 5000 });
});

it('closes the reader environment when redactor setup fails', async () => {
  const { adapter } = await codexHarness();
  const close = vi.fn(async () => {});
  const readers = createRuntimeReaders(adapter, {
    command: () => process.execPath,
    version: () => undefined,
    environment: async () => ({
      env: { get BROKEN_KEY(): string { throw new Error('redactor setup failed'); } },
      close,
    }),
  });
  await expect(readers.listModels({}, vi.fn())).rejects.toThrow('redactor setup failed');
  expect(close).toHaveBeenCalledTimes(1);
});

it('closes the reader environment when an in-flight reader is cancelled', async () => {
  const { adapter } = await codexHarness();
  const close = vi.fn(async () => {});
  const readers = createRuntimeReaders(adapter, {
    command: () => process.execPath,
    version: () => undefined,
    environment: env => ({ env, close }),
  });
  const reader = vi.fn(() => new Promise<never>(() => {}));
  const controller = new AbortController();
  const rejected = expect(readers.listModels({ signal: controller.signal }, reader)).rejects.toThrow('runtime read cancelled');
  await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
  controller.abort();
  await rejected;
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});

it('closes the reader environment if it arrives after cancellation', async () => {
  const { adapter } = await codexHarness();
  const close = vi.fn(async () => {});
  const environmentResult = Promise.withResolvers<{ env: Record<string, string>; close: typeof close }>();
  const environment = vi.fn(() => environmentResult.promise);
  const readers = createRuntimeReaders(adapter, { command: () => process.execPath, version: () => undefined, environment });
  const controller = new AbortController();
  const rejected = expect(readers.listModels({ signal: controller.signal }, vi.fn())).rejects.toThrow('runtime read cancelled');
  await vi.waitFor(() => expect(environment).toHaveBeenCalledTimes(1));
  controller.abort();
  await rejected;
  environmentResult.resolve({ env: {}, close });
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});

it('waits for spawned reader children to exit before closing reader environment on success and cancellation', async () => {
  const { adapter } = await codexHarness();
  const events: string[] = [];
  const children: Array<ReturnType<typeof spawn>> = [];
  const readerScript = 'if(process.argv[1]==="--version"){console.log("1.0.0");process.exit(0);}process.stdin.resume();setInterval(()=>{},1000);';
  const createReaders = (onClose: () => Promise<void>) => createRuntimeReaders(adapter, {
    command: () => process.execPath,
    version: stdout => stdout.trim() || undefined,
    environment: env => ({ env, close: onClose }),
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      const child = spawn(process.execPath, ['-e', readerScript, ...args], options);
      if (args[0] !== '--version') {
        children.push(child);
        child.once('exit', () => events.push('child-exited'));
      }
      return child;
    }) as typeof spawn,
  });

  const okReaders = createReaders(async () => {
    const child = children[0]!;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    events.push('env-closed');
  });
  await expect(okReaders.listModels({}, async (_inst, owned) => {
    const child = owned.spawn(process.execPath, ['catalog'], { env: owned.env });
    await child.spawned;
    return { kind: 'ok', models: [{ id: 'm1' }] };
  })).resolves.toEqual({ kind: 'ok', models: [{ id: 'm1' }] });
  expect(events).toEqual(['child-exited', 'env-closed']);

  events.length = 0;
  const controller = new AbortController();
  const cancelReaders = createReaders(async () => {
    const child = children[1]!;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    events.push('env-closed');
  });
  const reading = cancelReaders.listModels({ signal: controller.signal }, async (_inst, owned) => {
    const child = owned.spawn(process.execPath, ['catalog'], { env: owned.env });
    await child.spawned;
    return await new Promise<never>(() => {});
  });
  await vi.waitFor(() => expect(children).toHaveLength(2));
  controller.abort();
  await expect(reading).rejects.toThrow('runtime read cancelled');
  await vi.waitFor(() => expect(events).toEqual(['child-exited', 'env-closed']));

  const preservedClose = vi.fn(async () => {});
  const failedChildren: Array<ReturnType<typeof spawn>> = [];
  const realDispose = processTree.disposeOwnedProcessTree;
  vi.spyOn(processTree, 'disposeOwnedProcessTree').mockImplementation(async options => {
    await realDispose(options);
    if (options.label === 'codex reader' && failedChildren.includes(options.child)) {
      throw new Error('descendant exit unconfirmed');
    }
  });
  const failReaders = createRuntimeReaders(adapter, {
    command: () => process.execPath,
    version: stdout => stdout.trim() || undefined,
    environment: env => ({ env, close: preservedClose }),
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      const child = spawn(process.execPath, ['-e', readerScript, ...args], options);
      if (args[0] !== '--version') failedChildren.push(child);
      return child;
    }) as typeof spawn,
  });
  await expect(failReaders.listModels({}, async (_inst, owned) => {
    const child = owned.spawn(process.execPath, ['catalog'], { env: owned.env });
    await child.spawned;
    return { kind: 'ok', models: [{ id: 'm1' }] };
  })).rejects.toThrow('descendant exit unconfirmed');
  expect(preservedClose).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('builds unpaired catalog adapters through the public factory', async () => {
  const dir = await tempDir();
  const executable = path.join(dir, 'codex');
  await fs.writeFile(executable, '#!/bin/sh\nexec "$TEST_NODE" -e "$TEST_READER" -- 0.164.0 ok "$@"\n', { mode: 0o700 });
  vi.stubEnv('BYOK_CODEX_BIN', executable);
  vi.stubEnv('TEST_NODE', findRuntimeCommandOnPath('node', runtimeInvocationHost(process.env)) ?? process.execPath);
  vi.stubEnv('TEST_READER', codexFixture);
  const [adapter] = createRuntimes({ runtimeAllowlist: ['codex'], runtimeEnvironment: { base: 'allowlist', allow: ['TEST_NODE', 'TEST_READER'] } });
  await expect((adapter as { listModels?: () => Promise<unknown> })!.listModels!()).resolves.toMatchObject({ kind: 'ok', models: [{ id: 'test-model' }] });
  await expect(adapter!.accountUsage!()).resolves.toMatchObject({ kind: 'available' });
});

it.skipIf(process.platform === 'win32')('reads Antigravity effort menus and keeps its remote auth probe on the usage path', async () => {
  const script = String.raw`
const readline = require('node:readline');
const [command] = process.argv.slice(1);
if (command === '--version') { console.log('1.5.9'); process.exit(0); }
if (command === 'models') { console.error('Please sign in'); process.exit(1); }
let current = 'model-a';
function options() {
  return [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: current,
    options: ['model-a', 'model-b'].map(value => ({ value, name: value })) },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low',
      options: ['low', 'high'].map(value => ({ value, name: value })) }];
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const result = request.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'read-only-session', configOptions: options() };
  const reply = request.method === 'session/set_config_option' && request.params.value === 'model-b'
    ? { error: { code: -32603, message: 'unconfirmed model' } }
    : { result };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }));
});`;
  const dir = await tempDir();
  const argsSeen: string[] = [];
  const key = 'gemini-credential-test-value';
  vi.stubEnv('GEMINI_API_KEY', 'ambient-gemini-key');
  const resolveKey = vi.fn(async () => key);
  const proxies: string[] = [];
  const tokens: string[] = [];
  const adapter = new AgyAdapter({ home: path.join(dir, 'owned'), resolveKey, resolveBin: () => ({ command: process.execPath, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', allow: ['GEMINI_API_KEY'] },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      argsSeen.push(args[0]!);
      expect(options.env?.GEMINI_API_KEY).not.toBe(key);
      if (args[0] === '--version') {
        expect(options.env?.GEMINI_API_KEY).toBeUndefined();
      } else {
        expect(options.env?.GEMINI_API_KEY).toMatch(/^[A-Za-z0-9_-]{43}$/);
        tokens.push(options.env!.GEMINI_API_KEY!);
        proxies.push(options.env!.GOOGLE_GEMINI_BASE_URL!);
      }
      return spawn(process.execPath, ['-e', script, '--', ...args], options);
    }) as typeof spawn,
  });
  await expect(adapter.listModels()).resolves.toEqual({ kind: 'ok', models: [
    { id: 'model-a', default: true, effortLevels: ['low', 'high'], defaultEffort: 'low' },
    { id: 'model-b', effortUnavailableReason: 'Native model selection did not return a confirmed effort menu.' },
  ] });
  await expect(adapter.listModels()).resolves.toMatchObject({ kind: 'ok' });
  expect(argsSeen).toEqual(['--version', 'acp', '--version']);
  expect(resolveKey).toHaveBeenCalledTimes(1);
  await expect(adapter.accountUsage()).resolves.toEqual({ kind: 'reauth_required', reason: 'not_authenticated' });
  expect(argsSeen).toEqual(['--version', 'acp', '--version', '--version', 'models']);
  expect(resolveKey).toHaveBeenCalledTimes(2);
  expect(new Set(tokens).size).toBe(2);
  for (const url of proxies) await expect(fetch(url)).rejects.toThrow();
  expect(process.env.GEMINI_API_KEY).toBe('ambient-gemini-key');
});

it('lists agy models and reads account usage on native default state without an owned home or proxy', async () => {
  const script = String.raw`
const [command, query] = process.argv.slice(1);
if (command === '--version') { console.log('1.6.1'); process.exit(0); }
if (command === 'models') { console.log('gemini-4-neon  Gemini 4 Neon'); process.exit(0); }
if (command === '-p' && query === '/usage') {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.75 }] }] } } }));
  process.exit(0);
}
const readline = require('node:readline');
const options = () => [
  { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
  { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const result = request.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'native-read-session', configOptions: options() };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
});`;
  const seen: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
  vi.stubEnv('GEMINI_API_KEY', 'ambient-gemini-key');
  vi.stubEnv('GEMINI_HOME', '/ambient/gemini');
  const adapter = new AgyAdapter({
    resolveBin: () => ({ command: process.execPath, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', allow: ['GEMINI_API_KEY', 'GEMINI_HOME'] },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      seen.push({ args: [...args], env: options.env });
      return spawn(process.execPath, ['-e', script, '--', ...args], options);
    }) as typeof spawn,
  });
  await expect(adapter.listModels()).resolves.toEqual({ kind: 'ok', models: [
    { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', default: true, effortLevels: ['low', 'high'], defaultEffort: 'high' },
  ] });
  await expect(adapter.accountUsage()).resolves.toMatchObject({
    kind: 'available', rateLimited: false,
    windows: [expect.objectContaining({ label: 'Gemini Models · Weekly Limit' })],
  });
  expect(seen.map(entry => entry.args[0])).toEqual(['--version', 'acp', '--version', 'models', '-p']);
  for (const entry of seen) {
    expect(entry.args).not.toContain('--gemini-dir');
    expect(entry.env?.GEMINI_HOME).toBeUndefined();
    expect(entry.env?.GEMINI_API_KEY).toBeUndefined();
    expect(entry.env?.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(entry.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
  }
});

it('cleans up the opened Antigravity conversation on >= 1.5.19 when GEMINI_HOME matches HOME/.gemini and skips otherwise', async () => {
  const sessionId = '01234567-89ab-cdef-0123-456789abcdef';
  const script = String.raw`
const [version, command] = process.argv.slice(1);
if (command === '--version') { console.log(version); process.exit(0); }
if (command === 'conversations') { process.exit(0); }
const readline = require('node:readline');
const options = () => [
  { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const result = request.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: ${JSON.stringify(sessionId)}, configOptions: options() };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  // agy can still be sending when OAR has its answer and hangs up.
  if (request.method === 'session/new') setInterval(() => console.log(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: ${JSON.stringify(sessionId)}, update: { sessionUpdate: 'available_commands_update', availableCommands: [] } },
  })), 1);
});`;

  const defaultArgs: string[][] = [];
  const defaultAdapter = new AgyAdapter({
    resolveBin: () => ({ command: process.execPath, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist' },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      defaultArgs.push([...args]);
      return spawn(process.execPath, ['-e', script, '--', '1.6.1', ...args], options);
    }) as typeof spawn,
  });
  await expect(defaultAdapter.listModels()).resolves.toMatchObject({ kind: 'ok', models: [{ id: 'gemini-4-neon' }] });
  expect(defaultArgs.map(entry => entry[0])).toEqual(['--version', 'acp', 'conversations']);
  expect(defaultArgs[2]).toEqual(['conversations', 'clean', '--yes', sessionId]);

  const ownedHome = path.join(await tempDir(), 'owned');
  const ownedCalls: Array<{ args: string[]; home: string | undefined; geminiHome: string | undefined }> = [];
  const ownedAdapter = new AgyAdapter({
    home: ownedHome,
    resolveKey: async () => 'gemini-credential-test-value',
    resolveBin: () => ({ command: process.execPath, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist' },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      ownedCalls.push({ args: [...args], home: options.env?.HOME, geminiHome: options.env?.GEMINI_HOME });
      return spawn(process.execPath, ['-e', script, '--', '1.6.1', ...args], options);
    }) as typeof spawn,
  });
  await expect(ownedAdapter.listModels()).resolves.toMatchObject({ kind: 'ok', models: [{ id: 'gemini-4-neon' }] });
  expect(ownedCalls.map(entry => entry.args[0])).toEqual(['--version', 'acp', 'conversations']);
  expect(ownedCalls[2]!.args).toEqual(['conversations', 'clean', '--yes', sessionId]);
  expect(ownedCalls[2]!.home).toBe(ownedHome);
  expect(ownedCalls[2]!.geminiHome).toBe(path.join(ownedHome, '.gemini'));

  const olderArgs: string[][] = [];
  const olderAdapter = new AgyAdapter({
    resolveBin: () => ({ command: process.execPath, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist' },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      olderArgs.push([...args]);
      return spawn(process.execPath, ['-e', script, '--', '1.5.18', ...args], options);
    }) as typeof spawn,
  });
  await expect(olderAdapter.listModels()).resolves.toMatchObject({ kind: 'ok', models: [{ id: 'gemini-4-neon' }] });
  expect(olderArgs.map(entry => entry[0])).toEqual(['--version', 'acp']);

  const runArgs: string[][] = [];
  const divergent = createRuntimeReaders(defaultAdapter, {
    command: () => process.execPath, version: text => text.trim(),
    environment: () => ({ env: { HOME: '/native/home', USERPROFILE: '/native/home', GEMINI_HOME: '/divergent/gemini' } }),
    spawnFn: (_command, args, options) => {
      runArgs.push([...args]);
      return spawn(process.execPath, ['-e', script, '--', '1.6.1', ...args], options);
    },
  });
  await expect(divergent.listModels({}, agyModels)).resolves.toMatchObject({ kind: 'ok', models: [{ id: 'gemini-4-neon' }] });
  expect(runArgs).toEqual([['--version'], ['acp', '--dangerously-skip-permissions', '--process-per-session', '--gemini-dir', '/divergent/gemini']]);
});

it.each(['models', 'usage'] as const)('cancels an agy %s read and releases the native child and proxy', async query => {
  const controller = new AbortController();
  let pid: number | undefined;
  let proxy: string | undefined;
  const adapter = new AgyAdapter({
    home: await tempDir(), resolveKey: async () => credential,
    resolveBin: () => ({ command: process.execPath, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist' },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      const code = args[0] === '--version' ? "console.log('1.6.1')" : 'setInterval(() => {}, 1000)';
      const child = spawn(process.execPath, ['-e', code], options);
      if (args[0] !== '--version') {
        proxy = options.env?.GOOGLE_GEMINI_BASE_URL;
        pid = child.pid;
      }
      return child;
    }) as typeof spawn,
  });
  const options = { signal: controller.signal };
  const pending = query === 'models' ? adapter.listModels(options) : adapter.accountUsage(options);
  const rejected = expect(pending).rejects.toThrow('runtime read cancelled');
  try {
    await vi.waitFor(() => expect(pid).toBeGreaterThan(0), { timeout: 5000 });
  } finally { controller.abort(); }
  await rejected;
  await vi.waitFor(() => expectProcessNotLive(pid!), { timeout: 5000 });
  expect(proxy).toMatch(/^http:\/\/127\.0\.0\.1:/);
  await vi.waitFor(async () => { await expect(fetch(proxy!)).rejects.toThrow(); });
});

it.each([false, true])('resolves a fresh agy key per quota command (exhausted=%s)', async exhausted => {
  const provider = await startLoopbackProvider('gemini', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
  const childScript = String.raw`
const [ratio, command, query] = process.argv.slice(1);
if (command === '--version') { console.log('1.5.9'); process.exit(0); }
fetch(process.env.GOOGLE_GEMINI_BASE_URL + '/v1beta/models', { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY } }).then(async response => {
  if (!response.ok) process.exit(1);
  await response.text();
  if (command === 'models') return;
  console.log(JSON.stringify({ status: 'SUCCESS', command: query === '/usage'
    ? { name: 'usage', data: { groups: [{ name: 'Shared', buckets: [{ name: 'Weekly Limit Remaining', remaining_fraction: Number(ratio) }, { name: 'Remaining', remaining_fraction: Number(ratio) }] }] } }
    : { name: 'credits', data: { remaining_credits: 0 } } }));
}).catch(() => process.exit(1));`;
  const resolved: string[] = [];
  const proxies: string[] = [];
  const commands: string[][] = [];
  const adapter = agyAdapterWithEndpoint(new AgyAdapter({
    home: path.join(await tempDir(), 'owned'),
    resolveKey: async () => {
      const key = `quota-fixture-credential-${resolved.length}`;
      resolved.push(key);
      return key;
    },
    resolveBin: () => ({ command: process.execPath, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist' },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions) => {
      if (options.env?.GOOGLE_GEMINI_BASE_URL !== undefined) proxies.push(options.env.GOOGLE_GEMINI_BASE_URL);
      commands.push([...args]);
      return spawn(process.execPath, ['-e', childScript, '--', exhausted ? '0' : '0.5', ...args], options);
    }) as typeof spawn,
  }), provider.origin);
  try {
    const usage = await adapter.accountUsage();
    expect(usage).toMatchObject({ kind: 'available', rateLimited: exhausted });
    // agy names buckets by what remains; the window carries a used ratio, so the label drops "Remaining".
    expect(usage.kind === 'available' && usage.windows.map(window => window.label)).toEqual(['Shared · Weekly Limit', 'Shared · Limit']);
    expect(commands.map(args => args[0] === '-p' ? args[1] : args[0])).toEqual(['--version', 'models', '/usage', ...(exhausted ? ['/credits'] : [])]);
    expect(resolved).toHaveLength(exhausted ? 3 : 2);
    expect(provider.requests.map(request => request.apiKey)).toEqual(resolved);
    for (const url of proxies) await expect(fetch(url)).rejects.toThrow();
  } finally {
    await provider.close();
  }
});

it('lists Claude selectors with project hooks, MCP servers and Host provider variables excluded', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', credential);
  vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
  const adapter = new ClaudeAdapter({
    resolveBin: () => ({ command: path.join(import.meta.dirname, '../../../worker/src/__tests__/fixtures/fake-claude.mjs'), source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', pass: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK'] },
  });
  await expect(adapter.listModels()).resolves.toEqual({ kind: 'ok', models: [
    { id: 'sonnet', resolvedId: 'fixture-model', effortLevels: ['low', 'high'], serviceTiers: ['fast'] },
    { id: 'blocked', disabled: { reason: 'Update required' } },
  ] });
});

it('reads Claude account usage in the isolated worker, drops native errors and reaps on cancel', async () => {
  const dir = await tempDir();
  const pidFile = path.join(dir, 'claude-usage.pid');
  vi.stubEnv('ANTHROPIC_API_KEY', credential);
  vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
  const adapter = new ClaudeAdapter({
    resolveBin: () => ({ command: path.join(import.meta.dirname, '../../../worker/src/__tests__/fixtures/fake-claude.mjs'), source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', pass: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'FAKE_CLAUDE_*'] },
  });
  await expect(adapter.accountUsage()).resolves.toMatchObject({
    kind: 'available', email: 'fake@example.com', plan: 'max', rateLimited: false,
    windows: [expect.objectContaining({ id: 'five_hour', usedRatio: 0.25 }), expect.objectContaining({ id: 'seven_day', usedRatio: 0.1 })],
  });
  await expect(adapter.accountUsage({ configDir: dir })).resolves.toMatchObject({ kind: 'available', plan: 'account-plan' });
  vi.stubEnv('FAKE_CLAUDE_USAGE_ERROR', `native failure ${credential}`);
  const failed = await adapter.accountUsage().catch((error: unknown) => error);
  expect(failed).toEqual(new Error('runtime reader failed'));
  expect(String((failed as Error).message)).not.toContain(credential);
  vi.stubEnv('FAKE_CLAUDE_USAGE_ERROR', '');
  vi.stubEnv('FAKE_CLAUDE_USAGE_HANG', '1');
  vi.stubEnv('FAKE_CLAUDE_USAGE_PID_FILE', pidFile);
  const controller = new AbortController();
  const pending = adapter.accountUsage({ signal: controller.signal });
  const rejected = expect(pending).rejects.toThrow('runtime read cancelled');
  try {
    await vi.waitFor(async () => expect(Number(await fs.readFile(pidFile, 'utf8'))).toBeGreaterThan(0), { timeout: 5000 });
  } finally { controller.abort(); }
  await rejected;
  await vi.waitFor(async () => expectProcessNotLive(Number(await fs.readFile(pidFile, 'utf8'))), { timeout: 5000 });
});

const opencodeFixture = String.raw`
const http = require('node:http');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(version); process.exit(0); }
if (args[0] === 'models' && args[1] === '--verbose') {
  process.stdout.write('openai/gpt-x\n{\n  "name": "GPT X",\n  "providerID": "openai",\n  "variants": { "default": {}, "low": {}, "high": {} }\n}\n');
  process.exit(0);
}
if (args.join(' ') !== 'serve --stdio --hostname 127.0.0.1 --port 0') process.exit(2);
// OpenCode serve --stdio owns the server until the parent closes its input.
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
require('node:fs').writeFileSync(receipt, String(process.pid));
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64');
let pluginReads = 0;
const server = http.createServer((request, response) => {
  if (request.headers.authorization !== auth || request.headers['x-opencode-directory'] === undefined) { response.writeHead(401).end(); return; }
  if (request.url === '/api/plugin') { pluginReads += 1; response.end(JSON.stringify({ data: pluginReads < 2 ? [] : [{ id: 'plugin' }] })); return; }
  if (request.url !== '/api/model' || mode === 'hang') return;
  if (mode === 'error') { response.writeHead(500).end('failed ' + process.env.READER_API_KEY); return; }
  response.end(JSON.stringify({ data: [
    { id: 'gpt-x', providerID: 'openai', name: ' GPT X ', variants: [{ id: 'default' }, { id: 'low' }, { id: 'high' }] },
    { id: 'claude-y', providerID: 'anthropic', name: '', variants: null },
  ] }));
});
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port })));`;

async function opencodeAdapter(version: string, mode: string) {
  const dir = await tempDir();
  const receipt = path.join(dir, 'server.pid');
  const script = path.join(dir, 'reader.cjs');
  await fs.writeFile(script, '#!/usr/bin/env node\nconst { version, mode, receipt } = '
    + JSON.stringify({ version, mode, receipt }) + ';\n' + opencodeFixture, { mode: 0o700 });
  const command = process.platform === 'win32' ? path.join(dir, 'reader.cmd') : script;
  if (process.platform === 'win32') await fs.writeFile(command, npmNodeShim('reader.cjs'));
  vi.stubEnv('READER_API_KEY', credential);
  const adapter = new OpenCodeAdapter({
    resolveBin: () => ({ command, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', allow: ['READER_API_KEY'] },
  });
  return { adapter, pid: async () => Number(await fs.readFile(receipt, 'utf8')) };
}

it('lists OpenCode v1 models without the native "default" variant', async () => {
  const { adapter } = await opencodeAdapter('1.18.30', 'ok');
  await expect(adapter.listModels()).resolves.toEqual({ kind: 'ok', models: [
    { id: 'openai/gpt-x', displayName: 'GPT X', effortLevels: ['low', 'high'], provider: { id: 'openai' } },
  ] });
});

it('lists OpenCode v2 models from its loopback catalog and stops the server', async () => {
  const { adapter, pid } = await opencodeAdapter('2.4.0', 'ok');
  await expect(adapter.listModels()).resolves.toEqual({ kind: 'ok', models: [
    { id: 'anthropic/claude-y', provider: { id: 'anthropic' } },
    { id: 'openai/gpt-x', provider: { id: 'openai' }, displayName: 'GPT X', effortLevels: ['low', 'high'] },
  ] });
  expectProcessNotLive(await pid());
});

it('redacts an OpenCode v2 catalog failure and stops the server', async () => {
  const { adapter, pid } = await opencodeAdapter('2.4.0', 'error');
  const failure = await adapter.listModels().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(String((failure as Error).message)).not.toContain(credential);
  expectProcessNotLive(await pid());
});

it.each(['cancelled', 'timed out'])('stops the OpenCode v2 server when the listing is %s', async reason => {
  const { adapter, pid } = await opencodeAdapter('2.4.0', 'hang');
  const controller = new AbortController();
  if (reason === 'timed out') vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  const listing = adapter.listModels(reason === 'cancelled' ? { signal: controller.signal } : {});
  const rejected = expect(listing).rejects.toThrow('runtime read ' + reason);
  try {
    await vi.waitFor(async () => expect(await pid()).toBeGreaterThan(0), { timeout: 5000 });
  } finally { controller.abort(); }
  await rejected;
  expectProcessNotLive(await pid());
});

it.skipIf(process.platform === 'win32')('keeps native version floor evidence local to status and doctor', async () => {
  const dir = await tempDir();
  const executable = path.join(dir, 'agy');
  await fs.writeFile(executable, '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\nprintf "1.4.9\\n"\n', { mode: 0o700 });
  const adapter = new AgyAdapter({ home: path.join(dir, 'owned'), resolveKey: async () => 'fixture-key', resolveBin: () => ({ command: executable, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist' } });
  const { observations, ...hello } = await detectRuntimes([driverAdapterFromRuntime(adapter)!]);
  const versions = { installedVersion: '1.4.9', requiredVersion: '1.6.1' };
  expect(parseRuntimeObservations(observations, 'status')?.[0]).toMatchObject({
    unsupportedVersion: versions,
    upgrade: { state: 'required', installedVersion: '1.4.9', minimumVersion: '1.6.1', command: 'agy update' },
  });
  const lines = formatLiveStatusLines({
    pid: 1, uptimeMs: 1, paired: true, lifecycle: { phase: 'running', connection: 'open' }, runtimes: observations,
    toolsets: { revision: '1', toolsets: [] },
    outbound: { accepted: 0, duplicate: 0, rejected: 0, rejectedTerminals: 0, droppedEphemeral: 0, rejectedByReason: {} },
    operationalHealth: { availability: 'available', state: 'healthy', failureCount: 0, failureThreshold: 1, windowMs: 1000, crashCount: 0 },
    activeTasks: [], approvals: [], approvalsPending: 0, queueWatermarks: [], storage: unmeasuredRetentionSnapshot(),
  });
  expect(lines).toContain('live-runtimes: agy=refused:version_unsupported(installedVersion=1.4.9 requiredVersion=1.6.1)');
  const audit = createDaemonRecordProjector().project({ kind: 'runtimes-detected', ts: new Date().toISOString(), runtimes: observations });
  for (const projection of [hello, audit]) {
    expect(JSON.stringify(projection)).not.toMatch(/installedVersion|requiredVersion|1\.4\.9|1\.6\.1/);
  }
});
