// Package only the candidate. All runtime resolution happens from a fresh
// installation outside the checkout, with the caller's Node and OpenCode CLIs.
import { execFileSync, execSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { manifest } from './manifest.mjs';
import { byokSdkPackaging } from '../../../../dist/adapters/packaging.js';

const here = import.meta.dirname;
const [format, ...bins] = process.argv.slice(2);
if (!['esm', 'cjs', 'sea'].includes(format) || !bins.length || !bins.every(bin => path.isAbsolute(bin))) {
  throw new Error('Expected esm, cjs or sea followed by absolute OpenCode paths');
}
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'byok-oc-pack-')));
const ship = path.join(root, 'relocated host');
const win = process.platform === 'win32';
try {
  execFileSync(process.execPath, [path.join(here, 'build-adapter.mjs'), root], { stdio: 'inherit' });
  const pkg = path.join(root, 'adapter');
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify(manifest));
  mkdirSync(ship);
  execSync('npm pack --ignore-scripts --silent', { cwd: pkg, stdio: 'inherit' });
  writeFileSync(path.join(ship, 'package.json'), '{"private":true}');
  execSync('npm install --ignore-scripts --omit=optional --no-fund --no-audit --registry=https://registry.npmjs.org ../adapter/byok-opencode-probe-0.0.0.tgz',
    { cwd: ship, stdio: 'inherit' });
  // Execution must not reach back into the build tree.
  rmSync(pkg, { recursive: true });
  rmSync(path.join(root, 'adapter-src'), { recursive: true });
  const bundle = path.join(format === 'sea' ? root : ship, format === 'esm' ? 'host.mjs' : 'host.cjs');
  await build({ entryPoints: [path.join(here, 'package-entry.mjs')], outfile: bundle, target: 'node24', bundle: true,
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
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
