/**
 * The device of the example: its command line, and two device processes that work for one Worker.
 *
 * Each process has its own pairing, store, workspace and homes, and a runtime that runs no model. The identities of the
 * machines are made up, so these are two devices on one computer.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as client from '@byok-sdk/device';
import { type AttemptId, type TenantId, tenantId } from '@byok-sdk/kernel';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import type * as runtime from '@byok-sdk/runtime';
import * as runtimeAdapters from '@byok-sdk/worker';
import { type TurnId, turnId } from '@byok-sdk/bot-collaboration/next';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestKeychain } from '../../../scripts/testing/macos-keychain.mjs';
import { runDeviceRunner, runnerCommand, runnerOptions } from './device-runner.js';
import { type DeviceEvent, createDeviceSession, deviceConfig } from './device-session.js';
import { mainThread } from './host-scopes';
import { OWNER, type Substrate, botOf, configOf, openSubstrate, until } from './substrate.test-support';
import { type DeviceProcess, RUN, type WorkerInstance, attemptsOf, ended, firstAttempt, startDevice, startWorker } from './worker.test-support';

type DaemonEventListener = Parameters<client.Daemon['subscribe']>[0];
const runnerArgs = ['--server-url', 'http://127.0.0.1:1234', '--pairing-code', 'test-pairing-secret', '--root', '/tmp/runner', '--runtime', 'stub'];

describe('device runner boundaries', () => {
  it.each(['direct', 'symlink'])('keeps every stdout line JSON with SDK diagnostics through a %s entry', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'hw-runner-entry-'));
    const entry = fileURLToPath(new URL('./device-runner.ts', import.meta.url));
    const preload = path.join(root, 'diagnostics.mjs');
    await writeFile(preload, `
      process.once('beforeExit', () => {
        console.log('SDK log diagnostic');
        console.info('[byok/client] SDK info');
        console.debug('SDK debug diagnostic');
        process.stdout.write(JSON.stringify({ type: 'probe' }) + '\\n');
      });
    `);
    try {
      const directory = path.join(root, 'runner');
      if (mode === 'symlink') await symlink(path.dirname(entry), directory, 'junction');
      const target = mode === 'symlink' ? path.join(directory, 'device-runner.ts') : entry;
      const tsx = createRequire(import.meta.url).resolve('tsx');
      const result = await new Promise<{ code: number | string | null | undefined; stdout: string; stderr: string }>(resolve => {
        execFile(process.execPath, ['--import', tsx, '--import', preload, target, '--runtime', 'invalid'], (error, stdout, stderr) => {
          resolve({ code: error?.code, stdout, stderr });
        });
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('device-runner failed; check arguments, local custody, runtime and Host state.');
      expect(result.stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual([{ type: 'probe' }]);
      for (const diagnostic of ['SDK log diagnostic', '[byok/client] SDK info', 'SDK debug diagnostic']) {
        expect(result.stderr).toContain(diagnostic);
        expect(result.stdout).not.toContain(diagnostic);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['stub', 'real'])('selects %s explicitly and leaves OS identity and custody to the SDK', runtime => {
    const options = runnerOptions([...runnerArgs.slice(0, -1), runtime]);
    expect(options.runtime).toBe(runtime);
    expect(options.config).toMatchObject({ storeDir: path.resolve('/tmp/runner/sdk'), agentHome: { hostStorageRoot: path.resolve('/tmp/runner/homes') } });
    expect(options.config).not.toHaveProperty('machineId');
    expect(options.config).not.toHaveProperty('deviceCredentials');
  });

  it('passes the selected macOS keychain into the daemon configuration', () => {
    const keychain = '/tmp/example-device.keychain-db';
    expect(runnerOptions([...runnerArgs, '--macos-keychain-path', keychain]).config.deviceCredentials).toEqual({ macosKeychainPath: keychain });
  });

  it.each([
    [], [...runnerArgs.slice(0, -1), 'unknown'], [...runnerArgs, '--unknown', 'secret'], ['--server-url', 'invalid', ...runnerArgs.slice(2)],
    ...['ftp://host', 'https://user:secret@host', 'https://host/?secret=x', 'https://host/#secret'].map(url => ['--server-url', url, ...runnerArgs.slice(2)]),
  ].map(args => ({ args })))('rejects missing, unsupported or credential-bearing arguments (%#)', ({ args }) => {
    expect(() => runnerOptions(args)).toThrow();
  });

  it.each(['invalid secret', 'null', '{}', '{"type":"pair","code":"secret"}', '{"type":"finish","taskId":"x"}', '{"type":"finish","taskId":"","document":{}}',
    '{"type":"finish","taskId":"x","document":{},"extra":1}', '{"type":"stop","secret":"x"}'])('rejects malformed or unsupported stdin commands (%#)', line => {
    expect(() => runnerCommand(line)).toThrow();
  });

  it('forwards real adapter hooks and reports only task metadata, without running a model', async () => {
    let listener!: DaemonEventListener;
    let wrapped!: runtime.RuntimeAdapter;
    const send = vi.fn();
    const lease = vi.fn(), launch = vi.fn(), start = vi.fn(async () => ({ sessionRef: 'session' }));
    const operation = { acquireSessionLease: lease, resolveRuntimeLaunch: launch, start };
    const adapter = { descriptor: { id: 'pi' }, detect: vi.fn(), runtimeEnvironment: vi.fn(), projectMcpEnvironment: vi.fn(),
      prepare: vi.fn(async () => ({ kind: 'prepared', operation })) } as unknown as runtime.RuntimeAdapter;
    const factory = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([adapter]);
    const compose = vi.spyOn(client, 'createDaemonWithAdapters').mockImplementation((_config, adapters) => {
      wrapped = adapters[0]!;
      return { subscribe: (callback: DaemonEventListener) => { listener = callback; return () => {}; }, stop: vi.fn(),
        pair: vi.fn(async () => ({ deviceId: 'device' })), start: vi.fn(),
        status: () => ({ lifecycle: { phase: 'running', connection: 'open' } }),
      } as unknown as client.Daemon;
    });
    try {
      const device = createDeviceSession(deviceConfig('http://localhost', '/tmp/real-runner'), 'real', send);
      expect(factory).toHaveBeenCalledWith({});
      await device.pair('code');
      await wrapped.detect(); await wrapped.runtimeEnvironment(); wrapped.projectMcpEnvironment!({});
      const prepared = await wrapped.prepare({} as runtime.RuntimeAdapterPrepareInput);
      if (prepared.kind !== 'prepared') throw new Error('expected prepared');
      await prepared.operation.acquireSessionLease!('session');
      await prepared.operation.resolveRuntimeLaunch!({} as never);
      await prepared.operation.start({ manifest: { taskId: 'task', agentRef: { agentId: 'agent' } } } as runtime.RuntimeOperationStartInput);
      expect(lease.mock.contexts[0]).toBe(operation);
      expect(launch.mock.contexts[0]).toBe(operation);
      expect(start.mock.contexts[0]).toBe(operation);
      listener({ kind: 'completed', taskId: 'task', ts: '', summary: 'secret', sessionRef: 'secret' });
      listener({ kind: 'failed', taskId: 'task', ts: '', reason: 'secret', retryable: false });
      listener({ kind: 'cancelled', taskId: 'task', ts: '', reason: 'secret' });
      expect(send.mock.calls.map(([event]) => event)).toEqual([{ type: 'ready', deviceId: 'device' }, { type: 'started', taskId: 'task', agentId: 'agent' },
        { type: 'finished', taskId: 'task' }, ...Array(2).fill({ type: 'error', taskId: 'task', message: 'runtime task did not complete' })]);
      await expect(device.finish('task', {})).rejects.toThrow('only available with the stub');
      vi.mocked(adapter.prepare).mockResolvedValueOnce({ kind: 'reject', reason: 'refused', retryable: false });
      expect(await wrapped.prepare({} as runtime.RuntimeAdapterPrepareInput)).toEqual({ kind: 'reject', reason: 'refused', retryable: false });
      await device.stop();
    } finally { compose.mockRestore(); factory.mockRestore(); }
  });

  it.each(['connecting', 'halted', 'crashed', 'timeout'])('waits for the SDK ready fact or fails on %s', async phase => {
    let reads = 0;
    const daemon = {
      subscribe: () => () => {}, pair: vi.fn(async () => ({ deviceId: 'device' })), start: vi.fn(), stop: vi.fn(),
      status: () => ({ lifecycle: phase === 'connecting' ? { phase: 'running', connection: ++reads > 1 ? 'open' : 'connecting' }
        : { phase: phase === 'timeout' ? 'running' : phase, connection: 'connecting' } }),
    } as unknown as client.Daemon;
    const compose = vi.spyOn(client, 'createDaemonWithAdapters').mockReturnValue(daemon);
    const send = vi.fn();
    vi.useFakeTimers();
    try {
      const device = createDeviceSession(deviceConfig('http://localhost', '/tmp/ready-runner'), 'stub', send);
      const paired = device.pair('secret');
      const assertion = phase === 'connecting' ? expect(paired).resolves.toBeUndefined() : expect(paired).rejects.toThrow('did not become ready');
      await vi.advanceTimersByTimeAsync(30_025);
      await assertion;
      expect(send.mock.calls).toEqual(phase === 'connecting' ? [[{ type: 'ready', deviceId: 'device' }]] : []);
      await expect(device.finish('missing-task', {})).rejects.toThrow('no runtime session');
      await device.stop();
    } finally { vi.useRealTimers(); compose.mockRestore(); }
  });

  it.skipIf(process.platform === 'win32').each(['secret', 'interrupt'])('keeps a real PTY free of input and restores raw mode: %s', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'hw-tty-')), fixture = path.join(root, 'probe.mjs');
    const entry = new URL('./device-runner.ts', import.meta.url).href;
    const secret = `not-in-terminal-${randomUUID()}`;
    await writeFile(fixture, `
      import { runDeviceRunner, protectTerminalInput } from ${JSON.stringify(entry)};
      const abort = new AbortController(), restore = protectTerminalInput(process.stdin, () => abort.abort());
      const send = event => process.stdout.write(JSON.stringify(event) + '\\n');
      try { await runDeviceRunner(${JSON.stringify(runnerArgs)}, process.stdin, process.stdout, abort.signal, (config, runtime, report) => ({
        daemon: { subscribe: () => () => {} }, stop: async () => {},
        pair: async () => report({ type: 'ready', deviceId: 'physical' }),
        finish: async taskId => report({ type: 'finished', taskId }),
      })); } finally { restore(); send({ type: 'restored', raw: process.stdin.isRaw }); process.stdin.pause(); }
    `);
    const argv = [process.execPath, '--import', createRequire(import.meta.url).resolve('tsx'), fixture];
    const child = spawn('python3', ['-c', `
import os, pty, select, subprocess, sys
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
while True:
    readable, _, _ = select.select([master, 0], [], [])
    if master in readable:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in readable:
        data = os.read(0, 65536)
        if not data:
            break
        os.write(master, data)
os.close(master)
sys.exit(child.wait())
`, ...argv]);
    let printed = '', sent = false;
    child.stderr.on('data', chunk => { printed += chunk.toString(); });
    child.stdout.on('data', chunk => {
      printed += chunk.toString();
      if (sent || !printed.includes('"type":"ready"')) return;
      sent = true;
      child.stdin.write(mode === 'interrupt' ? '\x03' : `${JSON.stringify({ type: 'finish', taskId: 'task', document: { secret } })}\r{"type":"stop"}\r`);
    });
    try {
      const code = await new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
      expect(code, printed).toBe(0);
      expect(sent).toBe(true);
      expect(printed).not.toContain(secret);
      expect(printed).toContain('"type":"restored","raw":false');
      if (mode === 'secret') expect(printed).toContain('"type":"finished"');
    } finally { child.kill(); await rm(root, { recursive: true, force: true }); }
  });

  it.each(['stop', 'eof', 'signal', 'pre-aborted', 'invalid', 'halt', 'crash', 'pair-failure'])('stops and releases the runner on %s', async ending => {
    const input = new PassThrough(), output = new PassThrough(), controller = new AbortController();
    let listener!: DaemonEventListener;
    const finish = vi.fn(), stop = vi.fn(), unsubscribe = vi.fn();
    let paired!: () => void;
    const ready = new Promise<void>(resolve => { paired = resolve; });
    const pair = vi.fn(async () => { paired(); if (ending === 'pair-failure') throw new Error('pairing-secret'); });
    if (ending === 'pre-aborted') controller.abort();
    const running = runDeviceRunner(runnerArgs, input, output, controller.signal, (() => ({
      pair, finish, stop, daemon: { subscribe: (callback: DaemonEventListener) => { listener = callback; return unsubscribe; } },
    })) as unknown as typeof createDeviceSession);
    const settled = expect(running);
    if (ending !== 'pre-aborted') await ready;
    else expect(pair).not.toHaveBeenCalled();
    if (ending === 'stop') input.write('{"type":"finish","taskId":"task","document":{}}\n{"type":"stop"}\n');
    if (ending === 'eof') input.end();
    if (ending === 'signal') controller.abort();
    if (ending === 'invalid') input.write('secret invalid JSON\n');
    if (ending === 'halt' || ending === 'crash') listener({ kind: 'lifecycle', ts: '', lifecycle: ending === 'halt'
      ? { phase: 'halted', reason: 'device_revoked' } : { phase: 'crashed' } } as client.DaemonEvent);
    if (['invalid', 'halt', 'crash', 'pair-failure'].includes(ending)) await settled.rejects.toThrow();
    else await settled.resolves.toBeUndefined();
    if (ending === 'stop') {
      expect(pair).toHaveBeenCalledWith('test-pairing-secret');
      expect(finish).toHaveBeenCalledWith('task', {});
    }
    expect(stop).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
    input.destroy();
    output.destroy();
  });
});

describe.skipIf(!RUN)('two device processes for one Worker', () => {
  let substrate: Substrate;
  let worker: WorkerInstance;
  let one: DeviceProcess, two: DeviceProcess;
  let token: string;
  const scope = tenantId(`worker-team-${randomUUID()}`);

  beforeAll(async () => {
    substrate = await openSubstrate();
    // A device can pair as soon as the scope has a row, and a Bot can name it after that.
    await substrate.provision(scope, configOf(botOf('bot-a'), botOf('bot-b')));
    worker = await startWorker(substrate);
    const pair = async () => startDevice(worker.base, (await worker.admin<{ code: string }>('/host/pairing-code', { scope })).code);
    one = await pair();
    two = await pair();
    token = await substrate.provision(scope, configOf(botOf('bot-a', one.deviceId), botOf('bot-b', two.deviceId)));
    await worker.admin('/host/bots', { scope });
    await worker.armClock();
  });
  afterAll(async () => {
    await one?.stop();
    await two?.stop();
    await worker?.dispose();
    await substrate?.dispose();
  });

  async function say(bot: string, request: string, { as = token, to = scope }: { as?: string; to?: TenantId } = {}) {
    const response = await worker.input(as, mainThread(bot), randomUUID(), request);
    expect(response.status).toBe(200);
    const turn = turnId((await response.json() as { turnId: string }).turnId);
    return { turn, task: await firstAttempt(substrate, to, turn) };
  }
  const tasksOf = (device: DeviceProcess) => device.started.map(({ taskId }) => taskId);

  /** The turn succeeded with one attempt. */
  async function endedOnce(turn: TurnId, task: AttemptId, tenant = scope) {
    expect((await ended(substrate, tenant, turn)).end?.ending).toMatchObject({ kind: 'succeeded' });
    expect(await attemptsOf(substrate, tenant, turn)).toEqual([task]);
  }

  it('runs each Bot on its own device, with its threads and their reports, and each turn once', async () => {
    expect(one.pid).not.toBe(two.pid);
    expect(one.deviceId).not.toBe(two.deviceId);
    const a = await say('bot-a', 'Confirm the status');
    await one.waitForStart(a.task);
    await one.finish(a.task, {});
    await endedOnce(a.turn, a.task);

    const b = await say('bot-b', 'Check the totals');
    await two.waitForStart(b.task);
    await two.finish(b.task, { open_thread: [{ localId: 'totals', title: 'Totals', request: 'Add them up', provider: 'default', reason: 'It takes a while' }] });
    await endedOnce(b.turn, b.task);
    const { answer } = (await substrate.views.turns(scope, OWNER, mainThread('bot-b'), 'newest')).items.at(-1)!;
    const [work] = (await substrate.views.turns(scope, OWNER, answer!.threads[0]!, 'newest')).items;
    const workTask = await firstAttempt(substrate, scope, work!.turn.id);
    await two.waitForStart(workTask);
    await two.finish(workTask, {});
    await endedOnce(work!.turn.id, workTask);

    // The main thread of the Bot hears of it in a turn of its own.
    const report = await until(async () => (await substrate.views.turns(scope, OWNER, mainThread('bot-b'), 'newest')).items[1], 120_000);
    const reportTask = await firstAttempt(substrate, scope, report.turn.id);
    await two.waitForStart(reportTask);
    await two.finish(reportTask, {});
    await endedOnce(report.turn.id, reportTask);

    expect(tasksOf(one)).toEqual([a.task]);
    expect(tasksOf(two)).toEqual([b.task, workTask, reportTask]);
    const homesOf = (device: DeviceProcess) => readdir(path.join(device.root, 'homes', 'agents'));
    expect(await homesOf(one)).toContain('bot-a');
    expect(await homesOf(one)).not.toContain('bot-b');
    expect(await homesOf(two)).toContain('bot-b');
    expect(await homesOf(two)).not.toContain('bot-a');
  }, 240_000);

  it('takes the results of both devices after the instance was killed while they worked', async () => {
    const a = await say('bot-a', 'Work through the restart');
    const b = await say('bot-b', 'You too');
    await one.waitForStart(a.task);
    await two.waitForStart(b.task);
    await worker.kill();
    await one.finish(a.task, {});
    worker = await worker.restart();
    await two.finish(b.task, {});
    await endedOnce(a.turn, a.task);
    await endedOnce(b.turn, b.task);
    expect(tasksOf(one).filter(task => task === a.task)).toHaveLength(1);
    expect(tasksOf(two).filter(task => task === b.task)).toHaveLength(1);
  });

  it('runs the JSON-lines stub runner with SDK machine identity and disposable custody', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'hw-runner-'));
    const keychain = process.platform === 'darwin' ? await createTestKeychain() : undefined;
    const input = new PassThrough(), output = new PassThrough();
    let printed = '';
    output.on('data', chunk => { printed += chunk.toString(); });
    const events = () => printed.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as DeviceEvent & { runtime: string });
    const runnerScope = tenantId(`runner-${randomUUID()}`);
    const runnerToken = await substrate.provision(runnerScope, configOf(botOf('main')));
    await worker.admin('/host/bots', { scope: runnerScope });
    const { code } = await worker.admin<{ code: string }>('/host/pairing-code', { scope: runnerScope });
    const running = runDeviceRunner(['--server-url', worker.base, '--root', root, '--runtime', 'stub', '--pairing-code', code], input, output,
      new AbortController().signal, (config, runtime, send) => {
        expect(config.machineId).toBeUndefined();
        expect(config.deviceCredentials).toBeUndefined();
        return keychain ? createDeviceSession({ ...config, deviceCredentials: { macosKeychainPath: keychain.path } }, runtime, send)
          : createDeviceSession(config, runtime, send, { deviceCredentials: new InMemoryDeviceCredentialBackend() });
      });
    // Listens before the first wait, so that a runner that fails at the start is no unhandled rejection.
    let failure: unknown;
    void running.catch(error => { failure = error; });
    try {
      const ready = await until(async () => {
        if (failure) throw failure;
        return events().find(event => event.type === 'ready');
      });
      if (ready.type !== 'ready') throw new Error('expected ready');
      const { deviceId } = ready;
      expect((await substrate.pool.query<{ machine_id: string }>(`SELECT machine_id FROM "${substrate.sdkSchema}".device WHERE device_id = $1`, [deviceId])).rows[0]?.machine_id)
        .toMatch(/^[a-f0-9]{64}$/u);
      const { turn, task } = await say('main', 'Answer directly', { as: runnerToken, to: runnerScope });
      await until(async () => events().find(event => event.type === 'started' && event.taskId === task));
      input.write(`${JSON.stringify({ type: 'finish', taskId: task, document: {} })}\n`);
      await until(async () => events().find(event => event.type === 'finished' && event.taskId === task));
      await endedOnce(turn, task, runnerScope);
      input.write('{"type":"stop"}\n');
      await running;
      expect(events()).toEqual([
        { type: 'ready', deviceId, runtime: 'stub' },
        { type: 'started', taskId: task, agentId: 'main', runtime: 'stub' },
        { type: 'finished', taskId: task, runtime: 'stub' },
      ]);
      expect(printed).not.toContain(code);
      expect(printed).not.toMatch(/privateKey|accessToken|refreshToken/u);
    } finally {
      input.end();
      await running.catch(() => {});
      await keychain?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
