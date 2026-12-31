import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { listenLoopback, openEmbeddedHost } from '@byok-sdk/host/node';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { runSdkReservedHelperCommand } from '@byok-sdk/cli';
import { createDaemonWithAdapters } from '@byok-sdk/device/internal';
import { buildRuntimes } from '@byok-sdk/worker/internal';
import { bundledSdkHelperHost } from '@byok-sdk/platform';
import { sealRuntimeOperationManifest } from '@byok-sdk/runtime';
import { OpenCodeAdapter } from '../../../adapters/opencode/opencode-adapter.js';
import { createRuntimes } from '../../../adapters/runtime-adapters.js';
import { OpenCodeAdapter as DirectAdapter } from '../../../adapters/opencode/opencode-adapter.js';
import path from 'node:path';
import { startEgressRecorder, startLoopbackProvider } from '../loopback.ts';
import { openCodeFixtureConfig } from '../opencode-fixture.ts';

async function dispatch(home, command, runtimeEnvironment, target, model) {
  const productId = 'opencode-package';
  const policy = {
    policyRevision: 'default-v1',
    activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 256 * 1024 },
    reliable: { maxPendingEventsPerAgent: 256, maxPendingBytesPerAgent: 4 * 1024 * 1024, maxPendingBytesPerTenant: 16 * 1024 * 1024 },
    transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
  };
  const host = await openEmbeddedHost({ productId, path: path.join(home, 'host.sqlite'), keepMs: 7n * 86_400_000n, longPollHoldMs: 100 });
  let port = null;
  const listener = await listenLoopback({ portStore: { read: async () => port, claim: async p => port ??= p },
    createHandler: () => host.fetch });
  let daemon;
  try {
    const engineConfig = {
      localAgentRelease: { version: '0.0.0-packaging' }, productName: 'OpenCode package', productId, deviceName: 'test',
      serverUrl: listener.serverUrl, storeDir: path.join(home, 'store'), storage: { scratchRoot: path.join(home, 'scratch') },
      agentHome: { hostStorageRoot: path.join(home, 'agents') }, agentEgress: { policy }, runWithoutAsking: true, sdkHelperHost: bundledSdkHelperHost(),
    };
    const adapters = buildRuntimes({ runtimeAllowlist: ['opencode'], runtimes: { opencode: { executable: command, models: [model], runtimeEnvironment } } }).map((runtime) => ({
      get descriptor() { return runtime.driverDescriptor; },
      detect: (signal) => runtime.detect(signal),
      prepare: (input) => runtime.prepare(input),
      runtimeEnvironment: () => runtime.runtimeEnvironment(),
    }));
    daemon = createDaemonWithAdapters(engineConfig, adapters, { deviceCredentials: new InMemoryDeviceCredentialBackend() });
    const { deviceId } = await daemon.pairEmbedded({
      pairing: { createPairingCode: () => host.createPairingCode() },
      machines: { list: () => host.app.listMachines(host.tenant) },
    });
    await daemon.start();
    await daemon.whenOpen({ signal: AbortSignal.timeout(60_000) });
    const run = randomUUID();
    await host.runs.submit(host.tenant, { run, installation: deviceId, offer: {
      instruction: 'Reply once.', session: { mode: 'fresh' }, agentRef: { agentId: 'test', profileRevision: '1' },
      egressPolicy: policy, terminalProjection: { mode: 'none' }, target,
    }, home: { access: 'writer' }, wait: 86_400_000n, retry: { delays: [], failures: false } }, BigInt(Date.now()));
    const deadline = AbortSignal.timeout(60_000);
    for (;;) {
      const terminal = await host.runs.terminal(host.tenant, `${run}.1`);
      if (terminal) {
        assert.equal(terminal.envelope.type, 'task.complete', JSON.stringify(terminal.envelope.payload));
        assert.equal(terminal.envelope.payload.finalMessage, 'Local answer');
        return;
      }
      await delay(100, undefined, { signal: deadline });
    }
  } finally {
    await daemon?.stop();
    await listener.close();
    await host.close();
  }
}

async function verify() {
  if (await runSdkReservedHelperCommand()) return;
  if (process.send) throw new Error('Catalog worker re-entered the packaged Host');
  const command = process.argv[2];
  const home = process.env.HOME;
  const cwd = path.join(home, 'task workspace');
  const model = 'loopback/fake';
  const selection = { mode: 'device-default' };
  const target = { lane: 'harness', harnessId: 'opencode', selection };

  const proxy = await startEgressRecorder();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let phase;
  let issued = false;
  const provider = await startLoopbackProvider('openai-chat', async request => {
    if (phase === 'permission' && !issued) {
      const tool = request.tools.find(item => item.name === 'bash' || item.name === 'shell');
      if (tool) {
        issued = true;
        return { kind: 'tool', tool, args: { command: 'echo refused > refused.txt', description: 'Write a scratch marker' } };
      }
    }
    if (phase === 'interrupt' && request.model && request.tools.length) {
      started.resolve();
      await release.promise;
    }
    return { kind: 'text', chunks: ['Local answer'] };
  }, 'fake');
  try {
    await mkdir(cwd, { recursive: true });
    const config = path.join(home, '.config/opencode');
    await mkdir(config, { recursive: true });
    await writeFile(path.join(config, 'opencode.json'), JSON.stringify(openCodeFixtureConfig(provider.baseUrl, 'fake', 'ask')));
    Object.assign(process.env, proxy.env);
    const runtimeEnvironment = { base: 'allowlist', pass: ['XDG_*', 'OPENCODE_*', ...Object.keys(proxy.env)] };
    const options = { resolveBin: () => ({ command, source: 'env' }), models: [model], runtimeEnvironment };
    const adapter = new DirectAdapter(options);
    const root = new OpenCodeAdapter(options);
    const [factory] = createRuntimes({ runtimeAllowlist: ['opencode'], runtimes: {
      opencode: { executable: command, models: [model], runtimeEnvironment },
    } });
    const { env } = await adapter.runtimeEnvironment();
    const detected = await adapter.detect();
    assert.equal(detected.kind, 'available');
    const catalog = await adapter.listModels({ refresh: true });
    assert.equal(catalog.kind, 'ok');
    assert.ok(catalog.models.some(item => item.id === model));
    assert.deepEqual(await adapter.listModels(), catalog);
    await dispatch(home, command, runtimeEnvironment, target, model);
    let sessionRef;
    for (const [step, active] of [['fresh', root], ['resume', factory], ['permission', adapter], ['interrupt', adapter]]) {
      phase = step;
      const hold = phase === 'interrupt';
      const instruction = phase === 'fresh' ? 'Remember packaged-marker-4831.' : 'Continue.';
      const offer = { target, instruction, sessionRef };
      const prepared = await active.prepare({ descriptor: active.driverDescriptor, offer, requiredToolsetIds: [] });
      assert.equal(prepared.kind, 'prepared');
      const manifest = sealRuntimeOperationManifest({ taskId: phase, runtimeId: 'opencode', descriptor: active.driverDescriptor,
        selection, workspace: { workspaceDir: cwd }, sessionRef, requiredSkillIds: [], requiredToolsetIds: [],
        forwardedEnvironmentNames: Object.keys(env) });
      const before = provider.requests.length;
      const scratch = { env: { TMPDIR: process.env.TMPDIR }, release: async () => {} };
      const session = await prepared.operation.start({ kind: 'instruction', manifest, instruction, env, scratch, mcpEnv: {} });
      const events = [];
      try {
        if (hold) {
          await Promise.race([started.promise, new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Model request did not start')), 45_000).unref())]);
          await session.interrupt();
        }
        for await (const event of session.events) events.push(event);
      } finally {
        if (hold) release.resolve();
        await session.close();
      }
      if (sessionRef) assert.equal(session.sessionRef, sessionRef);
      sessionRef = session.sessionRef;
      assert.ok(sessionRef);
      assert.ok(provider.requests.slice(before).some(request => request.text.includes('packaged-marker-4831')));
      if (phase === 'permission') {
        assert.ok(issued);
        await assert.rejects(access(path.join(cwd, 'refused.txt')), { code: 'ENOENT' });
      } else {
        assert.equal(events.filter(e => e.type === 'progress').map(e => e.text).join(''), hold ? '' : 'Local answer');
      }
      assert.equal(events.filter(e => e.type === 'turn_end').length, 1);
      assert.equal(events.at(-1).type, 'turn_end');
    }
    assert.deepEqual(proxy.attempts.filter(attempt => attempt.target === 'models.opencode.ai:443'), []);
    console.log('PASS packaged OpenCode discovery, daemon dispatch, completion, resume, permission refusal and interrupt', detected.version);
  } finally {
    release.resolve();
    await provider.close();
    await proxy.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
