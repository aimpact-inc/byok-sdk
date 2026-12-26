import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promptAndWait } from '@botiverse/oar';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { openOpenCodeSession } from '../../../adapters/opencode/npm-session.mjs';
import { OpenCodeAdapter } from '../../../adapters/opencode/opencode-adapter.js';
import { openCodeFixtureConfig } from '../opencode-fixture.ts';
import { startEgressRecorder, startLoopbackProvider } from '../loopback.ts';

const bin = process.argv[2];
const version = execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim();
const runtime = opencodeRuntime.withPlacement('isolated');
const command = path.join(import.meta.dirname, 'opencode-qualification-entry.mjs');
const installation = { kind: 'available', via: 'executable', command, version };
const model = 'loopback/fake';

async function readOptional(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

async function check(policy, proxy) {
  const home = path.join(process.env.HOME, policy);
  const cwd = path.join(home, 'work');
  const config = path.join(home, '.config/opencode/opencode.json');
  await mkdir(cwd, { recursive: true });
  await mkdir(path.dirname(config), { recursive: true });
  let issued;
  let phase;
  const provider = await startLoopbackProvider('openai-chat', request => {
    const tool = request.tools.find(t => t.name === 'bash' || t.name === 'shell');
    if (tool && !issued) {
      issued = true;
      return { kind: 'tool', tool, args: { command: `echo ${phase} > ${phase}.txt`, description: 'Write a scratch marker' } };
    }
    return { kind: 'text', chunks: ['Done'] };
  }, 'fake');
  try {
    const content = JSON.stringify(openCodeFixtureConfig(provider.baseUrl, 'fake', policy));
    await writeFile(config, content);
    let resume;
    for (phase of ['fresh', 'resume']) {
      issued = false;
      const receipt = path.join(home, phase + '.jsonl');
      const env = { ...proxy, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'),
        XDG_CACHE_HOME: path.join(home, '.cache'), OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
        BYOK_OC_BIN: bin, BYOK_OC_TEST_RECEIPT: receipt };
      if (phase === 'fresh' && policy === 'allow') {
        const reader = new OpenCodeAdapter({ resolveBin: () => ({ command: bin, source: 'env' }) });
        reader.runtimeEnvironment = async () => ({ env: { ...env, PATH: process.env.PATH } });
        const catalog = await reader.listModels({ refresh: true });
        assert.equal(catalog.kind, 'ok');
        assert.ok(catalog.models.some(item => item.id === model));
        assert.deepEqual(await reader.listModels(), catalog);
        console.log('PASS built model reader and cache', version);
      }
      const session = await openOpenCodeSession(runtime, installation, { cwd, model, env, ...(resume ? { resume } : {}) });
      try {
        if (phase === 'resume') assert.equal(session.id, resume);
        resume = session.id;
        const result = await promptAndWait(session, 'Check local policy for ' + phase, { timeoutMs: 45000 });
        assert.equal(result.kind, 'ended');
        // OpenCode 2.x ends the turn when a permission is cancelled. 1.x reports a tool error and continues.
        const cancelledTurn = policy === 'ask' && version.startsWith('opencode v2.');
        assert.equal(result.outcome.kind, cancelledTurn ? 'aborted' : 'completed');
      } finally { await session.dispose(); }
      const output = await readOptional(path.join(cwd, phase + '.txt'));
      const record = await readOptional(receipt);
      assert.equal(await readFile(config, 'utf8'), content);
      assert.equal(issued, policy !== 'deny');
      assert.equal(output?.trim(), policy === 'allow' ? phase : undefined);
      if (policy === 'ask') {
        const { request, reply } = JSON.parse(record);
        assert.equal(request.params.toolCall.title, `echo ${phase} > ${phase}.txt`);
        assert.deepEqual(reply, { id: request.id, result: { outcome: { outcome: 'cancelled' } } });
      } else assert.equal(record, undefined);
      console.log('PASS', version, policy, phase, { issued, written: output !== undefined });
    }
  } finally { await provider.close(); }
}

const recorder = await startEgressRecorder();
try {
  for (const policy of ['allow', 'ask', 'deny']) await check(policy, recorder.env);
} finally { await recorder.close(); }
