/**
 * Proves the condition of the update from 0.57: a turn in 0.57.1, the update and a turn, back to 0.57.1 and a turn. In each
 * of them a watch finds something, and the settings of the AI services are those of the owner.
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
const FOLDER = path.relative(CHECKOUT, HERE);

const [work] = process.argv.slice(2);
if (work === undefined) throw new Error('usage: run.mjs <empty folder>');
const run = (cwd, command, ...args) => { execFileSync(command, args, { cwd, stdio: 'inherit', timeout: 15 * 60_000 }); };

/** Builds a program with the code of a checkout, in its app, where its packages are found. */
async function bundle(checkout, file) {
  const app = path.join(checkout, APP), outfile = path.join(app, `way-back.${path.parse(file).name}.mjs`);
  await build({ absWorkingDir: app, entryPoints: [path.join(checkout, FOLDER, file)], bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'error', outfile });
  return outfile;
}

const old = path.resolve(work, 'old');
mkdirSync(old, { recursive: true });
const archive = path.resolve(work, 'old.tar');
run(CHECKOUT, 'git', 'archive', '--output', archive, TAG);
run(old, 'tar', '-xf', archive);
run(old, 'bun', 'install', '--frozen-lockfile', '--ignore-scripts');
run(old, 'bun', 'run', '--filter', './packages/*', '--if-present', 'build');
mkdirSync(path.join(old, FOLDER), { recursive: true });
for (const [file, as = file] of [['phase.ts'], ['worker.ts'], ['add-watch-0.57.1.mjs'], ['watches-0.57.1.mjs', 'watches.ts']]) {
  copyFileSync(path.join(HERE, file), path.join(old, FOLDER, as));
}

const before = await bundle(old, 'phase.ts'), addWatch = await bundle(old, 'add-watch-0.57.1.mjs'), after = await bundle(CHECKOUT, 'phase.ts');
try {
  for (const watched of ['watched', 'watched by hand']) {
    // Short, because the socket of the daemon is in it.
    const user = mkdtempSync(path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'byok-back-'));
    try {
      const start = (bundled, ...args) => { run(path.dirname(bundled), process.execPath, bundled, ...args, user); };
      start(before, 'first');
      start(addWatch);
      start(before, watched);
      start(after, 'updated');
      start(before, 'back');
    } finally {
      rmSync(user, { recursive: true, force: true, maxRetries: 5 });
    }
  }
} finally {
  rmSync(after, { force: true });
}
