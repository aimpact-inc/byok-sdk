// Run inside the relocated Host. Resolve the installed ESM driver from disk,
// including when a SEA's built-in require can only load core modules.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { startEgressRecorder, startLoopbackProvider } from '../loopback.ts';
import { openCodeFixtureConfig } from '../opencode-fixture.ts';

async function verify() {
  if (process.send) throw new Error('Catalog worker re-entered the packaged Host');
  const { OpenCodeAdapter, sealRuntimeOperationManifest } = createRequire(import.meta.url)('byok-opencode-probe');
  const command = process.argv[2];
  const home = process.env.HOME;
  const cwd = path.join(home, 'task workspace');
  const model = 'loopback/fake';
  const selection = { mode: 'device-default' };
  const target = { lane: 'harness', harnessId: 'opencode', selection };

  const proxy = await startEgressRecorder();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let hold = false;
  const provider = await startLoopbackProvider('openai-chat', async request => {
    if (hold && request.model && request.tools.length) {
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
    const adapter = new OpenCodeAdapter({ resolveBin: () => ({ command, source: 'env' }), models: [model],
      runtimeEnvironment: { base: 'allowlist', pass: ['XDG_*', 'OPENCODE_*', ...Object.keys(proxy.env)] } });
    const { env } = await adapter.runtimeEnvironment();
    const detected = await adapter.detect();
    assert.equal(detected.kind, 'available');
    const catalog = await adapter.listModels({ refresh: true });
    assert.equal(catalog.kind, 'ok');
    assert.ok(catalog.models.some(item => item.id === model));
    assert.deepEqual(await adapter.listModels(), catalog);
    let sessionRef;
    for (const phase of ['fresh', 'resume', 'interrupt']) {
      hold = phase === 'interrupt';
      const instruction = phase === 'fresh' ? 'Remember packaged-marker-4831.' : 'Continue.';
      const offer = { target, instruction, sessionRef };
      const prepared = await adapter.prepare({ descriptor: adapter.descriptor, offer, requiredToolsetIds: [] });
      assert.equal(prepared.kind, 'prepared');
      const manifest = sealRuntimeOperationManifest({ taskId: phase, runtimeId: 'opencode', descriptor: adapter.descriptor,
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
      assert.equal(events.filter(e => e.type === 'progress').map(e => e.text).join(''), hold ? '' : 'Local answer');
      assert.equal(events.filter(e => e.type === 'turn_end').length, 1);
      assert.equal(events.at(-1).type, 'turn_end');
    }
    assert.deepEqual(proxy.attempts.filter(attempt => attempt.target === 'models.opencode.ai:443'), []);
    console.log('PASS packaged OpenCode discovery, completion, resume and interrupt', detected.version);
  } finally {
    release.resolve();
    await provider.close();
    await proxy.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
