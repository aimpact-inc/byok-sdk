/**
 * The runtime subpath's shape, pinned at three layers.
 *
 * `./runtime` is the Worker-loadable online surface, and its whole value is
 * what it does NOT carry: the Node-only migrate/migrations-dir/cleanup
 * operations stay on the package root. A symbol leaking either way — an
 * online export missing from the subpath, or an operations export appearing
 * on it — would silently re-split the surface between two authorities, so the
 * module namespace is asserted by name rather than by sampling.
 *
 * The second layer is the source graph: importing `../runtime` under Node
 * proves the online subgraph loads at all. The third is the projection:
 * `dist/runtime.js` and the chunks it loads must not name a node builtin,
 * because those files are what a Worker bundler pulls in. This follows the same convention as
 * `migrations-dir.test.ts`: a missing build is a hard failure, not a skip —
 * `bun run build` runs before `bun run test` in CI for exactly this reason,
 * and a silently skipped projection check is the hole this file exists to
 * close.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as migrateEntry from '../postgres-migrate';
import * as runtime from '../runtime';

const DIST_RUNTIME = new URL('../../dist/runtime.js', import.meta.url);
const DIST_RUNTIME_TYPES = new URL('../../dist/runtime.d.ts', import.meta.url);

if (!existsSync(DIST_RUNTIME)) {
  throw new Error(
    `build this package before running its tests: ${fileURLToPath(DIST_RUNTIME)} is missing`,
  );
}

/** Every online symbol the subpath must carry, by name. */
const ONLINE_EXPORTS = [
  // Portable maintenance policy and its shared error contract
  'CloudCleanupError',
  // pool
  'createByokPool',
  // cloud-local stores
  'PostgresDeviceAssertionReplayAuthority',
  'PostgresDeviceDirectory',
  'PostgresPairingCodeStore',
  'PostgresProofReceiptRetentionAuthority',
  'PostgresRunStore',
  'createPostgresCloudStores',
  // the composition's store wire-epoch fence
  'POSTGRES_STORE_EPOCH_UNSUPPORTED',
  'PostgresStoreEpochUnsupportedError',
  // R2 blobs
  'ObjectStoreRequestError',
  'R2BlobStoreError',
  'R2CloudBlobStore',
  'R2ObjectMaintenanceStore',
  // core stores
  'PostgresObjectStore',
  'PostgresQuotaStore',
  'createPostgresCoreStores',
  // truth
  'PostgresTruthCommitter',
];

/** Operations that belong to the root entry and must never reach the subpath. */
const NODE_ONLY_EXPORTS = [
  'migrate',
  'migrationsDir',
  'readMigrationFiles',
  'MigrationChecksumMismatchError',
  'MigrationFilenameError',
  'verifyMigrations',
  'MigrationStateMismatchError',
  'PostgresCloudCleanup',
];

const runtimeNamespace = runtime as unknown as Record<string, unknown>;
const migrateNamespace = migrateEntry as unknown as Record<string, unknown>;
const runtimeKeys = Object.keys(runtime);

describe('the runtime subpath', () => {
  it('exports migration verification only from the postgres/migrate entry', () => {
    expect(migrateNamespace.verifyMigrations).toBeTypeOf('function');
    expect(migrateNamespace.MigrationStateMismatchError).toBeDefined();
    expect(runtimeNamespace.verifyMigrations).toBeUndefined();
    expect(runtimeNamespace.MigrationStateMismatchError).toBeUndefined();
  });

  it('exports the online surface', () => {
    expect(runtimeKeys.sort()).toEqual([...ONLINE_EXPORTS].sort());
    for (const name of ONLINE_EXPORTS) {
      expect(runtimeNamespace[name], name).toBeDefined();
    }
  });

  it('carries none of the Node-only operations', () => {
    for (const name of NODE_ONLY_EXPORTS) {
      expect(runtimeKeys, name).not.toContain(name);
    }
  });

  it('is disjoint from the Node-only postgres/migrate entry', () => {
    const migrateKeys = new Set(Object.keys(migrateEntry));
    for (const key of runtimeKeys) {
      expect(migrateKeys.has(key), `postgres/migrate entry should not duplicate runtime export ${key}`).toBe(false);
    }
  });

  it('is what the package manifest exposes as ./postgres', async () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, { types?: string; import?: string }> };
    expect(manifest.exports['./postgres']).toEqual({
      types: './dist/runtime.d.ts',
      import: './dist/runtime.js',
    });
    expect(manifest.exports['./postgres/migrate']).toEqual({
      types: './dist/postgres-migrate.d.ts',
      import: './dist/postgres-migrate.js',
    });
    expect(existsSync(DIST_RUNTIME_TYPES)).toBe(true);
  });

  it('projects to files with no node builtin in them', () => {
    // `pg` is external to this build, so a node specifier here can only come
    // from this package's own online subgraph reaching a Node module.
    const seen = new Set<string>();
    const visit = (file: URL): void => {
      if (seen.has(file.href)) return;
      seen.add(file.href);
      const code = readFileSync(file, 'utf8');
      for (const [, specifier] of code.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
        expect(isBuiltin(specifier!), `${fileURLToPath(file)} loads ${specifier}`).toBe(false);
        if (specifier!.startsWith('.')) visit(new URL(specifier!, file));
      }
    };
    for (const entry of ['runtime.js', 'index.js', 'internal.js']) visit(new URL(`../../dist/${entry}`, import.meta.url));
    expect(seen.size).toBeGreaterThan(3);
  });
});
