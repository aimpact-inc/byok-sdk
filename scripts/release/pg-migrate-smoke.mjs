/**
 * Tier 2 of the release-asset guarantee: the SQL a published tarball carries
 * actually migrates an empty database and fails closed on a legacy pre-cutover
 * database.
 *
 * `pack-and-smoke.mjs` is the release hard gate and stays free of external
 * services — it proves the bytes are in the tarball and that `migrationsDir()`
 * finds them from an isolated install. This script installs the exact tarballs
 * from the release manifest and exercises them against a real Postgres:
 *
 * 1. Fresh empty-DB install applies `0001_schema.sql`, is idempotent on replay,
 *    passes `verifyMigrations`, establishes wire epoch 9, includes co-frozen
 *    Step 4 tables (`runs`, `requests`, `queues`, `extension_rows`,
 *    `extension_places`, `actions`), and executes concurrent replay consumes.
 * 2. Legacy pre-cutover DB (seeded from tag `v0.4.2`) fails closed on both
 *    `migrate()` and `verifyMigrations()`, leaving existing rows and ledger
 *    untouched.
 *
 *   node scripts/release/pg-migrate-smoke.mjs --artifacts <dir>
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const nodeBin = process.execPath;

const artifactsArgIndex = process.argv.indexOf('--artifacts');
const requestedArtifacts = artifactsArgIndex >= 0 ? process.argv[artifactsArgIndex + 1] : undefined;
if (!requestedArtifacts || requestedArtifacts.startsWith('--')) {
  throw new Error('--artifacts requires the directory pack-and-smoke.mjs wrote its tarballs to');
}
const artifactsDir = path.resolve(repoRoot, requestedArtifacts);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL must point at an empty Postgres database');
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

const manifest = JSON.parse(readFileSync(path.join(artifactsDir, 'release-manifest.json'), 'utf8'));
const dependencies = Object.fromEntries(
  manifest.packages.map((entry) => [entry.package, `file:./artifacts/${entry.file}`]),
);
if (!dependencies['@byok-sdk/store']) {
  throw new Error('release manifest carries no @byok-sdk/store tarball');
}

const baselineFixture = JSON.parse(
  readFileSync(path.join(repoRoot, 'scripts', 'release', 'fixtures', 'v0.4.2-migration-checksums.json'), 'utf8'),
);
if (baselineFixture.schemaVersion !== 1 || baselineFixture.releaseVersion !== '0.4.2') {
  throw new Error('v0.4.2 migration fixture identity is invalid');
}

const expected = readdirSync(path.join(repoRoot, 'deploy', 'sql'), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
  .map((entry) => entry.name)
  .sort();
if (expected.length === 0 || expected[0] !== '0001_schema.sql') {
  throw new Error('deploy/sql must start with the fresh baseline 0001_schema.sql');
}
const baselineExpected = Object.keys(baselineFixture.migrations).sort();

function readTaggedMigration(name) {
  const tagPath = `v${baselineFixture.releaseVersion}:deploy/sql/${name}`;
  const result = spawnSync('git', ['show', tagPath], {
    cwd: repoRoot,
    encoding: null,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    throw new Error(`git show ${tagPath} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `git show ${tagPath} failed (${result.status}); the checkout must include tag v${baselineFixture.releaseVersion}\n` +
        (result.stderr ?? Buffer.alloc(0)).toString('utf8'),
    );
  }
  const expectedChecksum = baselineFixture.migrations[name];
  const actualChecksum = createHash('sha256').update(result.stdout).digest('hex');
  if (actualChecksum !== expectedChecksum) {
    throw new Error(`${tagPath} hashes to ${actualChecksum}, expected frozen checksum ${expectedChecksum}`);
  }
  return result.stdout;
}

const smokeDir = mkdtempSync(path.join(os.tmpdir(), 'byok-pg-migrate-smoke-'));
try {
  const smokeArtifactsDir = path.join(smokeDir, 'artifacts');
  const baselineTagDir = path.join(smokeDir, 'v0.4.2-migrations');
  mkdirSync(smokeArtifactsDir);
  mkdirSync(baselineTagDir);
  for (const entry of manifest.packages) {
    copyFileSync(path.join(artifactsDir, entry.file), path.join(smokeArtifactsDir, entry.file));
  }
  for (const name of baselineExpected) {
    writeFileSync(path.join(baselineTagDir, name), readTaggedMigration(name));
  }
  writeFileSync(
    path.join(smokeDir, 'package.json'),
    `${JSON.stringify({ name: 'byok-pg-migrate-smoke', private: true, type: 'module', dependencies }, null, 2)}\n`,
  );
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], smokeDir);

  writeFileSync(
    path.join(smokeDir, 'migrate-smoke.mjs'),
    `import assert from 'node:assert/strict';\n` +
      `import { DEVICE_ASSERTION_SCHEMA_ID, TASK_ASSERTION_SCHEMA_ID } from '@byok-sdk/wire';\n` +
      `import { createByokPool, PostgresDeviceAssertionReplayAuthority } from '@byok-sdk/store/postgres';\n` +
      `import { migrate, migrationsDir, MigrationStateMismatchError, verifyMigrations } from '@byok-sdk/store/postgres/migrate';\n` +
      `const expected = ${JSON.stringify(expected)};\n` +
      `const baseline = ${JSON.stringify(baselineExpected)};\n` +
      `const baselineChecksums = ${JSON.stringify(baselineFixture.migrations)};\n` +
      `const connectionString = process.env.DATABASE_URL;\n` +
      `const controlPool = createByokPool({ connectionString });\n` +
      `let emptyPool;\n` +
      `let legacyPool;\n` +
      `let emptyRoleCreated = false;\n` +
      `let legacyRoleCreated = false;\n` +
      `const baselineDirectory = ${JSON.stringify(baselineTagDir)};\n` +
      `async function readSeedRows(pool) {\n` +
      `  const [stream, mailbox, truth, entitlement, usage] = await Promise.all([\n` +
      `    pool.query("SELECT tenant_id, device_id, next_seq, acked_seq, acked_at FROM device_stream WHERE tenant_id = 'tenant-legacy'"),\n` +
      `    pool.query("SELECT tenant_id, device_id, seq, message_id, body, body_hash, byte_size, state, appended_at FROM outbox WHERE tenant_id = 'tenant-legacy'"),\n` +
      `    pool.query("SELECT tenant_id, kind, subject_id, rev, content_hash, byte_size, body_kind, body_inline, written_at FROM attested_record WHERE tenant_id = 'tenant-legacy'"),\n` +
      `    pool.query("SELECT tenant_id, version, hard_limit_bytes, max_object_bytes, max_inline_bytes, mailbox_limit_bytes, retention_policy_id FROM storage_entitlement WHERE tenant_id = 'tenant-legacy'"),\n` +
      `    pool.query("SELECT tenant_id, committed_object_bytes, committed_inline_bytes, object_count, updated_at FROM storage_usage WHERE tenant_id = 'tenant-legacy'"),\n` +
      `  ]);\n` +
      `  return { stream: stream.rows, mailbox: mailbox.rows, truth: truth.rows, entitlement: entitlement.rows, usage: usage.rows };\n` +
      `}\n` +
      `try {\n` +
      `  const directory = migrationsDir();\n` +
      `  const existing = await controlPool.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('public', 'byok_empty', 'byok_legacy_v042') ORDER BY table_schema, table_name");\n` +
      `  const smokeSchemas = await controlPool.query("SELECT nspname FROM pg_namespace WHERE nspname IN ('byok_empty', 'byok_legacy_v042')");\n` +
      `  const smokeRoles = await controlPool.query("SELECT rolname FROM pg_roles WHERE rolname IN ('byok_empty', 'byok_legacy_v042')");\n` +
      `  if (existing.rowCount !== 0 || smokeSchemas.rowCount !== 0 || smokeRoles.rowCount !== 0) {\n` +
      `    throw new Error('DATABASE_URL must have no public SDK tables and no byok_empty/byok_legacy_v042 role or schema');\n` +
      `  }\n` +
      `  await controlPool.query("CREATE ROLE byok_empty LOGIN PASSWORD 'byok_empty'");\n` +
      `  emptyRoleCreated = true;\n` +
      `  await controlPool.query('CREATE SCHEMA byok_empty AUTHORIZATION byok_empty');\n` +
      `  await controlPool.query("DO $do$ BEGIN EXECUTE format('ALTER ROLE byok_empty IN DATABASE %I SET search_path TO byok_empty, public', current_database()); END $do$");\n` +
      `  await controlPool.query("CREATE ROLE byok_legacy_v042 LOGIN PASSWORD 'byok_legacy_v042'");\n` +
      `  legacyRoleCreated = true;\n` +
      `  await controlPool.query('CREATE SCHEMA byok_legacy_v042 AUTHORIZATION byok_legacy_v042');\n` +
      `  await controlPool.query("DO $do$ BEGIN EXECUTE format('ALTER ROLE byok_legacy_v042 IN DATABASE %I SET search_path TO byok_legacy_v042, public', current_database()); END $do$");\n` +
      `  const legacyConnection = new URL(connectionString);\n` +
      `  legacyConnection.username = 'byok_legacy_v042';\n` +
      `  legacyConnection.password = 'byok_legacy_v042';\n` +
      `  const emptyConnection = new URL(connectionString);\n` +
      `  emptyConnection.username = 'byok_empty';\n` +
      `  emptyConnection.password = 'byok_empty';\n` +
      `  emptyPool = createByokPool({ connectionString: emptyConnection.toString(), max: 64 });\n` +
      `  legacyPool = createByokPool({ connectionString: legacyConnection.toString() });\n` +
      `  const emptyIdentity = await emptyPool.query('SELECT current_user, current_schema() AS current_schema');\n` +
      `  assert.deepEqual(emptyIdentity.rows, [{ current_user: 'byok_empty', current_schema: 'byok_empty' }], 'byok_empty must bind to its own schema via database-scoped search_path');\n` +
      `\n` +
      `  const first = await migrate(emptyPool, directory);\n` +
      `  assert.deepEqual([...first.applied], expected, 'first run must apply every shipped migration');\n` +
      `  assert.deepEqual([...first.alreadyApplied], [], 'the database was not empty');\n` +
      `  const second = await migrate(emptyPool, directory);\n` +
      `  assert.deepEqual([...second.applied], [], 'second run must be a no-op');\n` +
      `  assert.deepEqual([...second.alreadyApplied], expected, 'second run must recognise every migration');\n` +
      `  const verified = await verifyMigrations(emptyPool, directory);\n` +
      `  assert.deepEqual(verified.map((row) => row.version), expected, 'verifyMigrations must accept the migrated schema');\n` +
      `  const epoch = await emptyPool.query('SELECT epoch FROM byok_wire_epoch WHERE singleton');\n` +
      `  assert.deepEqual(epoch.rows, [{ epoch: 9 }], 'empty installs must start on wire v9');\n` +
      `  const taskColumns = await emptyPool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'task' AND column_name IN ('claimed_runtime', 'claimed_harness_id', 'settlement_kind') ORDER BY column_name");\n` +
      `  assert.deepEqual(taskColumns.rows.map((r) => r.column_name), ['claimed_harness_id', 'settlement_kind'], 'task table must expose claimed_harness_id and settlement_kind');\n` +
      `  const step4Tables = await emptyPool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('runs', 'requests', 'queues', 'extension_rows', 'extension_places', 'actions') ORDER BY table_name");\n` +
      `  assert.deepEqual(step4Tables.rows.map((r) => r.table_name), ['actions', 'extension_places', 'extension_rows', 'queues', 'requests', 'runs'], 'co-frozen Step 4 tables must exist');\n` +
      `  const replay = new PostgresDeviceAssertionReplayAuthority(emptyPool);\n` +
      `  const replayInput = { tenantId: 'tenant-empty', issuer: 'https://api.example.com', productId: 'product-empty', deviceId: 'device-empty', audience: 'connector-binding', schema: DEVICE_ASSERTION_SCHEMA_ID, jti: 'AAAAAAAAAAAAAAAAAAAAAA', expiresAt: '2099-01-01T00:00:00.000Z' };\n` +
      `  const replayResults = await Promise.all(Array.from({ length: 64 }, () => replay.consume(replayInput)));\n` +
      `  assert.equal(replayResults.filter(Boolean).length, 1, 'exactly one concurrent replay consume must win');\n` +
      `  const taskReplayInput = { ...replayInput, schema: TASK_ASSERTION_SCHEMA_ID };\n` +
      `  const taskReplayResults = await Promise.all(Array.from({ length: 64 }, () => replay.consume(taskReplayInput)));\n` +
      `  assert.equal(taskReplayResults.filter(Boolean).length, 1, 'task assertion lane must stay independent');\n` +
      `\n` +
      `  const prior = await migrate(legacyPool, baselineDirectory);\n` +
      `  assert.deepEqual([...prior.applied], baseline, 'v0.4.2 fixture must apply migrations 0001-0007 only');\n` +
      `  const priorLedger = await legacyPool.query('SELECT version, checksum FROM byok_schema_migration ORDER BY version');\n` +
      `  assert.deepEqual(Object.fromEntries(priorLedger.rows.map((row) => [row.version, row.checksum])), baselineChecksums, 'v0.4.2 fixture checksums drifted');\n` +
      `  await legacyPool.query("INSERT INTO device_stream (tenant_id, device_id, next_seq, acked_seq, acked_at) VALUES ('tenant-legacy', 'device-legacy', 3, 1, '2026-08-20T00:00:00.000Z')");\n` +
      `  await legacyPool.query("INSERT INTO outbox (tenant_id, device_id, seq, message_id, body, body_hash, byte_size, state, appended_at) VALUES ('tenant-legacy', 'device-legacy', 2, 'message-legacy', '{\\\"kind\\\":\\\"fixture\\\"}', repeat('a', 64), 18, 'pending', '2026-08-20T00:01:00.000Z')");\n` +
      `  await legacyPool.query("INSERT INTO attested_record (tenant_id, kind, subject_id, rev, content_hash, byte_size, body_kind, body_inline, written_at) VALUES ('tenant-legacy', 'profile', 'profile-legacy', 4, repeat('b', 64), 16, 'inline', '{\\\"provider\\\":\\\"fixture\\\"}', '2026-08-20T00:03:00.000Z')");\n` +
      `  await legacyPool.query("INSERT INTO storage_entitlement (tenant_id, version, hard_limit_bytes, max_object_bytes, max_inline_bytes, mailbox_limit_bytes, retention_policy_id) VALUES ('tenant-legacy', 3, 1048576, 524288, 65536, 262144, 'retention-legacy')");\n` +
      `  await legacyPool.query("INSERT INTO storage_usage (tenant_id, committed_object_bytes, committed_inline_bytes, mailbox_bytes, object_count, updated_at) VALUES ('tenant-legacy', 1024, 128, 18, 2, '2026-08-20T00:04:00.000Z')");\n` +
      `  const before = await readSeedRows(legacyPool);\n` +
      `  await assert.rejects(migrate(legacyPool, directory), /0001_schema: fresh empty database required/, 'fresh baseline must refuse any pre-existing database');\n` +
      `  await assert.rejects(verifyMigrations(legacyPool, directory), (err) => err instanceof MigrationStateMismatchError, 'verifyMigrations must refuse legacy databases');\n` +
      `  assert.deepEqual(await readSeedRows(legacyPool), before, 'failed cutover must leave legacy rows unchanged');\n` +
      `  const afterLegacyLedger = await legacyPool.query('SELECT version FROM byok_schema_migration ORDER BY version');\n` +
      `  assert.deepEqual(afterLegacyLedger.rows.map((row) => row.version), baseline, 'failed cutover must leave legacy migration ledger unchanged');\n` +
      `  const publicTables = await controlPool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name");\n` +
      `  assert.deepEqual(publicTables.rows, [], 'role-isolated migrations must leave public empty');\n` +
      `  console.log('[pg-migrate-smoke] role-isolated fresh empty install applied ' + expected.join(', ') + ' cleanly; legacy v0.4.2 database failed closed with rows and ledger untouched');\n` +
      `} finally {\n` +
      `  await Promise.allSettled([emptyPool?.end(), legacyPool?.end()]);\n` +
      `  try {\n` +
      `    if (legacyRoleCreated) {\n` +
      `      await controlPool.query('DROP SCHEMA IF EXISTS byok_legacy_v042 CASCADE');\n` +
      `      await controlPool.query('DROP ROLE byok_legacy_v042');\n` +
      `    }\n` +
      `    if (emptyRoleCreated) {\n` +
      `      await controlPool.query('DROP SCHEMA IF EXISTS byok_empty CASCADE');\n` +
      `      await controlPool.query('DROP ROLE byok_empty');\n` +
      `    }\n` +
      `  } finally {\n` +
      `    await controlPool.end();\n` +
      `  }\n` +
      `}\n`,
  );

  const output = run(nodeBin, ['migrate-smoke.mjs'], smokeDir);
  if (output) console.log(output);
} finally {
  rmSync(smokeDir, { recursive: true, force: true });
}
