import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The retired `@byok/` package identity and `salesko` product identity must not
// come back in shipped code, workflows, deploy material or docs. Node built-ins
// only: CI runs this on every PR without an install, and check:release-graph
// runs it again through check-package-graph.mjs.
const scanRoots = [
  'packages',
  '.github',
  'deploy',
  'examples',
  'templates',
  'docs/spec.md',
  'docs/architecture',
  'docs/protocol.md',
  'docs/security.md',
  'docs/security-review-m5-pilot-entry.md',
  'docs/device-setup.md',
  'docs/host-im-adapter.md',
  'docs/host-local-storage-layout.md',
  'docs/host-runtime-isolation-matrix.md',
  'ARCHITECTURE-PROPOSAL-byok-platform.md',
  'package.json',
  'bun.lock',
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'docs/changelog.d',
  'docs/releases/next',
];
const textExtensions = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml']);
const retiredSaleskoPattern = /salesko/i;

export function checkRetiredIdentities(repoRoot) {
  const scanFiles = [];
  function collect(relativePath) {
    const absolutePath = path.join(repoRoot, relativePath);
    if (!existsSync(absolutePath)) return;
    const stat = statSync(absolutePath);
    if (stat.isDirectory()) {
      const normalizedPath = relativePath.split(path.sep).join('/');
      if (
        ['node_modules', 'dist'].includes(path.basename(relativePath)) ||
        normalizedPath === 'deploy/sql' ||
        normalizedPath === 'docs/architecture/snapshots' ||
        normalizedPath === 'packages/client/upgrade-history' ||
        normalizedPath.endsWith('/src/__tests__/golden')
      ) return;
      for (const entry of readdirSync(absolutePath)) collect(path.join(relativePath, entry));
      return;
    }
    if (textExtensions.has(path.extname(relativePath)) || ['package.json', 'bun.lock'].includes(relativePath)) {
      scanFiles.push(relativePath);
    }
  }
  for (const root of scanRoots) collect(root);
  const errors = [];
  for (const relativePath of scanFiles) {
    const content = readFileSync(path.join(repoRoot, relativePath), 'utf8');
    if (content.includes('@byok/')) {
      errors.push(`${relativePath}: contains retired @byok/ package identity`);
    }
    if (retiredSaleskoPattern.test(content)) {
      errors.push(`${relativePath}: contains retired salesko product identity`);
    }
  }
  return errors;
}

if (import.meta.main) {
  const errors = checkRetiredIdentities(fileURLToPath(new URL('../..', import.meta.url)));
  if (errors.length > 0) {
    for (const error of errors) console.error(`[retired-identities] ${error}`);
    process.exit(1);
  }
  console.log('[retired-identities] OK: no retired @byok/ or salesko identity in the scanned files');
}
