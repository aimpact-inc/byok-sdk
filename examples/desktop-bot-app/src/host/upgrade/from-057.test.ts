/** Data of 0.57.1, made by its own code (`fixtures/README.md`), taken over by this version. Files and SQLite only. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { type ThreadId, botId } from '@byok-sdk/bot-collaboration';
import { inspectProviderProfileStore } from '@byok-sdk/device';
import { inspectSqliteStore, openSqliteDatabase } from '@byok-sdk/store/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreSnapshot, snapshotStores, stampOf } from '../../recovery/stores.ts';
import { BotsStage, PRODUCT } from '../../test/bots-stage.test-support.ts';
import { mainThread } from '../bots/contract.ts';
import { watchPort } from '../bots/watch-port.ts';
import { ConversationService } from '../conversation/service.ts';
import { effectsSettingsFile, effectsSettingsStore } from '../effects/settings.ts';
import { FINANCE_GENUI_RUNTIME } from '../genui/finance-assembly.ts';
import { readPermissions, permissionsFile } from '../permissions/domain.ts';
import { withKeysConfigurationIdle } from '../recovery.ts';
import { settingsFile, settingsStore } from '../settings/store.ts';
import { inspectHostStore } from '../store/store.ts';
import { from057 as makeWatches } from '../watch/from-057.ts';
import { createWatchPlugin } from '../watch/plugin.ts';
import { POINTS, type Point, type UpgradeOptions, upgradeFrom057 } from './from-057.ts';
import { FakeWorker, WATCH_PARTS, type WorkerBinding } from './way-back/worker.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/0.57.1/', import.meta.url));
const OLD_VERSION = '0.1.0';

type Row = Record<string, unknown>;
class Stopped extends Error {}

let folder: string;
/** A computer on which the updater of 0.57 has just put this version. */
let root: string;
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  folder = mkdtempSync(path.join(tmpdir(), 'from-057-'));
  root = path.join(folder, 'user');
  for (const copy of [root, path.join(folder, 'was')]) cpSync(FIXTURE, copy, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

const layoutOf = (at = root) => ({ storeDir: path.join(at, 'sdk'), hostStorageRoot: at, scratchRoot: { path: path.join(at, 'sdk/tmp') } });
const takeSnapshot = () => snapshotStores(layoutOf(), OLD_VERSION);
const goBack = (at = root, version = OLD_VERSION) => restoreSnapshot(layoutOf(at), version, stampOf(new Date()));
const upgrade = (at = root, reached?: (point: Point) => void, versions: readonly string[] = [OLD_VERSION], more: Partial<UpgradeOptions> = {}) => upgradeFrom057({
  productId: PRODUCT, versions, storeDir: layoutOf(at).storeDir, hostStorageRoot: at, makeWatches, stopped: (message, cause) => new Stopped(message, { cause }),
  ...(reached === undefined ? {} : { reached }), ...more,
});

function reading<T>(file: string, read: (db: DatabaseSync) => T, readOnly = true): T {
  const db = new DatabaseSync(file, { readOnly });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
const change = (sql: string, file = 'host/store.sqlite') => reading(path.join(root, file), db => { db.exec(sql); }, false);
const rowsOf = (file: string, sql: string): Row[] => reading(file, db => db.prepare(sql).all().map(row => ({ ...row })));
const newRows = (sql: string, at = root) => rowsOf(path.join(at, 'host/store.sqlite'), sql);
/** SQLite writes beside a file that it reads, so nothing reads the fixture itself. */
const oldRows = (sql: string, file = 'store') => rowsOf(path.join(folder, `was/host/${file}.sqlite`), sql);
const watches = (at = root) => rowsOf(path.join(at, 'host/watch.sqlite'), 'SELECT watch_id, bot_id, version, config_json, state, created_at FROM watch_settings ORDER BY watch_id');
interface OldWatch { readonly id: string; readonly botId: string; readonly version: number; readonly config: object; readonly state: string; readonly createdAt: number }
/** What 0.57 kept in its ledger: chats, settings of the AI services, and watches. */
interface OldState {
  providers?: { configuration?: object };
  watches?: { readonly rows: Record<string, OldWatch> };
}
interface Ledger { readonly application: { collaboration?: OldState } }
const oldState = () => (JSON.parse(String(oldRows('SELECT body FROM host_ledger', 'k8')[0]?.body)) as Ledger).application.collaboration!;
const changeLedger = (edit: (state: OldState, application: Ledger['application']) => void) => reading(path.join(root, 'host/k8.sqlite'), db => {
  const ledger = JSON.parse(String(db.prepare('SELECT body FROM host_ledger').get()?.body)) as Ledger;
  edit(ledger.application.collaboration!, ledger.application);
  db.prepare('UPDATE host_ledger SET body = ?').run(JSON.stringify(ledger));
}, false);
const devices = (at = root) => rowsOf(path.join(at, 'host/host.sqlite'), 'SELECT device_id, device_public_key, machine_id FROM device_directory');

/**
 * Every file with its content. The stamp in the names is the time of the update. An empty file says nothing, and SQLite
 * makes the `-shm` of a store anew.
 */
function files(at = root): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(at, { recursive: true, encoding: 'utf8' }).sort()) {
    const file = path.join(at, name);
    const { size } = statSync(file);
    if (size > 0 && statSync(file).isFile() && !name.endsWith('-shm')) found[name.replaceAll(path.sep, '/').replace(/aside-[\dTZ.-]+Z/u, 'aside')] = createHash('sha256').update(readFileSync(file)).digest('hex');
  }
  return found;
}
/** Without the snapshots, what a way back has set aside, and the lock. */
const kept = (at = root) => Object.fromEntries(Object.entries(files(at)).filter(([name]) => !/^((host|sdk)\.aside\/|host\/snapshots\/|from-057\.lock)/u.test(name)));

/** Leaves the last changes in the log of SQLite, as a process does that was killed. */
function killedWhile(sql: string): void {
  const store = path.join(root, 'host/store.sqlite'), aside = path.join(folder, 'killed');
  reading(store, db => {
    db.exec(sql);
    for (const suffix of ['', '-wal', '-shm']) cpSync(store + suffix, path.join(aside, `store.sqlite${suffix}`));
  }, false);
  cpSync(aside, path.join(root, 'host'), { recursive: true });
}

describe('the data of 0.57', () => {
  it('are the same after the update, except what now is in the Host', async () => {
    await takeSnapshot();
    await upgrade();
    expect(await inspectHostStore(path.join(root, 'host/store.sqlite'))).toMatchObject({ verdict: 'accepted' });

    for (const table of [
      'report_turn_patches', 'page_versions', 'groups', 'bot_resources', 'bot_connectors', 'oauth_accounts', 'drive_folders', 'onedrive_root',
      'onedrive_folders', 'artifact_saves', 'cli_artifact_saves', 'notion_account', 'notion_root', 'notion_bot_pages', 'notion_saves', 'wechat_account',
      'effect_shots', 'inbound_mcp_keys', 'inbound_mcp_calls', 'remote_phones',
    ]) {
      const before = oldRows(`SELECT * FROM ${table}`);
      expect(before, `the fixture has no ${table}`).not.toEqual([]);
      expect(newRows(`SELECT * FROM ${table}`), table).toEqual(before);
    }
    for (const [table, columns] of [
      ['bots', 'id, name, role, persona, model, preset, archived, created, toolsets, skills'],
      ['widgets', 'id, bot_id, turn_id, component, record, actions, request'],
      ['reports', 'id, bot_id, turn_id, spec, record, requests'],
      ['pages', 'id, bot_id, turn_id, title, current_version'],
    ] as const) expect(newRows(`SELECT ${columns} FROM ${table}`), table).toEqual(oldRows(`SELECT ${columns} FROM ${table}`));
  });

  it('are in the main chat of their Bot, at the time of the message that they followed', async () => {
    await takeSnapshot();
    await upgrade();
    for (const table of ['widgets', 'reports', 'pages']) {
      const made = newRows(`SELECT id, bot_id, thread_id, at FROM ${table}`);
      expect(made.map(({ bot_id: bot, thread_id: thread }) => [bot, thread])).toEqual(made.map(({ bot_id: bot }) => [bot, `main/${String(bot)}`]));
      for (const { id, at } of made) {
        const [entry] = oldRows(`SELECT e.at FROM ${table} o JOIN entries e ON e.seq = o.anchor WHERE o.id = '${String(id)}'`);
        if (entry !== undefined) expect(at, `${table} ${String(id)}`).toBe(entry.at);
      }
    }
    // Nobody had said anything to this Bot: its page is as old as its first version.
    expect(newRows(`SELECT at FROM pages WHERE bot_id = 'retired'`)).toEqual(oldRows(`SELECT v.created_at AS at FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.bot_id = 'retired'`));
  });

  it('keep the numbers of the next artifacts and the switches, and forget the topics', async () => {
    await takeSnapshot();
    await upgrade();
    const meta = Object.fromEntries(newRows('SELECT key, value FROM meta').map(({ key, value }) => [key, value]));
    expect(meta).toEqual({
      schema: 21, widget_seq: 5, report_seq: 2, page_seq: 2, inbound_mcp_enabled: 1, mobile_remote_enabled: 1, conflict_check_at: expect.any(Number),
      'default_toolset:notes': 1, 'default_toolset:calendar': 2,
    });
  });

  it('do not send a press again: the one with a turn is done, and the one without stays behind', async () => {
    await takeSnapshot();
    await upgrade();
    expect(newRows('SELECT action_key, turn_id FROM widget_actions')).toEqual([{ action_key: 'press-1', turn_id: 't3' }]);
    const [{ text, at } = {}] = oldRows(`SELECT text, at FROM entries WHERE action_id = 'press-1'`);
    expect(newRows('SELECT text, at FROM widget_actions')).toEqual([{ text, at }]);
  });

  it('come with the last changes of a process that was killed', async () => {
    killedWhile(`UPDATE bots SET persona = 'the last word' WHERE id = 'writer'`);
    const before = files();
    await takeSnapshot();
    await upgrade();
    expect(newRows(`SELECT persona FROM bots WHERE id = 'writer'`)).toEqual([{ persona: 'the last word' }]);
    expect(files()).toMatchObject({ 'host/store.sqlite.aside': before['host/store.sqlite'], 'host/store.sqlite.aside-wal': before['host/store.sqlite-wal'] });
  });

  it('stay on the disk as they were, and 0.57 gets them back', async () => {
    const before = files();
    await takeSnapshot();
    await upgrade();
    const after = files();
    expect(after).toMatchObject({
      'host/store.sqlite.aside': before['host/store.sqlite'], 'host/server.sqlite': before['host/server.sqlite'], 'host/k8.sqlite': before['host/k8.sqlite'],
      'sdk/device.json': before['sdk/device.json'], 'sdk/daemon.db.aside': before['sdk/daemon.db'],
      'sdk/cursor-0123456789abcdef0123456789abcdef.json.aside': before['sdk/cursor-0123456789abcdef0123456789abcdef.json'],
    });
    expect(Object.keys(after).filter(name => name.startsWith('host/from-057/') || /^sdk\/(cursor-[0-9a-f]+\.json|daemon\.db)$/u.test(name))).toEqual([]);

    await upgrade();
    expect(files()).toEqual(after);
    await goBack();
    expect(kept()).toEqual(before);
  });

  it('have this computer in the new Host', async () => {
    await takeSnapshot();
    await upgrade();
    const file = path.join(root, 'host/host.sqlite');
    expect(await inspectSqliteStore(file)).toMatchObject({ verdict: 'accepted' });
    expect(devices()).toEqual(oldRows('SELECT device_id, device_public_key, machine_id FROM device_directory', 'server'));
  });

  it('have every watch that is not removed, as it was', async () => {
    await takeSnapshot();
    await upgrade();
    const kept057 = Object.values(oldState().watches!.rows).filter(({ state }) => state !== 'removed');
    expect(kept057.map(({ state }) => state)).toEqual(['active', 'paused', 'active', 'active']);
    expect(watches().map(({ config_json: config, ...row }) => ({ ...row, config: JSON.parse(String(config)) as object }))).toEqual(kept057
      .map(({ id, botId: bot, version, config, state, createdAt }) => ({ watch_id: id, bot_id: bot, version, config, state, created_at: createdAt })));
  });

  it.each<[string, Parameters<typeof changeLedger>[0], Partial<UpgradeOptions>]>([
    ['the user never made one', state => { delete state.watches; state.providers = {}; }, {}],
    ['the user never used a Bot', (_state, application) => { delete application.collaboration; }, {}],
    ['this version is built without them', () => {}, { makeWatches: undefined }],
  ])('have no store for the watches when %s', async (_name, edit, more) => {
    changeLedger(edit);
    await takeSnapshot();
    await upgrade(root, undefined, undefined, more);
    expect(newRows(`SELECT value FROM meta WHERE key = 'schema'`)).toEqual([{ value: 21 }]);
    expect(existsSync(path.join(root, 'host/watch.sqlite'))).toBe(false);
  });

  it('still forbid what the owner has forbidden or switched off', async () => {
    await takeSnapshot();
    await upgrade();
    expect((await readPermissions(permissionsFile(root))).tools).toEqual({ 'byok-desktop-browser/agent_browser_click': 'deny', 'byok-desktop-computer/click': 'ask' });
    expect((await effectsSettingsStore(effectsSettingsFile(root)).read()).desktop).toBe(false);
    expect((await settingsStore(settingsFile(root)).read()).nextPrompt).toEqual({ enabled: false });
  });
});

describe('the Bots of 0.57', () => {
  let stage: BotsStage;
  let service: ConversationService;
  beforeEach(async () => {
    await takeSnapshot();
    await upgrade();
    const { deviceId } = JSON.parse(readFileSync(path.join(root, 'sdk/device.json'), 'utf8')) as { deviceId: string };
    stage = await BotsStage.open(undefined, { folder: path.join(root, 'host'), device: deviceId });
    await stage.bots.roster.repair();
    const { host, store, bots: { roster, product, actions } } = stage;
    service = new ConversationService({
      host, store, roster, product, board: stage.board(), groups: actions.groups, genui: FINANCE_GENUI_RUNTIME, isWatchHit: () => false,
      onDraft: () => {}, changed: () => {}, brand: { roles: [] }, providers: () => [], agentHomes: root, checkToolsets: () => undefined,
      newBotDefaults: () => ({ toolsets: [], skills: [] }), models: () => [], hasResources: () => false, archived: async () => {}, deviceName: 'mac', topicNeedsYou: async () => [],
    });
  });
  afterEach(() => stage.dispose());

  it('are in the Host, only suggest, have an empty chat, and answer', async () => {
    expect(stage.errors).toEqual([]);
    const { bots } = await service.view({ botId: null, threadId: null });
    expect(bots.filter(({ archived }) => !archived).map(({ id, name }) => [id, name])).toEqual([['main', 'Ada'], ['writer', 'Writer']]);
    const thread = mainThread(botId('main'));
    expect((await service.view({ botId: 'main', threadId: thread })).thread?.items).toEqual([]);
    expect((await stage.host.views.bots(stage.host.tenant, 'owner' as never, BigInt(stage.now))).items
      .filter(({ bot }) => bot.standing !== 'archived').map(({ bot }) => bot.mode)).toEqual(['observe', 'observe']);

    await stage.changed();
    stage.store.saveBot({ ...stage.store.bot('main')!, model: 'claude' });
    await stage.changed();
    await stage.say(thread, 'Hello');
    expect(await stage.finish(thread, { text: 'Hi!' })).toMatchObject({ answer: { text: 'Hi!' } });
  });

  it('have the settings of the AI services: what is off, who leads, and which model a new thread has', async () => {
    const { configuration } = oldState().providers!;
    expect(configuration).toMatchObject({ overlays: { 'claude:opus': { enabled: false } }, bots: { writer: { overlays: { 'codex:sol': { enabled: false } } } } });
    const view = await stage.bots.providers.view();
    expect(view.configuration).toEqual(configuration);
    expect(view.models.find(({ id }) => id === 'claude:opus')?.effective.enabled).toBe(false);

    await stage.changed();
    // The app has `claude`, and this Bot has its own.
    const targetOf = async (thread: ThreadId) => { await stage.say(thread, 'Hello'); return (await stage.running(thread)).offer.target; };
    expect(await targetOf(mainThread(botId('main')))).toMatchObject({ harnessId: 'claude' });
    expect(await targetOf(mainThread(botId('writer')))).toMatchObject({ harnessId: 'codex' });
    expect(await targetOf(await stage.thread('work', null, botId('writer')))).toMatchObject({ harnessId: 'codex', effort: 'high' });
  });

  it('hear what their watches found: once more what no turn has finished, and then what the Worker has', async () => {
    const binding = JSON.parse(readFileSync(path.join(root, 'host/watch-binding.json'), 'utf8')) as WorkerBinding;
    const { id, version } = Object.values(oldState().watches!.rows)[0]!;
    const worker = new FakeWorker(path.join(folder, 'worker.json'), binding);
    // 0.57 had the first, but could not say so any more.
    worker.hit(9, 'c'.repeat(64), 1, 1.25);
    worker.hit(10, id, version, 1.26);
    const stopListening = worker.listen();
    const plugin = await createWatchPlugin(WATCH_PARTS)({ hostStorageRoot: root, changed: () => {} });
    try {
      await stage.changed();
      const picture = await stage.board().current();
      await plugin.prepare({ enabledBots: () => ['main'] });
      await plugin.bind(watchPort({ host: stage.host, roster: stage.bots.roster, turnLog: stage.turnLog, picture: () => picture }));

      const thread = mainThread(botId('main'));
      const first = (await stage.running(thread)).offer.instruction;
      expect(first).toMatch(/Euro above 1\.2[^]*1\.22[^]*1\.23/u);
      expect(first).not.toMatch(/1\.21|1\.24|1\.25/u);
      await stage.finish(thread);
      plugin.drainPendingHits();
      const second = await vi.waitFor(async () => (await stage.running(thread)).offer.instruction);
      expect(second).toContain('1.26');
      await stage.finish(thread);
      await vi.waitFor(() => { expect(worker.acked).toBe(10); });
      // The paused one has said nothing, and is still paused.
      expect(plugin.liveWatches('writer')).toMatchObject([{ state: 'paused' }, { state: 'active' }]);
    } finally {
      stopListening();
      await plugin.close();
    }
  });

  it.each(['main', 'writer'])('show everything that %s made', async bot => {
    const { threads } = await service.library({ botId: bot });
    const items = threads.flatMap(({ artifacts }) => artifacts);
    const made = Object.entries({ widgets: 'w', reports: 'r', pages: 'g' }).flatMap(([table, letter]) =>
      oldRows(`SELECT id FROM ${table} WHERE bot_id = '${bot}'`).map(({ id }) => `${letter}${String(id)}`));
    expect(items.map(({ key }) => key).sort()).toEqual(made.sort());
    for (const item of items) {
      if (item.kind === 'widget') expect(item.surface, item.key).not.toBeNull();
      if (item.kind === 'report') expect(item.envelope, item.key).not.toBeNull();
    }
  });

  it('show what an archived Bot made', async () => {
    expect((await service.library({ botId: 'retired' })).threads.flatMap(({ artifacts }) => artifacts)).toHaveLength(2);
  });
});

describe('an update that stops', () => {
  /** What is on the disk when the computer loses its power at `point`. */
  async function lostPowerAt(point: Point): Promise<string> {
    const copy = path.join(folder, 'after');
    await upgrade(root, reached => { if (reached === point) cpSync(root, copy, { recursive: true }); });
    return copy;
  }
  const facts = (at: string) => {
    // These have the time of the update in them.
    const { 'host/store.sqlite': store, 'host/host.sqlite': host, 'host/watch.sqlite': _, ...others } = kept(at);
    return { others, hasStores: store !== undefined && host !== undefined, watches: watches(at), bots: newRows('SELECT * FROM bots', at), widgets: newRows('SELECT * FROM widgets', at), devices: devices(at) };
  };

  it.each(POINTS)('at "%s" has the old or the whole new store, is finished by the next start, and can go back', async point => {
    killedWhile(`UPDATE bots SET persona = 'the last word' WHERE id = 'writer'`);
    const before = files();
    await takeSnapshot();
    const after = await lostPowerAt(point);

    const store = files(after)['host/store.sqlite'];
    if (store !== before['host/store.sqlite']) {
      expect(await inspectHostStore(path.join(after, 'host/store.sqlite'))).toMatchObject({ verdict: 'accepted' });
      expect(existsSync(path.join(after, 'host/store.sqlite-wal'))).toBe(false);
      expect(devices(after)).toEqual(devices());
    }

    const old = path.join(folder, 'old');
    cpSync(after, old, { recursive: true });
    await goBack(old);
    expect(kept(old)).toEqual(before);

    await upgrade(after);
    expect(facts(after)).toEqual(facts(root));
  });

  it.each(['intent written', 'host in place', 'watches in place', 'old store kept'] as const)('at "%s" begins again when 0.57 worked in between', async point => {
    await takeSnapshot();
    root = await lostPowerAt(point);
    change(`UPDATE bots SET name = 'Later' WHERE id = 'writer'`);
    const before = files();

    await upgrade();
    expect(newRows(`SELECT name FROM bots WHERE id = 'writer'`)).toEqual([{ name: 'Later' }]);
    await goBack();
    expect(files()['host/store.sqlite']).toBe(before['host/store.sqlite']);
  });

  it('begins again when 0.57 changed only a watch in between', async () => {
    await takeSnapshot();
    root = await lostPowerAt('watches in place');
    changeLedger(({ watches: { rows } = { rows: {} } }) => { for (const [id, row] of Object.entries(rows)) rows[id] = { ...row, state: 'removed' }; });
    await upgrade();
    expect(watches()).toEqual([]);
  });

  it('for a reason that can pass says so, and the next start goes on', async () => {
    await takeSnapshot();
    await expect(upgrade(root, point => { if (point === 'old log kept') throw new Error('disk full'); })).rejects.toThrow(Stopped);
    await upgrade();
    expect(newRows(`SELECT value FROM meta WHERE key = 'schema'`)).toEqual([{ value: 21 }]);
  });

  it('is done once by two starts at the same time', async () => {
    await takeSnapshot();
    const points: Point[] = [];
    await Promise.all([upgrade(root, point => points.push(point)), upgrade(root, point => points.push(point))]);
    expect(points).toEqual(POINTS);
  });
});

describe('a user whom the updater did not bring here', () => {
  it('gets the snapshot of every version that he can go back to', async () => {
    writeFileSync(path.join(root, 'host/read-only'), 'of a skill', { mode: 0o444 });
    const before = files();
    await upgrade(root, undefined, ['0.1.0', '0.2.0']);
    expect(await inspectHostStore(path.join(root, 'host/store.sqlite'))).toMatchObject({ verdict: 'accepted' });
    for (const version of ['0.1.0', '0.2.0']) {
      const old = path.join(folder, version);
      cpSync(root, old, { recursive: true });
      await goBack(old, version);
      expect(kept(old), version).toEqual(before);
    }
  });

  it('keeps the keys of the AI accounts, and 0.57 gets the same file back', async () => {
    const keys = path.join(root, 'host/keys.db');
    cpSync(fileURLToPath(new URL('../../../../../scripts/release/fixtures/stores/0.57.1/keys-profile-store.db', import.meta.url)), keys);
    // 0.57 makes it with the store, and that fixture has only the store.
    writeFileSync(`${keys}.config-lock`, '');
    const before = files();
    await upgrade();
    const after = files();
    expect(after['host/keys.db']).toBe(before['host/keys.db']);
    expect(after['host/snapshots/0.1.0/host/keys.db']).toBe(before['host/keys.db']);
    expect(await inspectProviderProfileStore(keys)).toMatchObject({ verdict: 'accepted' });
    await goBack();
    // The copy was made under the lock, so the journal of the lock is in it, as in one that the updater makes.
    const { 'host/keys.db.config-lock-journal': _journal, ...back } = kept();
    expect(back).toEqual(before);
    await expect(withKeysConfigurationIdle(root, async () => 'taken')).resolves.toBe('taken');
  });

  it('gets a new snapshot for one with older data, and keeps the one of another version', async () => {
    await snapshotStores(layoutOf(), '0.0.9');
    await snapshotStores(layoutOf(), '0.1.0', undefined, { keepsOthers: true });
    change(`UPDATE bots SET name = 'Later' WHERE id = 'writer'`);
    const { 'host/snapshots/0.0.9/host/store.sqlite': older } = files();
    // A copy that was killed.
    cpSync(FIXTURE, path.join(root, 'host/snapshots/.0.2.0.staging-killed'), { recursive: true });
    await upgrade(root, undefined, ['0.1.0', '0.2.0']);
    expect(readdirSync(path.join(root, 'host/snapshots')).sort()).toEqual(['0.0.9', '0.1.0', '0.2.0']);
    const after = files();
    expect(after['host/snapshots/0.2.0/host/store.sqlite']).toBe(after['host/snapshots/0.1.0/host/store.sqlite']);
    expect(after['host/snapshots/0.0.9/host/store.sqlite']).toBe(older);
  });

  it('keeps what he did after he went back', async () => {
    await takeSnapshot();
    await upgrade();
    await goBack();
    change(`UPDATE bots SET name = 'Later' WHERE id = 'writer'`);
    const before = kept();
    await upgrade();
    expect(newRows(`SELECT name FROM bots WHERE id = 'writer'`)).toEqual([{ name: 'Later' }]);
    await goBack();
    expect(kept()).toEqual(before);
  });

  it.skipIf(process.platform === 'win32')('is asked to try again when the copy fails, and nothing has changed', async () => {
    const file = path.join(root, 'sdk/secret');
    writeFileSync(file, 'unreadable');
    const before = files();
    chmodSync(file, 0o000);
    await expect(upgrade()).rejects.toThrow(Stopped);
    chmodSync(file, 0o600);
    expect(kept()).toEqual(before);
    await upgrade();
    expect(newRows(`SELECT value FROM meta WHERE key = 'schema'`)).toEqual([{ value: 21 }]);
  });

  it.skipIf(process.platform === 'win32')('can have the socket of a process that was killed', async () => {
    const server = createServer().listen(path.join(root, 'sdk/mutex.sock'));
    try {
      await once(server, 'listening');
      await upgrade();
      expect(newRows(`SELECT value FROM meta WHERE key = 'schema'`)).toEqual([{ value: 21 }]);
    } finally {
      server.close();
    }
  });

  it('is asked to try again while 0.57 runs', async () => {
    const before = files();
    const running = openSqliteDatabase(path.join(root, 'host/server.sqlite'));
    running.exec('BEGIN IMMEDIATE; COMMIT');
    try {
      await expect(upgrade()).rejects.toThrow(Stopped);
    } finally {
      running.close();
    }
    expect(files()).toEqual(before);
  });

  it('cannot start 0.57 while the files change', async () => {
    const answers: string[] = [];
    await upgrade(root, point => {
      if (POINTS.indexOf(point) < POINTS.indexOf('intent written')) return;
      // As 0.57 opens the store of its Host, and in another process, because a lock on Unix does not count in its own.
      const open = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], { timeout: 0 });
        db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; COMMIT');`;
      const { status, stderr } = spawnSync(process.execPath, ['-e', open, path.join(root, 'host/server.sqlite')], { encoding: 'utf8' });
      answers.push(status !== 0 && stderr.includes('database is locked') ? 'locked' : `${point}: ${stderr}`);
    });
    expect(answers).toEqual(POINTS.slice(POINTS.indexOf('intent written')).map(() => 'locked'));
  });
});

describe('data that do not fit', () => {
  const missing = async () => { await takeSnapshot(); rmSync(path.join(root, 'host/snapshots', OLD_VERSION, 'complete.json')); };
  it.each<[string, () => unknown]>([
    ['no snapshot, and no version to go back to', () => {}],
    ['a snapshot that is not complete', missing],
    ['a snapshot with an unreadable mark', async () => { await takeSnapshot(); writeFileSync(path.join(root, 'host/snapshots', OLD_VERSION, 'complete.json'), '{'); }],
    ['a snapshot from before the last change of the store', async () => { await takeSnapshot(); change(`UPDATE bots SET name = 'Later'`); }],
    ['a snapshot from before the last change of the journal', async () => { await takeSnapshot(); change('PRAGMA user_version = 7', 'sdk/daemon.db'); }],
    ['a store of an older version', async () => { change(`UPDATE meta SET value = 19 WHERE key = 'schema'`); await takeSnapshot(); }],
    ['a store with another table', async () => { change('CREATE TABLE more (id TEXT)'); await takeSnapshot(); }],
    ['a store with another column', async () => { change('ALTER TABLE groups ADD COLUMN more TEXT'); await takeSnapshot(); }],
    ['a row that cannot be read', async () => { change(`UPDATE widgets SET record = '{' WHERE id = 1`); await takeSnapshot(); }],
    ['a row that points to nothing', async () => { change(`PRAGMA foreign_keys = OFF; UPDATE bot_resources SET bot_id = 'gone'`); await takeSnapshot(); }],
    ['a damaged store', async () => {
      const file = path.join(root, 'host/store.sqlite'), bytes = readFileSync(file);
      bytes.fill(0x5a, Math.floor(bytes.length / 2), Math.floor(bytes.length / 2) + 4_096);
      writeFileSync(file, bytes);
      await takeSnapshot();
    }],
    ['a computer that the Host does not know', async () => { change('DELETE FROM device_directory', 'host/server.sqlite'); await takeSnapshot(); }],
    ['a computer that is not paired', async () => { rmSync(path.join(root, 'sdk/device.json')); await takeSnapshot(); }],
    ['a setting of an AI service that this version does not know', async () => {
      changeLedger(state => { state.providers = { configuration: { overlays: { claude: { enabled: 'no' } } } }; });
      await takeSnapshot();
    }],
    ['a damaged watch', async () => { changeLedger(state => { Object.assign(state.watches!, { cursors: 7 }); }); await takeSnapshot(); }],
    ['a ledger of another app', async () => { change(`UPDATE host_ledger SET tenant = 'product:other'`, 'host/k8.sqlite'); await takeSnapshot(); }],
    ['a store of the new version', async () => { await takeSnapshot(); writeFileSync(path.join(root, 'host/host.sqlite'), 'something'); }],
  ])('stay as they are: %s', async (_name, prepare) => {
    await prepare();
    const before = files();
    await upgrade(root, undefined, []);
    expect(files()).toEqual(before);
  });

  it('are not looked for in an empty folder or in one of this version', async () => {
    rmSync(root, { recursive: true });
    await upgrade();
    expect(existsSync(root)).toBe(false);
  });
});
