/**
 * Takes over the data of a user of 0.57, once, at the first start of a newer version.
 *
 * Delete this folder, `watch/from-057.ts` and the call in `compose.ts` with the first release that no longer updates from
 * 0.57. A user who still has 0.57 then gets the panel of a store that is too old.
 *
 * Everything new is made in `host/from-057` first. The file `intent.json` in it is the one point of no return: without
 * it nothing has changed and the next start begins again, and with it only renames are left, which the next start
 * finishes. All of it lies in `host`, because going back to 0.57 replaces that folder.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { installationId } from '@byok-sdk/kernel';
import { botId } from '@byok-sdk/bot-collaboration';
import { createWebCrypto } from '@byok-sdk/host';
import { composeFacadeStores, copySqliteStoreFiles, inspectSqliteStore, readSqliteFileUnchanged, serverTenantId, sqliteOpenPath } from '@byok-sdk/store/sqlite';
import { z } from 'zod';
import { BridgeError } from '../../bridge/protocol.ts';
import { completeSnapshot, hostStoresDir, snapshotStores, snapshotsDir, stampOf } from '../../recovery/stores.ts';
import { mainThread, type WatchPluginFactory } from '../bots/contract.ts';
import { HostRows, PROVIDERS, SETTINGS_KEY } from '../bots/rows.ts';
import { withKeysConfigurationIdle } from '../recovery.ts';
import { providerConfiguration } from '../settings/domain.ts';
import type { ProviderConfiguration } from '../settings/types.ts';
import { HostStore } from '../store/store.ts';

const OLD_SCHEMA = 20;
/** How far this computer has read what the Host sent. */
const CURSOR = /^cursor-[0-9a-f]{32}\.json$/u;

export interface UpgradeOptions {
  readonly productId: string;
  readonly storeDir: string;
  readonly hostStorageRoot: string;
  /** The versions of this app (`nsh.json`) that had 0.57. A user can go back to each of them. */
  readonly versions: readonly string[];
  /** Makes the store of the watches. A build without watches has none, and the watches stay behind. */
  readonly makeWatches: WatchPluginFactory['from057'] | undefined;
  /** Makes the error that stops the Host with the button to try again. */
  readonly stopped: (message: string, cause: unknown) => Error;
  /** Tests stop the step here. */
  readonly reached?: (point: Point) => void;
}

/** The points between two changes on the disk, in their order. */
export const POINTS = [
  'read', 'store made', 'host made', 'watches made', 'snapshots there', 'intent written', 'host in place', 'watches in place', 'old store kept', 'old log kept',
  'store in place', 'device files aside', 'intent gone', 'folder gone',
] as const;
export type Point = typeof POINTS[number];

/**
 * What becomes of each table of 0.57. A store with other tables is not one of 0.57.
 *
 * `leave`: chats, topics and routines, which now are rows of the Host, and what was allowed for good. The old file keeps them.
 */
const TABLES: Readonly<Record<string, 'copy' | 'change' | 'leave'>> = {
  meta: 'change', bots: 'change', widgets: 'change', widget_actions: 'change', reports: 'change', pages: 'change',
  report_turn_patches: 'copy', page_versions: 'copy', groups: 'copy', bot_resources: 'copy', bot_connectors: 'copy', oauth_accounts: 'copy',
  drive_folders: 'copy', onedrive_root: 'copy', onedrive_folders: 'copy', artifact_saves: 'copy', cli_artifact_saves: 'copy',
  notion_account: 'copy', notion_root: 'copy', notion_bot_pages: 'copy', notion_saves: 'copy', wechat_account: 'copy', effect_shots: 'copy',
  inbound_mcp_keys: 'copy', inbound_mcp_calls: 'copy', remote_phones: 'copy',
  entries: 'leave', turns: 'leave', topics: 'leave', topic_posts: 'leave', topic_bots: 'leave', topic_inputs: 'leave', topic_forwards: 'leave',
  topic_tags: 'leave', topic_decisions: 'leave', topic_files: 'leave', hidden_roots: 'leave', standing_rules: 'leave', routine_grants: 'leave',
};

/** When the first message of the Bot came, for something from before any message. */
const FIRST_ENTRY = '(SELECT e.at FROM old.entries e WHERE e.bot_id = o.bot_id ORDER BY e.seq LIMIT 1)';
const FIRST_VERSION = '(SELECT v.created_at FROM old.page_versions v WHERE v.page_id = o.id ORDER BY v.version LIMIT 1)';
const madeAt = (otherwise: string) => `coalesce((SELECT e.at FROM old.entries e WHERE e.seq = o.anchor), ${otherwise}, 0)`;

/**
 * The tables that change. Everything a Bot has made goes to its main thread: the Host has no other old thread, and the
 * library of a Bot asks the Host for each thread in it.
 */
const CHANGED = [
  `INSERT INTO main.meta (key, value) SELECT key, value FROM old.meta
    WHERE key IN ('widget_seq', 'report_seq', 'page_seq', 'inbound_mcp_enabled', 'mobile_remote_enabled', 'conflict_check_at') OR key GLOB 'default_toolset:*'
    ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  `INSERT INTO main.bots (id, name, role, persona, model, preset, archived, created, toolsets, skills)
    SELECT id, name, role, persona, model, preset, archived, created, toolsets, skills FROM old.bots ORDER BY rowid`,
  `INSERT INTO main.widgets (id, bot_id, thread_id, turn_id, at, component, record, actions, request)
    SELECT o.id, o.bot_id, main_thread(o.bot_id), o.turn_id, ${madeAt(FIRST_ENTRY)}, o.component, o.record, o.actions, o.request FROM old.widgets o`,
  // The next start sends a press without a turn as a new message, so one that 0.57 had not sent yet stays behind.
  `INSERT INTO main.widget_actions (widget_id, action, action_key, text, at, turn_id)
    SELECT a.widget_id, a.action, a.action_key, e.text, e.at, e.turn_id FROM old.widget_actions a JOIN old.entries e ON e.action_id = a.action_key
    WHERE e.turn_id IS NOT NULL ORDER BY a.rowid`,
  `INSERT INTO main.reports (id, bot_id, thread_id, turn_id, at, spec, record, requests)
    SELECT o.id, o.bot_id, main_thread(o.bot_id), o.turn_id, ${madeAt(FIRST_ENTRY)}, o.spec, o.record, o.requests FROM old.reports o`,
  `INSERT INTO main.pages (id, bot_id, thread_id, turn_id, at, title, current_version)
    SELECT o.id, o.bot_id, main_thread(o.bot_id), o.turn_id, ${madeAt(FIRST_VERSION)}, o.title, o.current_version FROM old.pages o`,
];

/** The data are not what 0.57 leaves behind. Nothing has changed, and nothing will. */
class DoesNotFitError extends Error {}

const Print = z.strictObject({ main: z.string(), log: z.string().nullable() });
/** What was read and what was made, as SHA-256 of the files. `watches` is `null` when there are none to take over. */
const Intent = z.strictObject({ stamp: z.string(), old: Print, ledger: Print, store: z.string(), host: z.string(), watches: z.string().nullable() });
type Intent = z.infer<typeof Intent>;

/**
 * Call it before anything looks at the stores. It returns at once when there is nothing of 0.57, and also when the data
 * do not fit: then the check of the stores refuses the old store as it is.
 *
 * A user can go back afterwards: without the snapshot of the updater, as after an installation by hand, it makes one.
 *
 * @throws what `stopped` makes when it could not finish, for example on a full disk or while 0.57 still runs. The next
 * start goes on.
 */
export async function upgradeFrom057(options: UpgradeOptions): Promise<void> {
  const upgrade = new Upgrade(options);
  if (!await upgrade.isNeeded()) return;
  try {
    await upgrade.run();
  } catch (error) {
    if (!(error instanceof DoesNotFitError)) throw options.stopped('The data of the previous version could not be taken over yet', error);
    console.warn(`The data of the previous version stay as they are: ${error.message}`, error.cause ?? '');
  }
}

class Upgrade {
  readonly #host: string;
  readonly #work: string;
  readonly #intent: string;
  readonly #store: string;
  readonly #hostDb: string;
  readonly #watchDb: string;
  readonly #oldHostDb: string;
  readonly #ledger: string;
  #letOldAppIn = (): void => {};

  constructor(private readonly options: UpgradeOptions) {
    this.#host = hostStoresDir(this.#layout);
    this.#work = path.join(this.#host, 'from-057');
    this.#intent = path.join(this.#work, 'intent.json');
    this.#store = path.join(this.#host, 'store.sqlite');
    this.#hostDb = path.join(this.#host, 'host.sqlite');
    this.#watchDb = path.join(this.#host, 'watch.sqlite');
    this.#oldHostDb = path.join(this.#host, 'server.sqlite');
    this.#ledger = path.join(this.#host, 'k8.sqlite');
  }

  get #layout() {
    const { storeDir, hostStorageRoot } = this.options;
    return { storeDir, hostStorageRoot, scratchRoot: { path: path.join(storeDir, 'tmp') } };
  }

  #reached(point: Point): void {
    this.options.reached?.(point);
  }

  async isNeeded(): Promise<boolean> {
    return await digest(this.#intent) !== null || this.#isOld();
  }

  #isOld(): boolean {
    try {
      return readSqliteFileUnchanged(this.#store, db => db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get()?.value) === OLD_SCHEMA;
    } catch {
      // The check of the stores says what is wrong with the file.
      return false;
    }
  }

  async run(): Promise<void> {
    // Beside the folder of the stores, because the snapshot copies everything in it.
    const release = await lock(path.join(this.options.hostStorageRoot, 'from-057.lock'));
    try {
      let intent = await this.#readIntent();
      if (intent !== null) {
        this.#keepOldAppOut();
        if (!await this.#isStillTrue(intent)) {
          await this.#forget(intent);
          intent = null;
          this.#letOldAppIn();
        }
      }
      // Another start can have done it in the meantime.
      if (intent === null && !this.#isOld()) return;
      await this.#finish(intent ?? await this.#prepare().catch(async (error: unknown) => {
        await this.#clear().catch(() => { /* The next start does it. */ });
        throw error;
      }));
    } finally {
      this.#letOldAppIn();
      release();
    }
  }

  /**
   * 0.57 opens the store of its Host for itself alone, and before every other store. Whoever reads there keeps it out.
   *
   * On Unix the lock is gone when this process reads the file in another way, so nothing does that until the end.
   *
   * @throws when 0.57 runs.
   */
  #keepOldAppOut(): void {
    const db = new DatabaseSync(sqliteOpenPath(this.#oldHostDb), { readOnly: true, timeout: 5_000 });
    try {
      db.exec('BEGIN');
      db.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch (error) {
      db.close();
      throw error;
    }
    this.#letOldAppIn = () => {
      this.#letOldAppIn = () => {};
      db.close();
    };
  }

  async #readIntent(): Promise<Intent | null> {
    return await digest(this.#intent) === null ? null : Intent.parse(JSON.parse(await readFile(this.#intent, 'utf8')));
  }

  /** 0.57 can have run after an update that stopped half way. What it wrote then must not be lost. */
  async #isStillTrue(intent: Intent): Promise<boolean> {
    const { main, log } = await print(this.#store);
    if (main === intent.store) return true;
    if (main !== intent.old.main || !isDeepStrictEqual(await print(this.#ledger), intent.ledger)) return false;
    return log === intent.old.log || (log === null && await digest(this.#aside(intent, '-wal')) === intent.old.log);
  }

  async #forget({ host, watches }: Intent): Promise<void> {
    if (await digest(this.#hostDb) === host) await rm(this.#hostDb);
    if (watches !== null && await digest(this.#watchDb) === watches) await rm(this.#watchDb);
    await syncFolder(this.#host);
    await rm(this.#intent);
    await syncFolder(this.#work);
  }

  /** Only copies lie there, and on a full disk they are in the way. The intent goes first, because it needs them. */
  async #clear(): Promise<void> {
    await rm(this.#intent, { force: true });
    await syncFolder(this.#work);
    await rm(this.#work, { recursive: true, force: true, maxRetries: 5 });
  }

  async #prepare(): Promise<Intent> {
    const { options: { productId, storeDir, makeWatches } } = this;
    const reading = path.join(this.#work, 'read');
    await rm(this.#work, { recursive: true, force: true, maxRetries: 5 });

    if (await digest(this.#hostDb) !== null || await digest(this.#watchDb) !== null) throw new DoesNotFitError('there is a store of the new version already');
    // SQLite would write it into the new store. 0.57 never leaves one, because it writes a log.
    if (await digest(`${this.#store}-journal`) !== null) throw new DoesNotFitError('the store of 0.57 has a journal');
    const { deviceId } = await fitting('device.json cannot be read', async () =>
      z.object({ deviceId: z.string().min(1) }).parse(JSON.parse(await readFile(path.join(storeDir, 'device.json'), 'utf8'))));
    if (await digest(this.#oldHostDb) === null) throw new DoesNotFitError('there is no Host of 0.57');
    if (await digest(this.#ledger) === null) throw new DoesNotFitError('there is no ledger of 0.57');
    await fitting('the Host of 0.57 is damaged', () => { this.#keepOldAppOut(); });
    this.#letOldAppIn();
    const seen = await this.#stateOfOldHost();
    const before = await printsIn(this.#host, storeDir);

    await mkdir(reading, { recursive: true, mode: 0o700 });
    const made = {
      store: path.join(this.#work, 'store.sqlite'), host: path.join(this.#work, 'host.sqlite'), watches: path.join(this.#work, 'watch.sqlite'),
      old: path.join(this.#work, 'old.sqlite'),
    };
    const copyOf = (file: string) => copySqliteStoreFiles(file, reading);
    const oldStore = copyOf(this.#store), oldServer = copyOf(this.#oldHostDb), oldLedger = copyOf(this.#ledger);
    this.#reached('read');
    await fitting('the store of 0.57 is damaged', () => {
      fill(made.store, oldStore);
      readBack(made.store);
    });
    this.#reached('store made');
    const device = await fitting('the Host of 0.57 does not know this computer', () => deviceIn(oldServer, serverTenantId(productId), deviceId));
    const state = await fitting('the ledger of 0.57 is damaged', () => stateIn(oldLedger, `product:${productId}`));
    const saved = state.providers?.configuration;
    const providers = await fitting('the settings of the AI services cannot be read', () => saved === undefined ? undefined : providerConfiguration(saved));
    await makeHost(made.host, productId, device, providers);
    await copyFile(this.#store, made.old);
    this.#reached('host made');
    if (state.watches !== undefined) await fitting('the watches of 0.57 are damaged', () => makeWatches?.(state, made.watches));
    this.#reached('watches made');
    // Last, so that data that do not fit leave no trace.
    await this.#makeSnapshots(before);
    this.#reached('snapshots there');

    if (JSON.stringify(await printsIn(this.#host, storeDir)) !== JSON.stringify(before)) throw new Error(DATA_CHANGED);
    this.#keepOldAppOut();
    // From `seen` until now 0.57 can have run and ended.
    if (await this.#stateOfOldHost() !== seen) throw new Error(DATA_CHANGED);
    await rm(reading, { recursive: true, force: true, maxRetries: 5 });
    const old = Print.parse(before['host/store.sqlite']), ledger = Print.parse(before['host/k8.sqlite']);
    const [store, host, watches] = [await print(made.store), await print(made.host), await print(made.watches)];
    if (store.main === null || host.main === null || [store, host, watches].some(({ log }) => log !== null) || await digest(made.old) !== old.main) {
      throw new Error('What was written is not complete');
    }
    for (const file of [made.store, made.host, made.old, ...watches.main === null ? [] : [made.watches]]) await syncFile(file);
    const intent: Intent = { stamp: stampOf(new Date()), old, ledger, store: store.main, host: host.main, watches: watches.main };
    const draft = `${this.#intent}.new`;
    await writeFile(draft, JSON.stringify(intent), { mode: 0o600 });
    await syncFile(draft);
    await syncFolder(this.#work);
    await syncFolder(this.#host);
    await move(draft, this.#intent);
    this.#reached('intent written');
    return intent;
  }

  /** Every step can be done again. */
  async #finish(intent: Intent): Promise<void> {
    const { options: { storeDir } } = this;
    await move(path.join(this.#work, 'host.sqlite'), this.#hostDb);
    if (await digest(this.#hostDb) !== intent.host) throw new Error('The new store of the Host is gone');
    this.#reached('host in place');
    await move(path.join(this.#work, 'watch.sqlite'), this.#watchDb);
    if (await digest(this.#watchDb) !== intent.watches) throw new Error('The new store of the watches is gone');
    this.#reached('watches in place');
    await move(path.join(this.#work, 'old.sqlite'), this.#aside(intent));
    this.#reached('old store kept');
    // SQLite would write the old log into the new store. When the new store is in place there is no log yet.
    for (const suffix of ['-wal', '-shm']) await move(this.#store + suffix, this.#aside(intent, suffix));
    this.#reached('old log kept');
    // From here on 0.57 refuses the store and offers its snapshot.
    await move(path.join(this.#work, 'store.sqlite'), this.#store);
    if (await digest(this.#store) !== intent.store) throw new Error('The new store is gone');
    this.#reached('store in place');
    // The new Host counts its messages from 1, and does not know the tasks in the journal.
    for (const file of await readdir(storeDir)) {
      if (CURSOR.test(file) || /^daemon\.db(-wal|-shm)?$/u.test(file)) {
        await move(path.join(storeDir, file), path.join(storeDir, file.replace(/(\.json|\.db)/u, `$1.aside-${intent.stamp}`)));
      }
    }
    this.#reached('device files aside');
    await rm(this.#intent);
    await syncFolder(this.#work);
    this.#reached('intent gone');
    await rm(this.#work, { recursive: true, force: true, maxRetries: 5 });
    this.#reached('folder gone');
  }

  #aside({ stamp }: Intent, suffix = ''): string {
    return `${this.#store}.aside-${stamp}${suffix}`;
  }

  /** It changes with everything that 0.57 writes, and to look at it does not open the file. */
  async #stateOfOldHost(): Promise<string> {
    const states = await Promise.all(['', '-wal'].map(async suffix => {
      const state = await stat(this.#oldHostDb + suffix, { bigint: true }).catch((error: unknown) => {
        if (isCode(error, 'ENOENT')) return undefined;
        throw error;
      });
      return state === undefined || state.size === 0n ? '' : `${state.ino} ${state.size} ${state.mtimeNs}`;
    }));
    return states.join('/');
  }

  /**
   * 0.57 offers only the snapshot of its own version, and no file says which one wrote the stores. So every version gets
   * one, unless it has one with the same data. Without a version to name, the one that the updater has made must do.
   */
  async #makeSnapshots(now: Prints): Promise<void> {
    const { versions, hostStorageRoot } = this.options;
    const there = await this.#snapshotsOf(now);
    const missing = [...new Set(versions)].filter(version => !there.includes(version));
    if (there.length + missing.length === 0) throw new DoesNotFitError('no snapshot has these data, and no version of 0.57 is known');
    if (missing.length > 0) {
      await withKeysConfigurationIdle(hostStorageRoot, async () => {
        for (const version of missing) {
          await snapshotStores(this.#layout, version, undefined, {
            keepsOthers: true, without: this.#work,
            check: async copy => {
              if (JSON.stringify(await printsIn(path.join(copy, 'host'), path.join(copy, 'store'))) !== JSON.stringify(now)) throw new Error(DATA_CHANGED);
            },
          });
        }
      });
    }
    const folder = snapshotsDir(this.#layout);
    for (const version of [...there, ...missing]) await syncTree(path.join(folder, version));
    await syncFolder(folder);
  }

  /** The versions with a complete snapshot of these data. The one of an earlier update has other data. */
  async #snapshotsOf(now: Prints): Promise<readonly string[]> {
    const entries = await readdir(snapshotsDir(this.#layout), { withFileTypes: true }).catch((error: unknown) => {
      if (isCode(error, 'ENOENT')) return [];
      throw error;
    });
    const found: string[] = [];
    for (const { name } of entries.filter(entry => entry.isDirectory())) {
      const snapshot = await completeSnapshot(this.#layout, name).catch((error: unknown) => {
        if (error instanceof SyntaxError) return undefined;
        throw error;
      });
      if (snapshot === undefined) continue;
      const kept = await printsIn(path.join(snapshot.directory, 'host'), path.join(snapshot.directory, 'store')).catch((error: unknown) => {
        if (isCode(error, 'ENOENT')) return undefined;
        throw error;
      });
      if (JSON.stringify(kept) === JSON.stringify(now)) found.push(name);
    }
    return found;
  }
}

const DATA_CHANGED = 'The data of the previous version changed in the meantime';

type Prints = Awaited<ReturnType<typeof printsIn>>;
/** The stores that belong together, by their place in a snapshot. */
async function printsIn(host: string, sdk: string) {
  const cursors = (await readdir(sdk)).filter(file => CURSOR.test(file)).sort();
  return {
    'store/cursors': await Promise.all(cursors.map(async file => [file, await digest(path.join(sdk, file))])),
    'store/daemon.db': await print(path.join(sdk, 'daemon.db')),
    'host/store.sqlite': await print(path.join(host, 'store.sqlite')),
    'host/server.sqlite': await print(path.join(host, 'server.sqlite')),
    'host/k8.sqlite': await print(path.join(host, 'k8.sqlite')),
    'host/keys.db': await print(path.join(host, 'keys.db')),
    'store/device.json': await print(path.join(sdk, 'device.json')),
  };
}

/** Fills a new store from a private copy of the old one. */
function fill(file: string, old: string): void {
  HostStore.open(file).close();
  const db = new DatabaseSync(sqliteOpenPath(file));
  try {
    db.function('main_thread', { deterministic: true }, bot => mainThread(botId(String(bot))));
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare('ATTACH ? AS old').run(sqliteOpenPath(old));
    const columnsOf = db.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?, ?) ORDER BY cid');
    const damage = db.prepare('PRAGMA old.integrity_check').all();
    if (damage.length !== 1 || damage[0]?.integrity_check !== 'ok') throw new DoesNotFitError('the store of 0.57 is damaged');
    const tables = db.prepare(`SELECT name FROM old.sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name`).all().map(row => String(row.name));
    if (JSON.stringify(tables) !== JSON.stringify(Object.keys(TABLES).sort())) throw new DoesNotFitError('the store does not have the tables of 0.57');
    const copied = tables.filter(table => TABLES[table] === 'copy');
    for (const table of copied) {
      if (JSON.stringify(columnsOf.all(table, 'old')) !== JSON.stringify(columnsOf.all(table, 'main'))) throw new DoesNotFitError(`the table ${table} is not the one of 0.57`);
    }
    db.exec('BEGIN IMMEDIATE');
    // The Bots come first, because the others point to them.
    for (const statement of CHANGED) db.exec(statement);
    for (const table of copied) db.exec(`INSERT INTO main."${table}" SELECT * FROM old."${table}" ORDER BY rowid`);
    db.exec('COMMIT');
    db.exec('DETACH old');
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new DoesNotFitError('rows of the store point to nothing');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/** Reads everything that the app shows, as it will. */
function readBack(file: string): void {
  const store = HostStore.open(file);
  try {
    for (const { id, archived } of store.bots()) {
      store.widgets(id);
      store.reports(id);
      store.pages(id);
      if (!archived) store.resources(id);
    }
    store.channels();
    store.inboundMcpKeys();
  } catch (error) {
    throw new DoesNotFitError('the store of 0.57 has a row that cannot be read', { cause: error });
  } finally {
    store.close();
  }
}

/** What this version takes from the ledger. The rest is chats, routines and what the owner was asked. */
const Ledger = z.object({
  application: z.object({
    // Until the first use of a Bot there is none.
    collaboration: z.looseObject({ providers: z.object({ configuration: z.unknown().optional() }).optional(), watches: z.unknown().optional() }).default({}),
  }),
});

function stateIn(ledger: string, tenant: string) {
  const db = new DatabaseSync(sqliteOpenPath(ledger));
  try {
    const formats = db.prepare('SELECT owner, version FROM host_store_format ORDER BY owner').all().map(({ owner, version }) => `${String(owner)} ${String(version)}`);
    if (formats.join() !== 'k4 1,k8 11') throw new DoesNotFitError('the ledger is not one of 0.57');
    const row = db.prepare('SELECT body FROM host_ledger WHERE tenant = ?').get(tenant);
    if (row === undefined) throw new DoesNotFitError('the ledger of 0.57 is one of another app');
    return Ledger.parse(JSON.parse(String(row.body))).application.collaboration;
  } finally {
    db.close();
  }
}

const Device = z.object({
  device_id: z.string(), product_id: z.string(), machine_id: z.string().nullable(), device_name: z.string(), device_public_key: z.string(),
  proof_key_id: z.string(), proof_key_epoch: z.number(),
});

function deviceIn(server: string, tenant: string, deviceId: string): z.infer<typeof Device> {
  const db = new DatabaseSync(sqliteOpenPath(server));
  try {
    const row = db.prepare('SELECT * FROM device_directory WHERE tenant_id = ? AND device_id = ?').get(tenant, deviceId);
    if (row === undefined) throw new DoesNotFitError('the Host of 0.57 does not know this computer');
    return Device.parse(row);
  } finally {
    db.close();
  }
}

/** This computer, and what the owner set for the AI services. `BotRoster.repair` makes the Bots, with their old ids. */
async function makeHost(file: string, productId: string, device: z.infer<typeof Device>, providers: ProviderConfiguration | undefined): Promise<void> {
  const tenant = serverTenantId(productId);
  const stores = composeFacadeStores({
    tenant, storage: { kind: 'sqlite', path: file }, crypto: createWebCrypto(), maxBlobSizeBytes: 1, presenceTtlMs: 1, onRateLimited: () => {},
  });
  try {
    const { outcome } = await stores.cloud.devices.register(tenant, {
      productId: device.product_id, deviceId: installationId(device.device_id), deviceName: device.device_name, devicePublicKey: device.device_public_key,
      proofKeyId: device.proof_key_id, proofKeyEpoch: device.proof_key_epoch, expectedDeviceDigest: null,
      ...(device.machine_id === null ? {} : { machineId: device.machine_id }),
    });
    if (outcome !== 'registered') throw new Error('The new Host did not take this computer');
    if (providers !== undefined) {
      const rows = new HostRows(tenant);
      rows.over(stores.runs);
      await rows.edit(PROVIDERS, SETTINGS_KEY, () => providers);
    }
  } finally {
    await stores.close();
  }
  const { verdict, reason } = await inspectSqliteStore(file);
  if (verdict !== 'accepted') throw new Error(`The new store of the Host is not complete: ${reason}`);
}

/** Runs `work`, and says that the data do not fit when they are the reason why it failed. A full disk is not. */
async function fitting<T>(message: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DoesNotFitError) throw error;
    const data = error instanceof BridgeError || error instanceof SyntaxError || error instanceof z.ZodError || isCode(error, 'ENOENT') || isAboutData(error);
    throw data ? new DoesNotFitError(message, { cause: error }) : error;
  }
}

/** SQLITE_ERROR (such as a column that is not there), SQLITE_CORRUPT, SQLITE_CONSTRAINT, SQLITE_MISMATCH and SQLITE_NOTADB. */
function isAboutData(error: unknown): boolean {
  const code = isCode(error, 'ERR_SQLITE_ERROR') ? (error as { readonly errcode?: unknown }).errcode : undefined;
  return typeof code === 'number' && [1, 11, 19, 20, 26].includes(code & 0xff);
}

const isCode = (error: unknown, ...codes: readonly string[]): boolean => codes.includes(String((error as { readonly code?: unknown } | null)?.code));

/** Only one start at a time. The system lets go of the lock when the process ends in any way. */
async function lock(file: string): Promise<() => void> {
  const db = new DatabaseSync(sqliteOpenPath(file), { timeout: 0 });
  for (let tries = 0; ; tries += 1) {
    try {
      db.exec('BEGIN EXCLUSIVE');
      return () => db.close();
    } catch (error) {
      if (tries < 300 && isCode(error, 'ERR_SQLITE_ERROR') && ((error as { readonly errcode?: number }).errcode ?? 0) % 256 === 5) {
        await sleep(100);
        continue;
      }
      db.close();
      throw error;
    }
  }
}

async function print(file: string): Promise<{ readonly main: string | null; readonly log: string | null }> {
  return { main: await digest(file), log: await digest(`${file}-wal`) };
}

/** `null` for a file that is empty or not there. */
async function digest(file: string): Promise<string | null> {
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      bytes += chunk.length;
    }
  } catch (error) {
    if (isCode(error, 'ENOENT')) return null;
    throw error;
  }
  return bytes === 0 ? null : hash.digest('hex');
}

/** Replaces `to`. It does nothing when `from` is not there, because then it was done before. */
async function move(from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries += 1) {
    try {
      await rename(from, to);
      break;
    } catch (error) {
      if (isCode(error, 'ENOENT')) return;
      // On Windows a scanner can have the file open for a moment.
      if (process.platform !== 'win32' || tries >= 20 || !isCode(error, 'EPERM', 'EACCES', 'EBUSY')) throw error;
      await sleep(100);
    }
  }
  await syncFolder(path.dirname(to));
  if (path.dirname(from) !== path.dirname(to)) await syncFolder(path.dirname(from));
}

async function syncFile(file: string): Promise<void> {
  // Windows flushes only a file that is open for writing.
  const handle = await open(file, process.platform === 'win32' ? 'r+' : 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncTree(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const item = path.join(folder, entry.name);
    if (entry.isDirectory()) await syncTree(item);
    else if (entry.isFile()) {
      await syncFile(item).catch((error: unknown) => {
        // Windows cannot flush a file that is read-only, such as one that an imported skill brought.
        if (process.platform !== 'win32' || !isCode(error, 'EPERM', 'EACCES')) throw error;
      });
    }
  }
  await syncFolder(folder);
}

/** The order of two renames holds on the disk too. Windows has no such call for a folder. */
async function syncFolder(folder: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(folder, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
