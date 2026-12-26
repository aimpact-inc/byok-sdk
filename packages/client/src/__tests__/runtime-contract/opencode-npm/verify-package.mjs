// Use only release artifacts. Resolve the packaging plugin and all SDK imports
// in the disposable consumer, never via the checkout's workspace links.
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const here = import.meta.dirname;
const [artifacts, recipe, ...bins] = process.argv.slice(2);
if (!['esm', 'cjs', 'sea', 'all'].includes(recipe) || !bins.length || !bins.every(bin => path.isAbsolute(bin))) {
  throw new Error('Expected a release directory, esm/cjs/sea/all and absolute OpenCode paths');
}
const root = realpathSync(mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'byok-oc-pack-')));
const ship = path.join(root, 'relocated host');
const win = process.platform === 'win32';
try {
  const release = JSON.parse(readFileSync(path.join(artifacts, 'release-manifest.json'), 'utf8'));
  mkdirSync(ship);
  const dependencies = {};
  for (const name of ['@byok-sdk/core', '@byok-sdk/kernel', '@byok-sdk/protocol', '@byok-sdk/cloud', '@byok-sdk/server', '@byok-sdk/client']) {
    const entry = release.packages.find(item => item.package === name);
    assert.equal(entry.version, release.releaseVersion);
    const bytes = readFileSync(path.join(artifacts, entry.file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
    writeFileSync(path.join(root, entry.file), bytes);
    dependencies[name] = 'file:../' + entry.file;
  }
  writeFileSync(path.join(ship, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }));
  execSync('npm install --ignore-scripts --no-fund --no-audit --registry=https://registry.npmjs.org', { cwd: ship, stdio: 'inherit' });
  const client = path.join(ship, 'node_modules/@byok-sdk/client');
  const installed = JSON.parse(readFileSync(path.join(client, 'package.json'), 'utf8'));
  assert.equal(installed.version, release.releaseVersion);
  const { byokSdkPackaging } = await import(pathToFileURL(path.join(client, installed.exports['./packaging'].import)));
  console.log('Installed SDK', installed.version, release.sourceGitSha, 'OAR', installed.dependencies['@botiverse/oar']);
  const fixture = path.join(ship, 'fixture');
  mkdirSync(fixture);
  for (const file of ['package-entry.mjs', '../loopback.ts', '../opencode-fixture.ts']) {
    copyFileSync(path.join(here, file), path.join(fixture, file));
  }
  for (const format of recipe === 'all' ? ['esm', 'cjs', 'sea'] : [recipe]) {
    console.log('Testing', format);
    await check(format, byokSdkPackaging);
  }
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }

async function check(format, byokSdkPackaging) {
  const bundle = path.join(format === 'sea' ? root : ship, format === 'esm' ? 'host.mjs' : 'host.cjs');
  await build({ entryPoints: [path.join(ship, 'fixture/package-entry.mjs')], outfile: bundle, target: 'node24', bundle: true, logLevel: 'silent',
    platform: 'node', format: format === 'esm' ? 'esm' : 'cjs', plugins: [byokSdkPackaging({ format })] });
  let command = process.execPath;
  let args = [bundle];
  if (format === 'sea') {
    const config = path.join(root, 'sea.json');
    command = path.join(ship, win ? 'host.exe' : 'host');
    writeFileSync(config, JSON.stringify({ main: bundle, output: command, disableExperimentalSEAWarning: true }));
    execFileSync(process.env.SEA_NODE ?? process.execPath, ['--build-sea', config], { stdio: 'inherit' });
    chmodSync(command, 0o755);
    if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', command]);
    copyFileSync(process.execPath, path.join(ship, win ? 'node.exe' : 'node'));
    args = [];
  }
  for (const bin of bins) {
    const home = mkdtempSync(path.join(root, 'home-'));
    const env = {
      PATH: [format === 'sea' ? ship : path.dirname(process.execPath), ...(win
        ? [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot]
        : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(path.delimiter),
      ...(win ? { SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT } : {}),
      HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, LANG: 'en_US.UTF-8',
      XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
      XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache'),
      OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    };
    execFileSync(command, [...args, bin], { cwd: ship, env, stdio: 'inherit', timeout: 180_000 });
  }
}
