import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { agentMemoryHelperSourceDigest, agentMemoryHelperSourceFiles } from '../../packages/platform/scripts/agent-memory-helper-source.mjs';

const sourcePath = 'packages/platform/native/agent-memory-fs';
const attributes = readFileSync(new URL('../../.gitattributes', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function fixture(t, attrs) {
  const cwd = mkdtempSync(join(tmpdir(), 'helper-native-checkout-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = join(cwd, sourcePath);
  mkdirSync(source, { recursive: true });
  const inputs = new URL(`../../${sourcePath}/`, import.meta.url);
  for (const name of agentMemoryHelperSourceFiles(fileURLToPath(inputs))) {
    const target = join(source, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(new URL(name, inputs)));
  }
  writeFileSync(join(cwd, '.gitattributes'), attrs);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init'); git('config', 'core.autocrlf', 'true'); git('config', 'core.safecrlf', 'false');
  git('add', '.'); git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'fixture');
  return { cwd, source, git, base: git('rev-parse', 'HEAD').trim() };
}

test('real autocrlf checkout preserves every native helper input', t => {
  const { source, git } = fixture(t, attributes);
  const digest = agentMemoryHelperSourceDigest(source);
  const inputs = agentMemoryHelperSourceFiles(source).map(name => [name, readFileSync(join(source, name))]);
  rmSync(source, { recursive: true });
  git('checkout-index', '--all', '--force');
  for (const [name, bytes] of inputs) {
    assert.ok(readFileSync(join(source, name)).equals(bytes), `autocrlf changed ${name}`);
  }
  assert.equal(agentMemoryHelperSourceDigest(source), digest);
});
