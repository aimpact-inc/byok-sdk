import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ByokKeysError } from '@byok-sdk/platform';
import { PI_MODEL_FIXTURE } from '../../runtime/src/fixtures/pi-model-config';
import type { ModelProviderProfile } from '@byok-sdk/runtime';
import { SqliteProviderProfileStore } from './sqlite-profile-store';
import { isSqliteAvailable, openSqliteDatabase } from './sqlite-support';

// node:sqlite requires Node 22.5+, and shipped behind --experimental-sqlite
// until later in the 22.x line — so "Node >= 22.5" alone doesn't mean the
// module actually loads. Gate on ACTUAL availability (attempts the real
// require — see sqlite-support.ts's isSqliteAvailable), not a version-number
// heuristic, so this correctly skips on any runtime where node:sqlite isn't
// really usable (the CI Node 20 leg, or an intermediate flagged 22.x) and
// still runs on one where it is.
const sqliteReady = isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1';

/**
 * On-disk behaviour only — the shared contract suite in `profile-store.test.ts`
 * already covers query semantics against `:memory:` for both implementations.
 * Every file here lives in a `mkdtempSync` directory removed in `afterEach`, so
 * nothing is left on the machine.
 */
const profile = (
  profile_ref: 'anthropic' | 'custom' | 'deepseek' | 'groq' | 'openai',
  overrides: Partial<ModelProviderProfile> = {},
): ModelProviderProfile =>
  ({
    // A vendor kind must speak its catalog adapter, so the anthropic row is
    // built in its own dialect rather than as an OpenAI-compatible one.
    ...(profile_ref === 'anthropic'
      ? {
          adapter: 'anthropic',
          auth_mode: 'x_api_key',
          base_url: 'https://api.anthropic.com/v1',
          display_name: 'Anthropic',
        }
      : {
          adapter: 'openai_compatible',
          auth_mode: 'bearer',
          base_url: 'https://api.openai.com/v1',
          display_name: 'OpenAI',
        }),
    capabilities: [],
    created_at: '2026-08-05T00:00:00.000Z',
    enabled: true,
    kind: 'model',
    model: 'gpt-5.2',
    profile_ref,
    provider_kind: profile_ref,
    updated_at: '2026-08-05T00:00:00.000Z',
    ...overrides,
  }) as ModelProviderProfile;

/**
 * The `provider_profile` DDL this package emitted before the vendor catalog
 * derived the CHECK lists, copied verbatim so the stale-schema guard is proven
 * against a real earlier statement rather than an invented one.
 */
const PRE_CATALOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS provider_profile (
  profile_ref   TEXT PRIMARY KEY,
  provider_kind TEXT NOT NULL CHECK (provider_kind IN ('openai', 'deepseek', 'anthropic', 'custom')),
  kind          TEXT NOT NULL CHECK (kind = 'model'),
  adapter       TEXT NOT NULL CHECK (adapter IN ('openai_compatible', 'anthropic')),
  display_name  TEXT NOT NULL,
  base_url      TEXT NOT NULL,
  auth_mode     TEXT NOT NULL CHECK (auth_mode IN ('bearer', 'x_api_key', 'none')),
  model         TEXT NOT NULL,
  capabilities  TEXT NOT NULL,
  enabled       INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
`;

const expectSchemaStale = (open: () => SqliteProviderProfileStore): void => {
  let thrown: unknown;
  try {
    open();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ByokKeysError);
  expect((thrown as ByokKeysError).code).toBe('PROVIDER_STORE_SCHEMA_STALE');
};

const FIXTURE_0_44_1 = fileURLToPath(new URL('../../../scripts/release/fixtures/stores/0.44.1/keys-profile-store.db', import.meta.url));
const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
const sidecars = (file: string): string[] => ['-wal', '-shm', '-journal'].filter((suffix) => existsSync(`${file}${suffix}`));
const tableNames = (file: string): string[] => {
  const reader = openSqliteDatabase(file, { readOnly: true });
  try {
    return (reader.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
  } finally { reader.close(); }
};

let directory: string;
let databasePath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'byok-keys-sqlite-'));
  databasePath = join(directory, 'nested', 'provider-profile.sqlite');
});

afterEach(() => {
  rmSync(directory, { force: true, recursive: true });
});

describe.skipIf(!sqliteReady)('SqliteProviderProfileStore on disk', () => {
  it('creates its parent directory owner-only', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.close();
    expect(statSync(join(directory, 'nested')).mode & 0o777).toBe(0o700);
  });

  it('locks the database file to owner-only read/write', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.close();
    expect(statSync(databasePath).mode & 0o777).toBe(0o600);
  });

  it('persists a profile and its credential namespace across a reopen', async () => {
    const first = new SqliteProviderProfileStore({ path: databasePath });
    await first.save(profile('openai'));
    await first.close();

    const second = new SqliteProviderProfileStore({ path: databasePath });
    expect(second.credentialNamespaceId).toBe(first.credentialNamespaceId);
    await expect(second.get('openai')).resolves.toMatchObject({
      model: 'gpt-5.2',
      profile_ref: 'openai',
    });
    await second.close();
  });

  it('shares one credential namespace between concurrent first writers', async () => {
    const hook = fileURLToPath(new URL('./fixtures/register-ts-hook.mjs', import.meta.url));
    const module = new URL('./sqlite-profile-store.ts', import.meta.url).href;
    const open = () => promisify(execFile)(process.execPath, [
      '--import', hook, '--input-type=module', '--eval',
      `const { SqliteProviderProfileStore } = await import(process.argv[1]);
       const store = new SqliteProviderProfileStore({ path: process.argv[2] });
       await store.close();
       console.log(store.credentialNamespaceId);`,
      module, databasePath,
    ]);
    const [first, second] = await Promise.all([open(), open()]);
    expect(first.stdout.trim()).toMatch(/^ps_[0-9a-f]{32}$/u);
    expect(second.stdout).toBe(first.stdout);
  });

  it('assigns different identities to independently created files', async () => {
    const first = new SqliteProviderProfileStore({ path: databasePath });
    const second = new SqliteProviderProfileStore({ path: join(directory, 'second.sqlite') });
    try {
      expect(second.credentialNamespaceId).not.toBe(first.credentialNamespaceId);
    } finally {
      await second.close();
      await first.close();
    }
  });

  it('opens an existing profile database read-only and never creates a missing one', async () => {
    const writer = new SqliteProviderProfileStore({ path: databasePath });
    await writer.save(profile('openai'));
    await writer.close();

    const reader = new SqliteProviderProfileStore({ path: databasePath, readOnly: true });
    expect(reader.credentialNamespaceId).toBe(writer.credentialNamespaceId);
    expect((await reader.get('openai'))?.model).toBe('gpt-5.2');
    await reader.close();

    const missingPath = join(directory, 'missing', 'profiles.sqlite');
    expect(() => new SqliteProviderProfileStore({ path: missingPath, readOnly: true })).toThrow();
    expect(existsSync(missingPath)).toBe(false);
  });

  it('re-validates a row on read, so a reopen cannot hand back a bad profile', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(profile('openai'));
    await store.close();

    const reopened = new SqliteProviderProfileStore({ path: databasePath });
    expect((await reopened.get('openai'))?.enabled).toBe(true);
    expect(typeof (await reopened.get('openai'))?.enabled).toBe('boolean');
    await reopened.close();
  });

  it('lets the database itself enforce the one-enabled invariant', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(profile('openai'));
    await store.save(profile('deepseek', { base_url: 'https://api.deepseek.com' }));
    await store.close();

    const reopened = new SqliteProviderProfileStore({ path: databasePath });
    expect((await reopened.list()).filter((entry) => entry.enabled)).toHaveLength(1);
    await reopened.close();
  });

  it('keeps two custom profiles as separate rows on disk', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(
      profile('custom', {
        base_url: 'https://openrouter.ai/api/v1',
        profile_ref: 'openrouter-primary',
      } as Partial<ModelProviderProfile>),
    );
    await store.save(
      profile('custom', {
        base_url: 'https://openrouter.ai/api/v1',
        enabled: false,
        profile_ref: 'openrouter-backup',
      } as Partial<ModelProviderProfile>),
    );
    await store.close();

    const reopened = new SqliteProviderProfileStore({ path: databasePath });
    expect((await reopened.list()).map((entry) => entry.profile_ref)).toEqual([
      'openrouter-backup',
      'openrouter-primary',
    ]);
    await reopened.close();
  });

  it('rolls back a failed save rather than leaving a partial row', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(profile('openai'));
    await expect(
      store.save(profile('deepseek', { base_url: 'http://evil.example.com' })),
    ).rejects.toThrow();
    await expect(store.get('deepseek')).resolves.toBeUndefined();
    expect((await store.get('openai'))?.enabled).toBe(true);
    await store.close();
  });

  it('round-trips a catalog vendor kind the pre-catalog CHECK did not allow', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(
      profile('groq', { base_url: 'https://api.groq.com/openai/v1' }),
    );
    await store.close();

    const reopened = new SqliteProviderProfileStore({ path: databasePath });
    await expect(reopened.get('groq')).resolves.toMatchObject({
      base_url: 'https://api.groq.com/openai/v1',
      provider_kind: 'groq',
    });
    await reopened.close();
  });

  it('fails closed on a store created by an earlier schema instead of migrating it', async () => {
    const legacy = openSqliteDatabase(databasePath);
    legacy.exec(PRE_CATALOG_SCHEMA);
    legacy.close();

    expectSchemaStale(
      () => new SqliteProviderProfileStore({ path: databasePath }),
    );
    expectSchemaStale(
      () => new SqliteProviderProfileStore({ path: databasePath, readOnly: true }),
    );

    // The failed opens released their native handles, so the file is still an
    // ordinary file the fixture can delete.
    rmSync(databasePath, { force: true });
    expect(existsSync(databasePath)).toBe(false);
  });

  it.each(['DELETE', 'WAL'])('preserves all bytes and tables of a rejected %s legacy database', (journal) => {
    const legacy = openSqliteDatabase(databasePath);
    legacy.exec(`PRAGMA journal_mode = ${journal}`);
    legacy.exec(PRE_CATALOG_SCHEMA);
    legacy.exec("INSERT INTO provider_profile VALUES ('openai', 'openai', 'model', 'openai_compatible', 'OpenAI', 'https://api.openai.com/v1', 'bearer', 'gpt-5.2', '[]', 1, '2026-08-05', '2026-08-05')");
    const schema = legacy.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
    const rows = legacy.prepare('SELECT * FROM provider_profile').all();
    legacy.close();
    const bytes = readFileSync(databasePath);
    const mode = statSync(databasePath).mode;
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath }));
    expect(readFileSync(databasePath)).toEqual(bytes);
    expect(sidecars(databasePath)).toEqual([]);
    expect(statSync(databasePath).mode).toBe(mode);
    const reader = openSqliteDatabase(databasePath, { readOnly: true });
    expect(reader.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()).toEqual(schema);
    expect(reader.prepare('SELECT * FROM provider_profile').all()).toEqual(rows);
    reader.close();
    expect(existsSync(`${databasePath}.config-lock`)).toBe(false);
  });

  it('reopens a store this version created without a false stale-schema alarm', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(profile('openai'));
    await store.close();

    const writable = new SqliteProviderProfileStore({ path: databasePath });
    expect((await writable.get('openai'))?.provider_kind).toBe('openai');
    await writable.close();

    const reader = new SqliteProviderProfileStore({
      path: databasePath,
      readOnly: true,
    });
    expect((await reader.get('openai'))?.provider_kind).toBe('openai');
    await reader.close();
  });

  it('retains declared Pi settings on disk and rejects malformed stored settings', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(profile('openai', { pi_model: PI_MODEL_FIXTURE }));
    await store.close();
    const reader = new SqliteProviderProfileStore({ path: databasePath, readOnly: true });
    expect((await reader.get('openai'))?.pi_model).toEqual(PI_MODEL_FIXTURE);
    await reader.close();
    const raw = openSqliteDatabase(databasePath);
    raw.prepare('UPDATE provider_profile SET pi_model = ?').run('{"contextWindow":1}');
    raw.close();
    const invalid = new SqliteProviderProfileStore({ path: databasePath, readOnly: true });
    try { await expect(invalid.get('openai')).rejects.toThrow(); }
    finally { await invalid.close(); }
  });

  it('rejects the preceding schema without modifying its existing profiles', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(profile('openai'));
    await store.close();
    const raw = openSqliteDatabase(databasePath);
    raw.exec('ALTER TABLE provider_profile DROP COLUMN pi_model');
    const before = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'provider_profile'").get();
    const rows = raw.prepare('SELECT * FROM provider_profile').all();
    raw.close();
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath, readOnly: true }));
    const after = openSqliteDatabase(databasePath, { readOnly: true });
    try {
      expect(after.prepare("SELECT sql FROM sqlite_master WHERE name = 'provider_profile'").get()).toEqual(before);
      expect(after.prepare('SELECT * FROM provider_profile').all()).toEqual(rows);
    } finally { after.close(); }
  });

  it('declares no column that could hold a secret', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    await store.save(profile('openai'));
    await store.close();

    // Asserted structurally rather than by sniffing the file for substrings:
    // the schema legitimately contains "x_api_key" (the auth-mode enum) and a
    // byte-level search for "api_key" therefore matches the CHECK constraint
    // rather than any leaked credential. The property that matters is which
    // columns exist; "the canary value is absent from the bytes" is asserted
    // against a real secret in `registry.golden.test.ts`.
    const reopened = new SqliteProviderProfileStore({ path: databasePath });
    const columns = Object.keys(
      (await reopened.get('openai')) as Record<string, unknown>,
    ).sort();
    await reopened.close();

    expect(columns).toEqual([
      'adapter',
      'auth_mode',
      'base_url',
      'capabilities',
      'created_at',
      'display_name',
      'enabled',
      'kind',
      'model',
      'pi_model',
      'profile_ref',
      'provider_kind',
      'updated_at',
    ]);
  });
  it('refuses the released 0.44.1 store without writing to it', () => {
    mkdirSync(join(directory, 'nested'));
    copyFileSync(FIXTURE_0_44_1, databasePath);
    const hash = sha256(databasePath);
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath }));
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath, readOnly: true }));
    expect(sha256(databasePath)).toBe(hash);
    expect(sidecars(databasePath)).toEqual([]);
    expect(existsSync(`${databasePath}.config-lock`)).toBe(false);
  });

  it('refuses a store missing a custody table without writing to it', async () => {
    await new SqliteProviderProfileStore({ path: databasePath }).close();
    const raw = openSqliteDatabase(databasePath);
    raw.exec('DROP TABLE provider_custody_watermark');
    raw.exec('PRAGMA journal_mode = DELETE');
    raw.close();
    const hash = sha256(databasePath);
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath }));
    expect(sha256(databasePath)).toBe(hash);
    expect(sidecars(databasePath)).toEqual([]);
    expect(tableNames(databasePath)).not.toContain('provider_custody_watermark');
  });

  // `_` is a LIKE wildcard: a filter written as NOT LIKE 'sqlite_%' would count this file as new (#2318).
  it('refuses a file whose only table is named like an SQLite one, without writing to it', () => {
    mkdirSync(join(directory, 'nested'));
    const raw = openSqliteDatabase(databasePath);
    raw.exec('CREATE TABLE sqliteX_notes (v TEXT)');
    raw.exec('PRAGMA journal_mode = DELETE');
    raw.close();
    const hash = sha256(databasePath);
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath }));
    expect(sha256(databasePath)).toBe(hash);
    expect(tableNames(databasePath)).toEqual(['sqliteX_notes']);
  });

  it('refuses the released schema held only in an un-checkpointed WAL before any DDL', () => {
    const reader = openSqliteDatabase(FIXTURE_0_44_1, { readOnly: true });
    const ddl = reader.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND substr(name, 1, 7) <> ? ORDER BY type DESC")
      .all('sqlite_').map((row) => String(row.sql));
    reader.close();
    const walOnly = join(directory, 'wal-only.sqlite');
    const writer = openSqliteDatabase(walOnly);
    writer.exec('PRAGMA wal_autocheckpoint = 0');
    for (const statement of ddl) writer.exec(statement);
    mkdirSync(join(directory, 'nested'));
    copyFileSync(walOnly, databasePath);
    copyFileSync(`${walOnly}-wal`, `${databasePath}-wal`);
    writer.close();
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath }));
    expect(tableNames(databasePath)).toContain('provider_custody_watermark');
    expect(tableNames(databasePath)).not.toContain('provider_store_metadata');
  });

  it('refuses to initialize an empty database in read-only mode', () => {
    openSqliteDatabase(databasePath).close();
    const before = sha256(databasePath);
    expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath, readOnly: true }));
    expect(sha256(databasePath)).toBe(before);
    expect(tableNames(databasePath)).toEqual([]);
  });

  it.each([
    ['missing metadata table', ['DROP TABLE provider_store_metadata']],
    ['different metadata DDL', ['ALTER TABLE provider_store_metadata ADD COLUMN extra TEXT']],
    ['missing singleton row', ['DELETE FROM provider_store_metadata']],
    ['multiple metadata rows', [
      'PRAGMA ignore_check_constraints = ON',
      'INSERT INTO provider_store_metadata SELECT 2, credential_namespace_id FROM provider_store_metadata',
    ]],
    ['invalid namespace', [
      "UPDATE provider_store_metadata SET credential_namespace_id = 'PS_' || substr(credential_namespace_id, 4)",
      "UPDATE provider_store_metadata SET credential_namespace_id = lower(credential_namespace_id) || char(0) || 'hidden'",
      "UPDATE provider_store_metadata SET credential_namespace_id = substr(credential_namespace_id, 1, 34)",
      'UPDATE provider_store_metadata SET credential_namespace_id = CAST(credential_namespace_id AS BLOB)',
    ]],
  ])('refuses a store with %s without editing the database', async (_case, edits) => {
    await new SqliteProviderProfileStore({ path: databasePath }).close();
    const raw = openSqliteDatabase(databasePath);
    try {
      raw.exec('PRAGMA journal_mode = DELETE');
      for (const edit of edits) {
        raw.exec(edit);
        if (edit.startsWith('PRAGMA')) continue;
        const hash = sha256(databasePath);
        expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath }));
        expectSchemaStale(() => new SqliteProviderProfileStore({ path: databasePath, readOnly: true }));
        expect(sha256(databasePath)).toBe(hash);
        expect(sidecars(databasePath)).toEqual([]);
      }
    } finally {
      raw.close();
    }
  });

  it('checkpoints a new store so its main file holds the schema', async () => {
    const store = new SqliteProviderProfileStore({ path: databasePath });
    try {
      const main = new (await import('node:sqlite')).DatabaseSync(`file:${databasePath}?mode=ro&immutable=1`, { readOnly: true });
      try {
        expect((main.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'provider_%'").all() as { name: string }[]).length).toBe(6);
      } finally { main.close(); }
    } finally { await store.close(); }
  });
});
