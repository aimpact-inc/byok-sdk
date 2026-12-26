import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// The package split changes scripts, exports and dependencies together. Pin the
// reviewed Git inventory (path, mode and blob for each manifest and the lock).
// A new topology or a single extra manifest edit needs a new review.
const inventoryPath = /^(?:bun\.lock|(?:(?:packages|examples)\/[^/]+\/)?package\.json)$/;
const reviewed = 'aebda743a14d4a2fa5d4b19411e065076796fdd9f00a0b4cabcbc59e1ea45763';
const migrationBases = new Set([
  '0ce8e38b754636cdfc5bcfc62b2a23b1b36baef5724da80a203177344847e9db',
  'd87e502bcdc3e4b513077996b90a9a3dba697b96d6979138c496036ce48492d5',
]);
const beforeBuildOrder = '7a0d938dfee8ffa2a6e11d641949b79e23d7022b9977d4268b2e37c1560eb880';

export function packageSplit(paths, { base, cwd = process.cwd() }) {
  if (!paths.includes('bun.lock') || !paths.includes('package.json') || !/^[a-f0-9]{40}$/.test(base ?? '')) return;
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const tree = ref => git('ls-tree', '-r', ref).trimEnd().split('\n');
  const digest = rows => createHash('sha256').update(rows.filter(line => inventoryPath.test(line.split('\t')[1])).join('\n') + '\n').digest('hex');
  const previous = tree(base);
  const from = digest(previous);
  const removal = migrationBases.has(from);
  if (!removal && from !== beforeBuildOrder) return;
  if (digest(tree('HEAD')) !== reviewed) throw new Error('Reviewed CI mapping required: package split manifest or lock drift');
  const changed = git('diff', '--no-renames', '--name-only', base, 'HEAD').trimEnd().split('\n').filter(file => inventoryPath.test(file));
  if (changed.some(file => !paths.includes(file)) || git('diff', '--name-only', 'HEAD', '--', ...changed)) {
    throw new Error('Incomplete or dirty package split inventory');
  }
  const retired = new Set();
  if (removal) {
    const removed = /^packages\/(?:client|cloud|cloud-dataplane|core|keys|protocol|server)\//;
    for (const row of previous) {
      const file = row.split('\t')[1];
      if (removed.test(file) && !existsSync(resolve(cwd, file))) retired.add(file);
    }
  }
  return { removal, manifests: new Set(changed), retired };
}
