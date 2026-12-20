// Builds the Route A Runner SEA from the shared core and the Node glue (#3413).
//
//   node harness/build-sea.mjs --out <dir> [--node <official node binary>] [--host-chain]
//
// Without --host-chain: Node's documented SEA recipe for Node 24 (--experimental-sea-config, then
// postject 1.0.0-alpha.6 from the npm registry), on Linux, macOS or Windows. With --host-chain: the desktop Host's own
// buildHostExecutable (examples/desktop-bot-app/scripts/package/bundle-host.mjs), unchanged, which needs
// an official Node >= 25.5 in SEA_NODE and the workspace installed and built.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const research = path.resolve(here, '..');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const POSTJECT = 'postject@1.0.0-alpha.6';
// The Runner refuses NODE_OPTIONS (execArgvExtension "none") and string code generation, and keeps the
// experimental-loader warning out of the stderr the Host bounds and logs.
export const RUNNER_EXEC_ARGV = ['--disallow-code-generation-from-strings', '--disable-warning=ExperimentalWarning'];

/** The single-file CommonJS Runner: the shared core and the Node glue in one function scope. */
export function runnerSource() {
  const core = readFileSync(path.join(research, 'runner', 'core.js'), 'utf8');
  const glue = readFileSync(path.join(research, 'runner', 'node-main.js'), 'utf8');
  return `'use strict';\n(function () {\n${core}\n${glue}\n})();\n`;
}

function buildWithPostject({ out, node }) {
  const work = path.join(out, 'sea-node24');
  mkdirSync(work, { recursive: true });
  const main = path.join(work, 'runner.cjs');
  writeFileSync(main, runnerSource());
  const config = path.join(work, 'sea-config.json');
  const blob = path.join(work, 'runner.blob');
  writeFileSync(config, JSON.stringify({
    main, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false,
    execArgv: RUNNER_EXEC_ARGV, execArgvExtension: 'none',
  }));
  execFileSync(node, ['--experimental-sea-config', config], { stdio: 'inherit' });
  const executable = path.join(out, 'bin', `byok-runner-node24${process.platform === 'win32' ? '.exe' : ''}`);
  mkdirSync(path.dirname(executable), { recursive: true });
  copyFileSync(node, executable);
  // Node's documented per-platform steps: macOS drops the signature first, injects into a NODE_SEA
  // segment and signs ad hoc again; Windows may leave the stale signature for postject to warn about.
  const darwin = process.platform === 'darwin';
  if (darwin) execFileSync('codesign', ['--remove-signature', executable]);
  execFileSync('npm', ['exec', '--yes', `--package=${POSTJECT}`, '--', 'postject', executable, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', SEA_FUSE,
    ...(darwin ? ['--macho-segment-name', 'NODE_SEA'] : [])], { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  if (darwin) execFileSync('codesign', ['--sign', '-', executable]);
  return executable;
}

async function buildWithHostChain({ out }) {
  if (!process.env.SEA_NODE) throw new Error('--host-chain needs SEA_NODE set to an official Node >= 25.5 binary');
  const repo = path.resolve(research, '..', '..', '..');
  const { buildHostExecutable } = await import(path.join(repo, 'examples', 'desktop-bot-app', 'scripts', 'package', 'bundle-host.mjs'));
  const work = path.join(out, 'sea-host-chain');
  mkdirSync(work, { recursive: true });
  const entry = path.join(work, 'runner-entry.cjs');
  writeFileSync(entry, runnerSource());
  const executable = path.join(out, 'bin', 'byok-runner-node26-host-chain');
  mkdirSync(path.dirname(executable), { recursive: true });
  await buildHostExecutable({ entry, format: 'sea', executable });
  return executable;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, node: { type: 'string' }, 'host-chain': { type: 'boolean' } } });
  if (!values.out) throw new Error('--out is required');
  const out = path.resolve(values.out);
  const executable = values['host-chain'] ? await buildWithHostChain({ out }) : buildWithPostject({ out, node: values.node ?? process.execPath });
  console.log(executable);
}
