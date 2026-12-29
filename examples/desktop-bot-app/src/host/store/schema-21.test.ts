import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { restoreSnapshot, snapshotStores, type StoreLayout } from '../../recovery/stores.ts';
import { PermissionsDamagedError, permissionsFile, readPermissions } from '../permissions/domain.ts';
import { startFresh } from '../recovery.ts';
import { testCaller } from '../../test/report-store.test-support.ts';
import { writeRenderedWidget } from '../widgets/service.ts';
import { HostStore, inspectHostStore, RoutineGrantRevisionConflictError, StoreConflictError, StoreFormatError, WidgetActionInputError } from './store.ts';

const storeV2Fixture = new URL('./fixtures/store-v2.sqlite', import.meta.url);

let root: string | undefined;
async function makeRoot(): Promise<string> {
  root = await mkdtemp(path.join(os.tmpdir(), 'byok-schema21-'));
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

/** A store as an older build left it: its version, and one table that this build does not have. */
function makeOld(file: string, version: number): void {
  HostStore.open(file).close();
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = DELETE; DROP TABLE turn_log; CREATE TABLE turns (turn_id TEXT PRIMARY KEY) STRICT;
    UPDATE meta SET value = ${version} WHERE key = 'schema';`);
  db.close();
}

const grant = {
  botId: 'bot-a', routineId: 'routine-1', extensionId: 'example-renewals', operationId: 'renewals_due',
  definitionDigest: 'sha256:routine', bindingDigest: 'sha256:binding', scopeSummary: 'Read renewals (days <= 90)', effect: 'read',
} as const;
const bot = { id: 'bot-a', name: 'Bot A', role: 'Analyst', persona: 'Concise', model: 'pi' };

/** A button of a new widget in the main thread of the Bot, and what the owner chose. */
function press(store: HostStore) {
  const widget = writeRenderedWidget(store, testCaller('bot-a', 'turn-1'), {
    component: 'choice',
    props: { mode: 'single', prompt: 'Which?', options: [{ id: 'a', label: 'Alpha' }], submit: { actionId: 'choose', label: 'Choose' } },
  });
  if (!widget.ok) throw new Error(widget.failure.reason);
  return { botId: 'bot-a', widgetId: widget.value.id, action: 'choose', actionKey: 'press', values: { choice: 'a' } };
}

describe('HostStore schema 21', () => {
  it('keeps Bots, phones, grants, ended turns and pressed buttons over a restart', async () => {
    const file = path.join(await makeRoot(), 'store.sqlite');
    const store = HostStore.open(file);
    store.saveBot(bot);
    store.setMobileRemoteEnabled(true);
    store.registerRemotePhone({ phoneId: 'phone-1', signPubHex: 'aa'.repeat(32), label: 'iPhone', trustMode: 'qr-pinned', pairedAt: 100 });
    const granted = store.setRoutineGrant({ ...grant, status: 'granted', expectedRevision: 0 });
    expect(granted).toMatchObject({ ...grant, status: 'granted', revision: 1 });

    const first = {
      turn: 'turn-1', thread: 'main/bot-a', bot: 'bot-a', root: 'turn-1', ordinal: 1, attempt: 'attempt-1',
      askedAt: 1_000, endedAt: 2_000, todo: { done: 2, total: 3 },
    };
    const second = { ...first, turn: 'turn-2', ordinal: 2, attempt: null, askedAt: 3_000, endedAt: 4_000, todo: null };
    const elsewhere = { ...first, turn: 'turn-3', thread: 'topic/t/bot-a', root: 'turn-3', attempt: 'attempt-3' };
    for (const row of [first, second, elsewhere]) store.recordTurn(row);
    // A restart can read a turn a second time.
    store.recordTurn(first);

    store.recordWidgetAction({ ...press(store), actionKey: 'answered' });
    store.bindWidgetAction('answered', 'turn-2');
    const waiting = store.recordWidgetAction({ ...press(store), actionKey: 'waiting' });
    store.close();

    expect(inspectHostStore(file)).toMatchObject({ store: 'host-store', verdict: 'accepted' });
    const reopened = HostStore.open(file);
    try {
      expect(reopened.bot('bot-a')).toMatchObject(bot);
      expect(reopened.mobileRemoteEnabled()).toBe(true);
      expect(reopened.remotePhones()).toHaveLength(1);
      expect(reopened.routineGrants('bot-a')).toEqual([granted]);
      expect(reopened.loggedTurns('main/bot-a', 0)).toEqual([first, second]);
      expect(reopened.loggedTurns('main/bot-a', 1)).toEqual([second]);
      expect(reopened.firstUnlogged('main/bot-a')).toBe(3);
      expect(reopened.firstUnlogged('main/bot-b')).toBe(1);
      reopened.recordTurn({ ...second, turn: 'turn-5', ordinal: 5 });
      expect(reopened.firstUnlogged('main/bot-a')).toBe(3);
      expect(reopened.ownerOfAttempt('attempt-3')).toEqual(elsewhere);
      expect(reopened.loggedRoots(['main/bot-a', 'topic/t/bot-a'])).toEqual(['turn-1', 'turn-3']);
      expect(reopened.pendingWidgetActions()).toEqual([waiting]);
      expect(reopened.widgets('bot-a').map(widget => widget.acceptedActions)).toEqual([['choose'], []]);
    } finally {
      reopened.close();
    }
  });

  it('keeps one press of a button, until the Host refuses its message', async () => {
    const store = HostStore.open(path.join(await makeRoot(), 'store.sqlite'));
    try {
      store.saveBot(bot);
      store.saveBot({ ...bot, id: 'bot-b' });
      const first = press(store);
      for (const wrong of [{ widgetId: 'w99' }, { botId: 'bot-b' }, { values: { choice: 'not-offered' } }]) {
        expect(() => store.recordWidgetAction({ ...first, ...wrong })).toThrow(WidgetActionInputError);
      }
      const kept = store.recordWidgetAction(first);
      expect(kept).toEqual({
        key: 'press', bot: 'bot-a', thread: 'main/bot-a', turn: null,
        text: 'Widget action "Choose" ("choose")\nPrompt: "Which?"\nSelected "Alpha" ("a")',
      });
      expect(store.recordWidgetAction(first)).toEqual(kept);
      expect(() => store.recordWidgetAction({ ...first, actionKey: 'other' })).toThrow(StoreConflictError);
      expect(() => store.recordWidgetAction(press(store))).toThrow(StoreConflictError);

      store.forgetWidgetAction('press');
      expect(store.pendingWidgetActions()).toEqual([]);
      expect(store.recordWidgetAction({ ...first, actionKey: 'other' })).toMatchObject({ key: 'other', turn: null });
      store.bindWidgetAction('other', 'turn-2');
      store.forgetWidgetAction('other');
      expect(store.recordWidgetAction({ ...first, actionKey: 'other' })).toMatchObject({ key: 'other', turn: 'turn-2' });
    } finally {
      store.close();
    }
  });

  it('refuses a change to a grant that was made with an old revision', async () => {
    const store = HostStore.open(path.join(await makeRoot(), 'store.sqlite'));
    try {
      store.saveBot(bot);
      store.setRoutineGrant({ ...grant, status: 'granted', expectedRevision: 0 });
      expect(() => store.setRoutineGrant({ ...grant, status: 'revoked', expectedRevision: 0 })).toThrow(RoutineGrantRevisionConflictError);
      expect(store.setRoutineGrant({ ...grant, status: 'revoked', expectedRevision: 1 })).toMatchObject({ status: 'revoked', revision: 2 });
      expect(() => store.setRoutineGrant({ ...grant, status: 'granted', expectedRevision: 1 })).toThrow(RoutineGrantRevisionConflictError);
      expect(store.routineGrant('bot-a', 'routine-1', 'example-renewals', 'renewals_due')).toMatchObject({ status: 'revoked', revision: 2 });
    } finally {
      store.close();
    }
  });

  it('refuses older and newer stores, stores with another structure and damaged files, and changes none of them', async () => {
    const dir = await makeRoot();

    // A real store of an early version.
    const v2Dir = path.join(dir, 'v2');
    await mkdir(v2Dir);
    const v2File = path.join(v2Dir, 'store.sqlite');
    await copyFile(storeV2Fixture, v2File);
    const v2Before = await dirFingerprint(v2Dir);
    expect(inspectHostStore(v2File)).toMatchObject({ verdict: 'new-path-repair', code: 'host_store_schema_unsupported' });
    expect(() => HostStore.open(v2File)).toThrow(StoreFormatError);
    expect(await dirFingerprint(v2Dir)).toEqual(v2Before);

    for (const oldVersion of [15, 17, 18, 19, 20]) {
      const sub = path.join(dir, `v${oldVersion}`);
      await mkdir(sub);
      const file = path.join(sub, 'store.sqlite');
      makeOld(file, oldVersion);
      const before = await dirFingerprint(sub);
      expect(inspectHostStore(file)).toMatchObject({
        verdict: 'new-path-repair',
        code: 'host_store_schema_unsupported',
        reason: expect.stringContaining(`schema ${oldVersion}; this Host reads schema 21. Start fresh`),
      });
      expect(() => HostStore.open(file)).toThrow(StoreFormatError);
      expect(await dirFingerprint(sub)).toEqual(before);
    }

    const otherStructures: [string, string][] = [
      ['missing table', 'DROP TABLE remote_phones;'],
      ['extra table', 'CREATE TABLE deliveries (id TEXT PRIMARY KEY) STRICT;'],
      ['missing meta key', "DELETE FROM meta WHERE key = 'mobile_remote_enabled';"],
      ['missing index', 'DROP INDEX turn_log_attempt;'],
      ['missing column', 'ALTER TABLE routine_grants DROP COLUMN scope_summary;'],
      ['column of schema 20', 'ALTER TABLE bots ADD COLUMN dreaming INTEGER;'],
    ];
    for (const [label, sql] of otherStructures) {
      const sub = path.join(dir, label.replaceAll(' ', '-'));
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

    // A newer store whose version is only in the WAL. A read must not write the WAL back.
    const walSub = path.join(dir, 'newer');
    await mkdir(walSub);
    const walFile = path.join(walSub, 'store.sqlite');
    HostStore.open(walFile).close();
    execFileSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; UPDATE meta SET value = 22 WHERE key = 'schema'; COMMIT;");
      process.exit(0);
    `, walFile]);
    const walBefore = await dirFingerprint(walSub);
    expect(inspectHostStore(walFile)).toMatchObject({ verdict: 'rejected', code: 'host_store_schema_unsupported' });
    expect(() => HostStore.open(walFile)).toThrow(StoreFormatError);
    expect(await dirFingerprint(walSub)).toEqual(walBefore);

    const corruptSub = path.join(dir, 'corrupt');
    await mkdir(corruptSub);
    const corruptFile = path.join(corruptSub, 'store.sqlite');
    await writeFile(corruptFile, 'corrupted-sqlite-bytes');
    const corruptBefore = await dirFingerprint(corruptSub);
    expect(inspectHostStore(corruptFile)).toMatchObject({ verdict: 'rejected' });
    expect(() => HostStore.open(corruptFile)).toThrow();
    expect(await dirFingerprint(corruptSub)).toEqual(corruptBefore);
  });

  it('moves a store of schema 20 aside with Start fresh, and restores a snapshot of a new one', async () => {
    const dir = await makeRoot();
    const layout: StoreLayout = {
      storeDir: path.join(dir, 'store'),
      scratchRoot: { path: path.join(dir, 'scratch') },
      hostStorageRoot: path.join(dir, 'home'),
    };
    const hostDir = path.join(layout.hostStorageRoot, 'host');
    await mkdir(hostDir, { recursive: true });
    await mkdir(layout.storeDir, { recursive: true });

    const storePath = path.join(hostDir, 'store.sqlite');
    makeOld(storePath, 20);
    const oldStoreBytes = await readFile(storePath);

    // Permissions of an old version are refused too, and they move aside with the store.
    const permPath = permissionsFile(layout.hostStorageRoot);
    const v2Raw = JSON.stringify({
      schemaVersion: 2,
      revision: 2,
      tools: { 'agent-browser/agent_browser_open': 'ask', 'cua-driver/kill_app': 'deny' },
    });
    await writeFile(permPath, v2Raw);
    await expect(readPermissions(permPath)).rejects.toBeInstanceOf(PermissionsDamagedError);
    expect(await readFile(permPath, 'utf8')).toBe(v2Raw);

    expect(inspectHostStore(storePath)).toMatchObject({ verdict: 'new-path-repair', code: 'host_store_schema_unsupported' });
    await startFresh({
      layout,
      productId: 'byok-schema21-test',
      stamp: '20261214T000000Z',
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      remoteSecrets: new InMemoryKeyStore<string>(),
    });
    const asideStore = path.join(layout.hostStorageRoot, 'host.aside-20261214T000000Z', 'store.sqlite');
    expect(await readFile(asideStore)).toEqual(oldStoreBytes);
    expect(inspectHostStore(storePath)).toMatchObject({ verdict: 'absent' });

    await mkdir(hostDir, { recursive: true });
    await mkdir(layout.storeDir, { recursive: true });
    const fresh = HostStore.open(storePath);
    fresh.saveBot(bot);
    fresh.setRoutineGrant({ ...grant, status: 'granted', expectedRevision: 0 });
    fresh.close();

    await snapshotStores(layout, '0.54.0');

    const mutated = HostStore.open(storePath);
    mutated.setRoutineGrant({ ...grant, status: 'revoked', expectedRevision: 1 });
    mutated.close();

    await restoreSnapshot(layout, '0.54.0', '20261214T010000Z');
    const restored = HostStore.open(storePath);
    try {
      expect(restored.routineGrant('bot-a', 'routine-1', 'example-renewals', 'renewals_due')).toMatchObject({ status: 'granted', revision: 1 });
    } finally {
      restored.close();
    }
  });
});
