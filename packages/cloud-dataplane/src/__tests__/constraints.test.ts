/**
 * The S4A-a constraint list, made executable.
 *
 * These are properties that are cheap to state, expensive to lose, and
 * invisible in a normal test run: a CI job deleted or renamed so the dataplane
 * suites quietly go back to skipping, a `DROP` reaching the runner, a `pg`
 * import leaking upward into the platform-neutral packages. None of them would
 * fail a behavioral test — they show up as missing coverage or a lost table
 * much later.
 *
 * "Shipped source" is `src/**` minus `src/__tests__/**`: the test tree is
 * excluded from `tsconfig.build.json` and unreachable from the tsup entry, so
 * it may read files to prove things about the source that does not.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { CONFIGURED_TOOLSETS_MAX_ITEMS } from '@byok-sdk/protocol';
import { describe, expect, it } from 'vitest';

const SRC_URL = new URL('../', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);

interface SourceFile {
  readonly path: string;
  readonly text: string;
}

function listSources(directory: URL, prefix = ''): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      files.push(...listSources(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`));
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    files.push({
      path: `${prefix}${entry.name}`,
      text: readFileSync(new URL(entry.name, directory), 'utf8'),
    });
  }
  return files;
}

const ALL_SOURCES = listSources(SRC_URL);
const SHIPPED = ALL_SOURCES.filter((file) => !file.path.startsWith('__tests__/'));

/** This file necessarily writes down every pattern it forbids, so it excludes itself. */
const SCANNER = '__tests__/constraints.test.ts';

/** Drops comments so a scan sees declarations, not prose about declarations. */
function code(text: string): string {
  return text.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/(^|[^:])\/\/.*$/gm, '$1');
}

function shipped(path: string): string {
  const file = SHIPPED.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`No such shipped source file: ${path}`);
  return code(file.text);
}

function repoFile(relativePath: string): string {
  return readFileSync(new URL(relativePath, REPO_ROOT_URL), 'utf8');
}

describe('the device-presence toolset constraint', () => {
  const migration = repoFile('deploy/sql/0001_schema.sql');

  it('keeps the SQL inventory bound aligned with the protocol authority', () => {
    expect(migration).toContain(
      `jsonb_array_length(configured_toolsets) <= ${CONFIGURED_TOOLSETS_MAX_ITEMS}`,
    );
  });
});

describe('the CI dataplane job', () => {
  const workflow = repoFile('.github/workflows/ci.yml');

  it('exists as a job that sets BYOK_REQUIRE_DATAPLANE', () => {
    // The whole point of the flag: with it set, a missing
    // BYOK_TEST_POSTGRES_URL is a hard failure rather than a skip. If this job
    // is ever deleted or renamed, the dataplane suites go back to skipping
    // everywhere and nothing else notices — so its existence is pinned here.
    expect(workflow).toMatch(/^ {2}dataplane:$/m);
    expect(workflow).toContain('BYOK_REQUIRE_DATAPLANE');
    expect(workflow).toContain('BYOK_TEST_POSTGRES_URL');
    // Both halves, because from S4A-c the conformance scope includes a blob
    // port whose Postgres composition signs against the S3 substrate. A job
    // carrying only the database URL would hard-fail at import, which is the
    // correct behavior and a terrible thing to discover by pushing.
    expect(workflow).toContain('BYOK_TEST_S3_ENDPOINT');
  });

  it('starts the substrate with the same command the skip message prints', () => {
    expect(workflow).toContain('docker compose -f docker-compose.test.yml up -d --wait');
  });

  it('runs BOTH compositions of the cloud conformance suite', () => {
    // One assertion source, two compositions, one job: a divergence between
    // them has to be a failure here, not a discrepancy discovered later.
    expect(workflow).toContain('bun run --filter @byok-sdk/cloud-dataplane test');
    expect(workflow).toContain('bun run --filter @byok-sdk/conformance test');
  });

  it('opts the live workerd runtime E2E into the same job', () => {
    // The Worker E2E (worker-e2e.test.ts) is opt-in locally — it spawns
    // `wrangler dev`, heavier than a suite — so its gate is a second env pair
    // on the same substrate law: BYOK_TEST_WORKER_DATAPLANE opts in,
    // BYOK_REQUIRE_WORKER_DATAPLANE makes an unmet gate a hard failure
    // instead of a skip. Deleted here, that suite goes back to skipping
    // everywhere and nothing else notices — the same hole the flag above
    // exists to close, pinned the same way.
    expect(workflow).toContain('BYOK_REQUIRE_WORKER_DATAPLANE');
    expect(workflow).toContain('BYOK_TEST_WORKER_DATAPLANE');
  });

  it('uses the repository Node pin except for Node 26 forward-compatibility and SEA builds', () => {
    const setups = workflow.match(/^\s+(?:- )?uses: actions\/setup-node@[0-9a-f]{40} # v7\.\d+\.\d+$/gm) ?? [];
    const versionFiles = workflow.match(/node-version-file: \.node-version/g) ?? [];
    const node26 = workflow.match(/node-version: '26'/g) ?? [];
    expect(repoFile('.node-version').trim()).toBe('24.22.3');
    expect(setups.length).toBeGreaterThan(0);
    expect(node26).toHaveLength(7);
    expect(versionFiles).toHaveLength(setups.length - node26.length);
    expect(workflow).toContain("node: [baseline, '26']");
    expect(workflow).toContain("if: matrix.node == 'baseline'");
  });
});

describe('the CI bun toolchain', () => {
  const workflow = repoFile('.github/workflows/ci.yml');
  const rootManifest = JSON.parse(repoFile('package.json')) as { packageManager?: string };

  it('uses root packageManager as the single exact Bun version authority', () => {
    expect(rootManifest.packageManager).toBe('bun@1.5.0');
    expect(workflow).not.toContain('bun-version:');
    expect(workflow).toContain('test "$(bun --version)" = "$BUN_EXPECTED_VERSION"');
    expect(workflow).toContain("require('./package.json').packageManager.slice(4)");
    expect(workflow).not.toContain('pnpm');
  });

  it('pairs every Bun setup with one frozen install', () => {
    const setups = workflow.match(/^\s+(?:- )?uses: oven-sh\/setup-bun@[0-9a-f]{40} # v2\.\d+\.\d+$/gm) ?? [];
    const installs = workflow.match(/run: bun ci/g) ?? [];
    expect(setups.length).toBeGreaterThan(0);
    expect(installs).toHaveLength(setups.length);
  });
});

describe('the compose substrate', () => {
  const compose = repoFile('docker-compose.test.yml');

  it('defines both dataplane services', () => {
    expect(compose).toMatch(/^ {2}postgres:$/m);
    expect(compose).toMatch(/^ {2}seaweedfs:$/m);
  });

  it('pins the S3 substrate by release tag and image digest', () => {
    // The S3 substrate is the independent verifier the object suite leans on.
    // A floating tag would let a re-push change what adjudicates a signature
    // without a diff here; the digest turns that into a pull failure.
    expect(compose).toMatch(/^ {4}image: chrislusf\/seaweedfs:\d+\.\d+@sha256:[0-9a-f]{64}$/m);
    expect(compose).toMatch(/^ {4}command: mini .*-volume\.max=\d+/m);
  });

  it('healthchecks both, so --wait means something', () => {
    expect(compose.match(/healthcheck:/g)).toHaveLength(2);
  });

  it('uses no named volume, so every run starts from an empty database', () => {
    // The one bind mount is an immutable init fixture. A named volume would
    // make "fresh install + migrate-up" depend on whoever last ran `down -v`.
    expect(compose).not.toMatch(/^volumes:$/m);
    expect(compose).toContain('schema-authority-bootstrap.sql');
  });

  it('bootstraps the Worker application role with one database-scoped schema authority', () => {
    const bootstrap = repoFile('packages/cloud-dataplane/src/__tests__/fixtures/schema-authority-bootstrap.sql');
    expect(bootstrap).toContain('CREATE ROLE byok_worker_e2e');
    expect(bootstrap).toContain('CREATE SCHEMA byok_worker_e2e AUTHORIZATION byok_worker_e2e');
    expect(bootstrap).toContain('ALTER ROLE byok_worker_e2e IN DATABASE byok_test');
    expect(bootstrap).toContain('SET search_path TO byok_worker_e2e, public');
  });

  it('does not restore client-side schema authority in the dataplane substrate', () => {
    const support = repoFile('packages/cloud-dataplane/src/__tests__/support/dataplane.ts');
    const releaseSmoke = repoFile('scripts/release/pg-migrate-smoke.mjs');
    expect(support).toContain('ALTER ROLE ${quoteIdentifier(role)} IN DATABASE ${quoteIdentifier(database)} SET search_path');
    expect(support).not.toContain('options: `-c search_path=');
    expect(support).not.toContain("query('SET search_path");
    expect(support).not.toContain('query(`SET search_path');
    expect(releaseSmoke).toContain('ALTER ROLE byok_empty IN DATABASE %I SET search_path');
    expect(releaseSmoke).toContain('ALTER ROLE byok_legacy_v042 IN DATABASE %I SET search_path');
    expect(releaseSmoke).toContain("current_user: 'byok_empty', current_schema: 'byok_empty'");
    expect(releaseSmoke).toContain("role-isolated migrations must leave public empty");
    expect(releaseSmoke).toContain('DROP SCHEMA IF EXISTS byok_legacy_v042 CASCADE');
    expect(releaseSmoke).toContain('DROP ROLE byok_legacy_v042');
    expect(releaseSmoke).toContain('DROP SCHEMA IF EXISTS byok_empty CASCADE');
    expect(releaseSmoke).toContain('DROP ROLE byok_empty');
    expect(releaseSmoke).not.toContain("options: '-c search_path=");
    expect(releaseSmoke).not.toContain("query('SET search_path");
  });
});

describe('the deployment surface', () => {
  const sample = repoFile('deploy/env/hosted.env.example');

  /** Every `KEY=VALUE` line, comments and blanks dropped. */
  const assignments = sample
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => {
      const separator = line.indexOf('=');
      return { key: line.slice(0, separator), value: line.slice(separator + 1) };
    });

  it('carries a non-trivial set of assignments', () => {
    expect(assignments.length).toBeGreaterThan(5);
    for (const { key } of assignments) expect(key).toMatch(/^[A-Z][A-Z0-9_]*$/);
  });

  it('holds no value that could be a real credential', () => {
    // `deploy/` is tracked, so a secret committed here is a secret published.
    // Two shapes are allowed: an explicit `REPLACE_` placeholder, or a value
    // that is plainly not a secret (a region, a byte count, a capability list).
    // Anything with a long unbroken run of credential-shaped characters — a
    // base64 key, a hex token, an access key id — is neither.
    for (const { key, value } of assignments) {
      if (value.includes('REPLACE_')) continue;
      expect(value, `${key} is neither a placeholder nor obviously non-secret`).not.toMatch(
        /[A-Za-z0-9+/=]{20,}/,
      );
    }
  });

  it('declares the capabilities an object-storage composition can actually serve', () => {
    // The split's operational consequence: a deployment whose bytes live in R2
    // has no byte-proxy path, so `blobs.contentproxy` must NOT appear here. The
    // routes would not mount either way — a proxy is required as well as a
    // declaration — but a sample that over-declares teaches the wrong thing.
    const capabilities = assignments.find((entry) => entry.key === 'BYOK_CAPABILITIES');
    expect(capabilities?.value).toContain('blobs.presigned');
    expect(capabilities?.value).not.toContain('blobs.contentproxy');
  });

  it('ships a migrate script that runs the runner and nothing else', () => {
    const script = repoFile('deploy/scripts/migrate');
    expect(script.startsWith('#!')).toBe(true);
    expect(script).toContain('DATABASE_URL');
    // The runner owns ordering, locking, transactions, the ledger, and the
    // checksum check. A script that reimplemented any of it would be a second
    // source of truth about how this schema moves.
    expect(script).toContain('migrate(pool');
    expect(script).not.toMatch(/\bDROP\b/i);
    expect(script).not.toMatch(/\bpsql\b/);
  });
});

describe('the migration runner', () => {
  const runner = shipped('migrate.ts');

  it('has no down, drop, or truncate path', () => {
    // Rollback is "revert the application, leave the tables" (sprint S4A.6). A
    // destructive path that exists is a destructive path that eventually runs.
    expect(runner).not.toMatch(/\bDROP\b/i);
    expect(runner).not.toMatch(/\bTRUNCATE\b/i);
    expect(runner).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(runner).not.toMatch(/\bdown\b/i);
  });

  it('carries exactly one CREATE TABLE: the ledger it bootstraps', () => {
    // Every other table belongs to a file under `deploy/sql/`. Two sources of
    // schema truth is the failure this pins.
    expect(runner.match(/CREATE TABLE/gi)).toHaveLength(1);
    expect(runner).toContain('byok_schema_migration');
  });

  it('applies each file and its ledger row in one transaction', () => {
    expect(runner).toContain("'BEGIN'");
    expect(runner).toContain("'COMMIT'");
    expect(runner).toContain("'ROLLBACK'");
  });

  it('takes and releases the advisory lock', () => {
    expect(runner).toContain('pg_advisory_lock');
    expect(runner).toContain('pg_advisory_unlock');
  });
});

describe('dependency boundaries', () => {
  it('scans a non-trivial source tree', () => {
    expect(SHIPPED.length).toBeGreaterThan(8);
    expect(ALL_SOURCES.some((file) => file.path === SCANNER)).toBe(true);
  });

  it('imports nothing outside core, cloud, pg, aws4fetch, fast-xml-parser, and node builtins', () => {
    // `aws4fetch` is a single-file WebCrypto SigV4 signer, chosen over
    // `@aws-sdk/client-s3` for five actions' worth of need: a hundred
    // transitive packages is the smaller half of the objection, and the AWS
    // SDK's ambient credential provider chain — an authorization source nobody
    // configured — is the larger one (design §3).
    // ListObjectsV2 is the one S4B-c surface aws4fetch does not decode. The
    // dedicated XML dependency keeps pagination fail-closed without replacing
    // the signer or importing the AWS SDK credential-provider graph.
    const allowed = new Set([
      '@byok-sdk/core',
      '@byok-sdk/cloud',
      '@byok-sdk/cloud/experimental/saas-host',
      '@byok-sdk/protocol',
      'pg',
      'aws4fetch',
      'fast-xml-parser',
    ]);
    for (const file of SHIPPED) {
      const stripped = code(file.text);
      for (const [, specifier] of stripped.matchAll(/from\s+'([^']+)'/g)) {
        if (specifier === undefined) continue;
        if (specifier.startsWith('.') || specifier.startsWith('node:')) continue;
        expect(allowed, `${file.path} imports ${specifier}`).toContain(specifier);
        if (specifier === '@byok-sdk/cloud/experimental/saas-host') {
          expect(
            file.path === 'stores/saas-host.ts',
            `@byok-sdk/cloud/experimental/saas-host is scoped to stores/saas-host.ts only, found in ${file.path}`,
          ).toBe(true);
          expect(
            stripped,
            `${file.path} must import @byok-sdk/cloud/experimental/saas-host as type-only so runtime closure stays minimal`,
          ).not.toMatch(/import\s+(?!type\b)[^;]*from\s+'@byok-sdk\/cloud\/experimental\/saas-host'/);
        }
      }
    }
  });

  it('keeps the pg dependency out of the platform-neutral packages', () => {
    // `@byok-sdk/core` and `@byok-sdk/cloud` have to stay loadable on Workers, which is
    // the entire reason this package exists as a separate one.
    for (const manifest of ['packages/core/package.json', 'packages/cloud/package.json']) {
      expect(repoFile(manifest), manifest).not.toContain('"pg"');
    }
  });

  it('holds no module-level mutable binding', () => {
    for (const file of SHIPPED) {
      const moduleLevelMutable = code(file.text)
        .split('\n')
        .filter((line) => /^(let|var)\s/.test(line));
      expect(moduleLevelMutable, file.path).toEqual([]);
    }
  });
});

describe('tenant plumbing', () => {
  it('brands a TenantId only where a database row becomes a record', () => {
    // The stores are the boundary between an untyped `text` column and core's
    // branded identity. Anywhere else, a cast would be a tenant conjured from
    // a value nobody validated.
    const offenders = SHIPPED.filter(
      (file) => !file.path.startsWith('stores/') && /as TenantId\b/.test(file.text),
    );
    expect(offenders.map((file) => file.path)).toEqual([]);
  });

  it('reads time through the injected clock, never the database', () => {
    // `now()` in a store would make every TTL unassertable under a test clock,
    // and the conformance suite's expiry dimensions would have to sleep.
    // The lookbehind is what distinguishes SQL's `now()` from the injected
    // clock's `this.#clock.now()` and the `#now()` helper that wraps it, which
    // are the calls these stores are REQUIRED to make.
    for (const file of SHIPPED.filter((candidate) => candidate.path.startsWith('stores/'))) {
      expect(code(file.text), file.path).not.toMatch(/(?<![.\w#])now\s*\(\)/i);
      expect(code(file.text), file.path).not.toMatch(/Date\.now\(\)/);
    }
  });
});

describe('mailbox byte authority (#411)', () => {
  // The retained outbox rows are the only record of mailbox bytes. A second
  // writer would be a second place the admission check could be skipped, and
  // a reader of the retired counter would be a second authority again.
  it('writes outbox rows only through the one outbox writer', () => {
    const writers = SHIPPED.filter((file) => /INSERT\s+INTO\s+outbox\b/i.test(code(file.text)));
    expect(writers.map((file) => file.path)).toEqual(['stores/core/outbox-writer.ts']);
  });

  it('never reads or writes the retired storage_usage.mailbox_bytes counter', () => {
    const offenders = SHIPPED.filter((file) => /\bmailbox_bytes\b/.test(code(file.text)));
    expect(offenders.map((file) => file.path)).toEqual([]);
  });
});

describe('device registration locking (T48)', () => {
  it('uses row locks and the active-machine partial unique index instead of pg_advisory_xact_lock', () => {
    expect(shipped('stores/devices.ts')).not.toContain('pg_advisory_xact_lock');
    expect(shipped('stores/pairing-codes.ts')).not.toContain('pg_advisory_xact_lock');
  });
});
