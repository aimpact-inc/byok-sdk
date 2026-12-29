/**
 * Proves the condition of the update from 0.57: a turn in 0.57.1, the update and a turn, back to 0.57.1 and a turn.
 *
 * `node run.mjs <empty folder>`, in CI, after `bun ci` and `bun run build`. It needs the tag v0.57.1. Each start is a
 * process of its own, with the real code of its version, over the same folders.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const TAG = 'v0.57.1';
const APP = 'examples/desktop-bot-app';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKOUT = path.resolve(HERE, '../../../../../..');
const PHASE = `./${path.relative(path.join(CHECKOUT, APP), path.join(HERE, 'phase.ts')).replaceAll(path.sep, '/')}`;

const [work] = process.argv.slice(2);
if (work === undefined) throw new Error('usage: run.mjs <empty folder>');
const run = (cwd, command, ...args) => { execFileSync(command, args, { cwd, stdio: 'inherit', timeout: 15 * 60_000 }); };

/** Builds the phases with the code of a checkout, in its app, where its packages are found. */
async function bundle(checkout) {
  const app = path.join(checkout, APP), outfile = path.join(app, 'way-back.phase.mjs');
  await build({ absWorkingDir: app, entryPoints: [PHASE], bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'error', outfile });
  return outfile;
}

const old = path.resolve(work, 'old');
mkdirSync(old, { recursive: true });
const archive = path.resolve(work, 'old.tar');
run(CHECKOUT, 'git', 'archive', '--output', archive, TAG);
run(old, 'tar', '-xf', archive);
run(old, 'bun', 'install', '--frozen-lockfile', '--ignore-scripts');
run(old, 'bun', 'run', '--filter', './packages/*', '--if-present', 'build');
mkdirSync(path.dirname(path.join(old, APP, PHASE)), { recursive: true });
copyFileSync(path.join(HERE, 'phase.ts'), path.join(old, APP, PHASE));

const before = await bundle(old), after = await bundle(CHECKOUT);
try {
  for (const first of ['first', 'first by hand']) {
    // Short, because the socket of the daemon is in it.
    const user = mkdtempSync(path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'byok-back-'));
    try {
      for (const [bundled, phase] of [[before, first], [after, 'updated'], [before, 'back']]) run(path.dirname(bundled), process.execPath, bundled, phase, user);
    } finally {
      rmSync(user, { recursive: true, force: true, maxRetries: 5 });
    }
  }
} finally {
  rmSync(after, { force: true });
}
