import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { InMemorySecretStore } from '@byok-sdk/keys';
import { restoreSnapshot, snapshotStores, type StoreLayout } from '../../recovery/stores.ts';
import { permissionsFile, readPermissions } from '../permissions/domain.ts';
import { startFresh } from '../recovery.ts';
import {
  HOST_STORE_SCHEMA_VERSION,
  HostStore,
  inspectHostStore,
  RoutineGrantRevisionConflictError,
  StoreFormatError,
} from './store.ts';

const storeV2Fixture = new URL('./fixtures/store-v2.sqlite', import.meta.url);

let root: string | undefined;
async function makeRoot(): Promise<string> {
  root = await mkdtemp(path.join(os.tmpdir(), 'byok-schema19-'));
  return root;
}

afterEach(async () => {
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

async function dirFingerprint(dir: string): Promise<Record<string, string>> {
  const entries = (await readdir(dir)).sort();
  const map: Record<string, string> = {};
  for (const name of entries) {
    const bytes = await readFile(path.join(dir, name));
    map[name] = createHash('sha256').update(bytes).digest('hex');
  }
  return map;
}

describe('HostStore Schema 19 (#3215)', () => {
  it('creates formal Schema 19 with routine_grants, remote_phones, mobile_remote_enabled, and excludes #3172 deliveries', async () => {
    const dir = await makeRoot();
    const file = path.join(dir, 'store.sqlite');
    let now = 1_700_000_000_000;
    const store = HostStore.open(file, () => ++now);
    store.saveBot({ id: 'bot-a', name: 'Bot A', role: 'Analyst', persona: 'Concise', model: 'pi' }, () => {});
    expect(store.mobileRemoteEnabled()).toBe(false);
    store.setMobileRemoteEnabled(true);
    expect(store.mobileRemoteEnabled()).toBe(true);
    store.registerRemotePhone({
      phoneId: 'phone-1',
      signPubHex: 'aa'.repeat(32),
      label: 'iPhone',
      trustMode: 'qr-pinned',
      pairedAt: 100,
    });
    const granted = store.setRoutineGrant({
      botId: 'bot-a',
      routineId: 'routine-1',
      extensionId: 'example-renewals',
      operationId: 'renewals_due',
      definitionVersion: 1,
      bindingDigest: 'sha256:digest-v1',
      scopeSummary: 'Read renewals (days <= 90)',
      effect: 'read',
      status: 'granted',
      expectedRevision: 0,
    });
    expect(granted).toMatchObject({
      botId: 'bot-a',
      routineId: 'routine-1',
      extensionId: 'example-renewals',
      operationId: 'renewals_due',
      definitionVersion: 1,
      bindingDigest: 'sha256:digest-v1',
      effect: 'read',
      status: 'granted',
      revision: 1,
    });
    store.close();

    expect(inspectHostStore(file)).toMatchObject({ store: 'host-store', verdict: 'accepted' });

    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      expect(raw.prepare("SELECT value FROM meta WHERE key = 'schema'").get()).toEqual({ value: HOST_STORE_SCHEMA_VERSION });
      expect(raw.prepare("SELECT value FROM meta WHERE key = 'mobile_remote_enabled'").get()).toEqual({ value: 1 });
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'").all() as { name: string }[])
        .map(row => row.name);
      expect(tables).toContain('routine_grants');
      expect(tables).toContain('remote_phones');
      expect(tables).not.toContain('deliveries');
      expect(tables).not.toContain('connector_accounts');
    } finally {
      raw.close();
    }

    // Reopen preserves routine grants and remote phones and enforces monotonic revision + conflict checks.
    const reopened = HostStore.open(file, () => ++now);
    try {
      expect(reopened.mobileRemoteEnabled()).toBe(true);
      expect(reopened.remotePhones()).toHaveLength(1);
      expect(reopened.routineGrants('bot-a')).toEqual([granted]);

      expect(() => reopened.setRoutineGrant({
        botId: 'bot-a',
        routineId: 'routine-1',
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        definitionVersion: 1,
        bindingDigest: 'sha256:digest-v1',
        scopeSummary: 'stale',
        effect: 'read',
        status: 'revoked',
        expectedRevision: 0,
      })).toThrow(RoutineGrantRevisionConflictError);

      const revoked = reopened.setRoutineGrant({
        botId: 'bot-a',
        routineId: 'routine-1',
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        definitionVersion: 1,
        bindingDigest: 'sha256:digest-v1',
        scopeSummary: 'Read renewals (days <= 90)',
        effect: 'read',
        status: 'revoked',
        expectedRevision: 1,
      });
      expect(revoked).toMatchObject({ status: 'revoked', revision: 2 });

      // Stale UI holding revision 1 cannot overwrite the revocation at revision 2.
      expect(() => reopened.setRoutineGrant({
        botId: 'bot-a',
        routineId: 'routine-1',
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        definitionVersion: 1,
        bindingDigest: 'sha256:digest-v1',
        scopeSummary: 'Read renewals (days <= 90)',
        effect: 'read',
        status: 'granted',
        expectedRevision: 1,
      })).toThrow(RoutineGrantRevisionConflictError);
    } finally {
      reopened.close();
    }

    // Revocation survives close & reopen and cannot resurrect.
    const afterRestart = HostStore.open(file);
    try {
      expect(afterRestart.routineGrant('bot-a', 'routine-1', 'example-renewals', 'renewals_due')).toMatchObject({
        status: 'revoked',
        revision: 2,
      });
    } finally {
      afterRestart.close();
    }
  });

  it('refuses schema 18, 17, 15, v2, future schema 20, and heterogeneous schema 19 without mutating source files', async () => {
    const dir = await makeRoot();

    // 1. Real v2 fixture refused unchanged.
    const v2Dir = path.join(dir, 'v2');
    await mkdir(v2Dir);
    const v2File = path.join(v2Dir, 'store.sqlite');
    await copyFile(storeV2Fixture, v2File);
    const v2Before = await dirFingerprint(v2Dir);
    expect(inspectHostStore(v2File)).toMatchObject({ verdict: 'new-path-repair', code: 'host_store_schema_unsupported' });
    expect(() => HostStore.open(v2File)).toThrow(StoreFormatError);
    expect(await dirFingerprint(v2Dir)).toEqual(v2Before);

    // 2. Schema 18 and 17 refused unchanged (no 17->18 or 18->19 converter).
    for (const oldVersion of [15, 17, 18]) {
      const sub = path.join(dir, `v${oldVersion}`);
      await mkdir(sub);
      const file = path.join(sub, 'store.sqlite');
      HostStore.open(file).close();
      const db = new DatabaseSync(file);
      db.exec(`PRAGMA journal_mode = DELETE; DROP TABLE routine_grants; UPDATE meta SET value = ${oldVersion} WHERE key = 'schema';`);
      db.close();
      const before = await dirFingerprint(sub);
      expect(inspectHostStore(file)).toMatchObject({
        verdict: 'new-path-repair',
        code: 'host_store_schema_unsupported',
        reason: expect.stringContaining(`schema ${oldVersion}; this Host reads schema 19. Start fresh`),
      });
      expect(() => HostStore.open(file)).toThrow(StoreFormatError);
      expect(await dirFingerprint(sub)).toEqual(before);
    }

    // 3. Heterogeneous schema 19 variants refused unchanged as host_store_schema_invalid.
    const heterogeneousCases: Array<[string, string]> = [
      ['#3172 deliveries table without routine_grants', 'DROP TABLE routine_grants; CREATE TABLE deliveries (id TEXT PRIMARY KEY) STRICT;'],
      ['#3172 extra deliveries table alongside routine_grants', 'CREATE TABLE deliveries (id TEXT PRIMARY KEY) STRICT;'],
      ['missing remote_phones table', 'DROP TABLE remote_phones;'],
      ['missing mobile_remote_enabled meta key', "DELETE FROM meta WHERE key = 'mobile_remote_enabled';"],
      ['missing routine_grants_routine index', 'DROP INDEX routine_grants_routine;'],
      ['wrong routine_grants columns', 'DROP TABLE routine_grants; CREATE TABLE routine_grants (id TEXT PRIMARY KEY) STRICT; CREATE INDEX routine_grants_routine ON routine_grants (id);'],
    ];
    for (const [label, sql] of heterogeneousCases) {
      const sub = path.join(dir, `hetero-${label.replace(/[^a-z0-9]+/gi, '-')}`);
      await mkdir(sub);
      const file = path.join(sub, 'store.sqlite');
      HostStore.open(file).close();
      const db = new DatabaseSync(file);
      db.exec(`PRAGMA journal_mode = DELETE; ${sql}`);
      db.close();
      const before = await dirFingerprint(sub);
      expect(inspectHostStore(file), label).toMatchObject({ verdict: 'rejected', code: 'host_store_schema_invalid' });
      expect(() => HostStore.open(file), label).toThrow(StoreFormatError);
      expect(await dirFingerprint(sub), label).toEqual(before);
    }

    // 4. Future schema 20 in uncheckpointed WAL refused without checkpointing or modifying files.
    const walSub = path.join(dir, 'wal-v20');
    await mkdir(walSub);
    const walFile = path.join(walSub, 'store.sqlite');
    HostStore.open(walFile).close();
    execFileSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; UPDATE meta SET value = 20 WHERE key = 'schema'; COMMIT;");
      process.exit(0);
    `, walFile]);
    const walBefore = await dirFingerprint(walSub);
    expect(inspectHostStore(walFile)).toMatchObject({ verdict: 'rejected', code: 'host_store_schema_unsupported' });
    expect(() => HostStore.open(walFile)).toThrow(StoreFormatError);
    expect(await dirFingerprint(walSub)).toEqual(walBefore);

    // 5. Corrupt file refused unchanged.
    const corruptSub = path.join(dir, 'corrupt');
    await mkdir(corruptSub);
    const corruptFile = path.join(corruptSub, 'store.sqlite');
    await writeFile(corruptFile, 'corrupted-sqlite-bytes');
    const corruptBefore = await dirFingerprint(corruptSub);
    expect(inspectHostStore(corruptFile)).toMatchObject({ verdict: 'rejected' });
    expect(() => HostStore.open(corruptFile)).toThrow();
    expect(await dirFingerprint(corruptSub)).toEqual(corruptBefore);
  });

  it('supports snapshot/restore and explicit Start fresh from schema 18 while keeping permissions.json v2->v3 intact', async () => {
    const dir = await makeRoot();
    const layout: StoreLayout = {
      storeDir: path.join(dir, 'store'),
      scratchRoot: { path: path.join(dir, 'scratch') },
      hostStorageRoot: path.join(dir, 'home'),
    };
    const hostDir = path.join(layout.hostStorageRoot, 'host');
    await mkdir(hostDir, { recursive: true });
    await mkdir(layout.storeDir, { recursive: true });

    // Seed a schema-18 store + v2 permissions.json.
    const storePath = path.join(hostDir, 'store.sqlite');
    HostStore.open(storePath).close();
    const v18 = new DatabaseSync(storePath);
    v18.exec(`PRAGMA journal_mode = DELETE; DROP TABLE routine_grants; UPDATE meta SET value = 18 WHERE key = 'schema';`);
    v18.close();
    const oldStoreBytes = await readFile(storePath);

    // Permissions v2->v3 migration must remain intact for AiphaBee 0.52->0.54 cutover (#3135 deferred).
    const permPath = permissionsFile(layout.hostStorageRoot);
    await writeFile(permPath, JSON.stringify({
      schemaVersion: 2,
      revision: 2,
      tools: { 'agent-browser/agent_browser_open': 'ask', 'cua-driver/kill_app': 'deny' },
    }));
    const migratedPermissions = await readPermissions(permPath);
    expect(migratedPermissions).toEqual({
      schemaVersion: 3,
      revision: 2,
      tools: { 'byok-desktop-browser/agent_browser_open': 'ask', 'byok-desktop-computer/kill_app': 'deny' },
    });

    // Old store is refused; Start fresh moves original aside untouched and creates a fresh Schema 19 store.
    expect(inspectHostStore(storePath)).toMatchObject({ verdict: 'new-path-repair', code: 'host_store_schema_unsupported' });
    await startFresh({
      layout,
      productId: 'byok-schema19-test',
      stamp: '20261214T000000Z',
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      remoteSecrets: new InMemorySecretStore<string>(),
    });
    const asideStore = path.join(layout.hostStorageRoot, 'host.aside-20261214T000000Z', 'store.sqlite');
    expect(await readFile(asideStore)).toEqual(oldStoreBytes);
    expect(inspectHostStore(storePath)).toMatchObject({ verdict: 'absent' });

    // Open fresh Schema 19, seed a grant, snapshot, modify, and restore to verify rollback restores exact Schema 19 state.
    await mkdir(hostDir, { recursive: true });
    await mkdir(layout.storeDir, { recursive: true });
    const fresh = HostStore.open(storePath);
    fresh.saveBot({ id: 'bot-1', name: 'Bot 1', role: 'Ops', persona: 'Concise', model: 'pi' }, () => {});
    fresh.setRoutineGrant({
      botId: 'bot-1',
      routineId: 'r-1',
      extensionId: 'example-renewals',
      operationId: 'renewals_due',
      definitionVersion: 1,
      bindingDigest: 'sha256:snap-1',
      scopeSummary: 'Renewals read',
      effect: 'read',
      status: 'granted',
      expectedRevision: 0,
    });
    fresh.close();

    await snapshotStores(layout, '0.54.0');

    const mutated = HostStore.open(storePath);
    mutated.setRoutineGrant({
      botId: 'bot-1',
      routineId: 'r-1',
      extensionId: 'example-renewals',
      operationId: 'renewals_due',
      definitionVersion: 1,
      bindingDigest: 'sha256:snap-1',
      scopeSummary: 'Renewals read',
      effect: 'read',
      status: 'revoked',
      expectedRevision: 1,
    });
    mutated.close();

    await restoreSnapshot(layout, '0.54.0', '20261214T010000Z');
    const restored = HostStore.open(storePath);
    try {
      expect(restored.routineGrant('bot-1', 'r-1', 'example-renewals', 'renewals_due')).toMatchObject({
        status: 'granted',
        revision: 1,
      });
    } finally {
      restored.close();
    }
  });
});
