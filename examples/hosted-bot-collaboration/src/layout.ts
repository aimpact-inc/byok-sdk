import type { Pool, PoolClient } from 'pg';
import type { ByokPool } from '@byok-sdk/store/postgres';
import { StoreConflictError } from '@byok-sdk/store';
import type { Json } from '@byok-sdk/host';
import type { ApplicationRowEntry } from '@byok-sdk/host/node';
import {
  type CollaborationState,
  botCollaborationRowCodec,
  k8RowPlaces,
  k8RowWake,
  stateOf,
} from '@byok-sdk/bot-collaboration';
import { readyThreadCleanups, type ThreadCleanupIntent } from '@byok-sdk/bot-collaboration/rules';

/** A stored id is its JSON text: one form for any JavaScript string, also a lone surrogate or a NUL (#793 O4). */
export const storedKey = (id: string): string => JSON.stringify(id);
export const idOf = (key: string): string => {
  const id: unknown = JSON.parse(key);
  if (typeof id !== 'string') throw new Error('Invalid stored key');
  return id;
};

/** `root` is the #798 retention root of the record, when the record has one. */
export interface StoredCommand { evidence: string; result: string; root?: string }
const COMMAND_FIELDS = new Set(['evidence', 'result', 'root']);

export interface LoadedRowSnapshot {
  readonly raw: Map<string, Map<string, { readonly body: string; readonly ord: bigint }>>;
  readonly commands: Map<string, StoredCommand>;
  readonly state: CollaborationState;
}

const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const define = (target: Record<string, unknown>, id: string, value: unknown): void => {
  Object.defineProperty(target, id, { value, enumerable: true, writable: true, configurable: true });
};

/** Encodes a `CollaborationState` into row entries for `extension_rows` + command records for `command`. */
export function encodeCollaborationRows(state: CollaborationState): {
  readonly areas: Map<string, ApplicationRowEntry[]>;
  readonly commands: Map<string, StoredCommand>;
} {
  const commands = new Map<string, StoredCommand>();
  const copy = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
  if (Object.hasOwn(copy, 'commands') && copy.commands !== undefined) {
    if (!plain(copy.commands)) throw new Error('Invalid command records');
    for (const [id, record] of Object.entries(copy.commands)) {
      if (
        !plain(record)
        || typeof record.evidence !== 'string'
        || !plain(record.result)
        || (record.root !== undefined && typeof record.root !== 'string')
        || Object.keys(record).some(name => !COMMAND_FIELDS.has(name))
      ) {
        throw new Error('Invalid command record');
      }
      commands.set(storedKey(id), {
        evidence: record.evidence,
        result: JSON.stringify(record.result),
        ...(record.root === undefined ? {} : { root: record.root }),
      });
    }
    copy.commands = {};
  }
  const encoded = botCollaborationRowCodec.write({ collaboration: copy as unknown as Json });
  const areas = new Map<string, ApplicationRowEntry[]>();
  for (const [area, entries] of encoded.areas) {
    if (area === 'k8.command') continue;
    areas.set(area, [...entries]);
  }
  return { areas, commands };
}

/** Loads all `k8.*` collaboration rows + requested command row(s) directly from `extension_rows` / `extension_places`. */
export async function loadCollaborationRows(
  client: PoolClient,
  scopeKey: string,
  commandId: string | undefined,
): Promise<LoadedRowSnapshot> {
  const res = await client.query<{ area: string; key: string; body: string; ord: string | bigint }>(
    `SELECT r.area, r.key, r.body, COALESCE(p.at, 0) AS ord
     FROM extension_rows r
     LEFT JOIN extension_places p
       ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''
     WHERE r.tenant_id = $1 AND r.area LIKE 'k8.%'
     ORDER BY r.area, COALESCE(p.at, 0), r.key`,
    [scopeKey],
  );
  const raw = new Map<string, Map<string, { readonly body: string; readonly ord: bigint }>>();
  const areas = new Map<string, ApplicationRowEntry[]>();
  for (const row of res.rows) {
    const logicalKey = idOf(row.key);
    const ord = typeof row.ord === 'bigint' ? row.ord : BigInt(row.ord);
    let areaRaw = raw.get(row.area);
    if (!areaRaw) raw.set(row.area, areaRaw = new Map());
    areaRaw.set(row.key, { body: row.body, ord });
    let list = areas.get(row.area);
    if (!list) areas.set(row.area, list = []);
    list.push({ key: logicalKey, body: row.body });
  }

  const commands = new Map<string, StoredCommand>();
  const commandRes = await client.query<{ key: string; evidence: string; result: string; root: string | null }>(
    commandId === undefined
      ? 'SELECT key, evidence, result::text, root FROM command WHERE scope = $1 ORDER BY ordinal'
      : 'SELECT key, evidence, result::text, root FROM command WHERE scope = $1 AND key = $2',
    commandId === undefined ? [scopeKey] : [scopeKey, storedKey(commandId)],
  );
  for (const row of commandRes.rows) {
    commands.set(row.key, {
      evidence: row.evidence,
      result: row.result,
      ...(row.root === null ? {} : { root: row.root }),
    });
  }

  const decoded = botCollaborationRowCodec.read(areas);
  const state = stateOf(decoded);
  if (commands.size > 0) {
    const map = state.commands;
    if (!plain(map)) throw new Error('Stored command records have no map in the collaboration state');
    for (const [key, { evidence, result, root: owner }] of commands) {
      define(map as Record<string, unknown>, idOf(key), {
        evidence,
        result: JSON.parse(result),
        ...(owner === undefined ? {} : { root: owner }),
      });
    }
  }
  return { raw, commands, state };
}

/**
 * Persists only the changed `k8.*` rows into `extension_rows` + `extension_places` (`ord`) and any new
 * command records into `command`. Untouched rows incur zero writes.
 */
export async function writeCollaborationRowDiff(
  client: PoolClient,
  scopeKey: string,
  beforeRaw: ReadonlyMap<string, ReadonlyMap<string, { readonly body: string; readonly ord: bigint }>>,
  beforeCommands: ReadonlyMap<string, StoredCommand>,
  after: { readonly areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>; readonly commands: ReadonlyMap<string, StoredCommand> },
): Promise<void> {
  for (const [area, entries] of after.areas) {
    const before = beforeRaw.get(area);
    const seen = new Set<string>();
    let maxOrd = 0n;
    if (before) {
      for (const entry of before.values()) {
        if (entry.ord > maxOrd) maxOrd = entry.ord;
      }
    }
    let lastOrd = 0n;
    for (const entry of entries) {
      const encodedKey = storedKey(entry.key);
      seen.add(encodedKey);
      const prev = before?.get(encodedKey);
      if (prev !== undefined && prev.body === entry.body && prev.ord > lastOrd) {
        lastOrd = prev.ord;
        continue;
      }
      const ord = prev !== undefined && prev.ord > lastOrd ? prev.ord : (maxOrd += 1n);
      lastOrd = ord;
      const wake = k8RowWake(area, entry.key, entry.body);
      await client.query(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
         VALUES ($1, $2, $3, 1, $4, $5)
         ON CONFLICT (tenant_id, area, key) DO UPDATE
           SET revision = extension_rows.revision + 1, wake = EXCLUDED.wake, body = EXCLUDED.body`,
        [scopeKey, area, encodedKey, wake === null ? null : wake.toString(), entry.body],
      );
      await replaceRowPlaces(client, scopeKey, area, entry.key, encodedKey, entry.body, ord);
    }
    if (before) {
      for (const encodedKey of before.keys()) {
        if (seen.has(encodedKey)) continue;
        await client.query(
          'DELETE FROM extension_places WHERE tenant_id = $1 AND area = $2 AND key = $3',
          [scopeKey, area, encodedKey],
        );
        await client.query(
          'DELETE FROM extension_rows WHERE tenant_id = $1 AND area = $2 AND key = $3',
          [scopeKey, area, encodedKey],
        );
      }
    }
  }
  for (const area of beforeRaw.keys()) {
    if (after.areas.has(area)) continue;
    await client.query('DELETE FROM extension_places WHERE tenant_id = $1 AND area = $2', [scopeKey, area]);
    await client.query('DELETE FROM extension_rows WHERE tenant_id = $1 AND area = $2', [scopeKey, area]);
  }
  for (const [key, record] of after.commands) {
    const prior = beforeCommands.get(key);
    if (prior && prior.evidence === record.evidence && prior.result === record.result && prior.root === record.root) continue;
    if (prior) throw new Error('A command record cannot change');
    await client.query(
      `INSERT INTO command (scope, key, ordinal, evidence, result, root)
       SELECT $1, $2, coalesce(max(ordinal) + 1, 0), $3, $4::json, $5 FROM command WHERE scope = $1`,
      [scopeKey, key, record.evidence, record.result, record.root ?? null],
    );
  }
}

/** Replaces `ord` + canonical `k8RowPlaces` secondary index entries for one `k8.*` row in Postgres. */
async function replaceRowPlaces(
  client: PoolClient,
  scopeKey: string,
  area: string,
  logicalKey: string,
  encodedKey: string,
  body: string,
  ord: bigint,
): Promise<void> {
  await client.query(
    `DELETE FROM extension_places WHERE tenant_id = $1 AND area = $2 AND key = $3`,
    [scopeKey, area, encodedKey],
  );
  const secondary = k8RowPlaces(area, logicalKey, body);
  if (secondary.length === 0) {
    await client.query(
      `INSERT INTO extension_places (tenant_id, area, name, grp, at, key) VALUES ($1, $2, 'ord', '', $3, $4)`,
      [scopeKey, area, ord.toString(), encodedKey],
    );
    return;
  }
  const names = ['ord', ...secondary.map(p => p.index)];
  const grps = ['', ...secondary.map(p => p.group)];
  const ats = [ord.toString(), ...secondary.map(p => p.at.toString())];
  await client.query(
    `INSERT INTO extension_places (tenant_id, area, name, grp, at, key)
     SELECT $1, $2, u.name, u.grp, u.at, $3
     FROM unnest($4::text[], $5::text[], $6::bigint[]) AS u(name, grp, at)`,
    [scopeKey, area, encodedKey, names, grps, ats],
  );
}

const HOSTED_META_AREA = 'k8.meta';
const HOSTED_FRAME_MAX_BYTES = 8192;
const HOSTED_SINGLETONS = ['dreams', 'providers', 'switchExport', 'switchImport'] as const;
type HostedSingleton = (typeof HOSTED_SINGLETONS)[number];

const HOSTED_MAP_TARGETS: Readonly<Record<string, readonly string[]>> = {
  'k8.bot': ['team', 'bots'],
  'k8.thread': ['threads'],
  'k8.thread_view': ['threadViews'],
  'k8.reaction': ['reactions'],
  'k8.thread_cleanup': ['threadCleanups'],
  'k8.turn': ['turns'],
  'k8.budget': ['budgets'],
  'k8.report': ['mailbox', 'reports'],
  'k8.reply': ['replies'],
  'k8.schema': ['schemas'],
  'k8.question': ['questions'],
  'k8.card': ['cards'],
  'k8.rule': ['standingRules'],
  'k8.input': ['inputs'],
  'k8.batch': ['inputBatches'],
  'k8.would_do': ['wouldDo'],
  'k8.pending_card': ['pendingCards'],
  'k8.inbound': ['channel', 'inbounds'],
  'k8.push_route': ['channel', 'pushRoutes'],
  'k8.delivery': ['channel', 'deliveries'],
  'k8.host_intent': ['hostIntents'],
  'k8.topology': ['topology'],
};

const HOSTED_LIST_TARGETS: Readonly<Record<string, readonly string[]>> = {
  'k8.audit': ['audit'],
  'k8.rejected': ['rejected'],
  'k8.note': ['team', 'notes'],
  'k8.home_op': ['team', 'homeOperations'],
};

interface LoadedHostedRow {
  readonly encodedKey: string;
  readonly body: string;
  readonly ord: bigint;
  readonly revision: number;
}

/** Bounded O(1)/O(open) slice of one hosted scope loaded directly from Postgres `extension_rows` / `extension_places`. */
export interface HostedK8Slice {
  readonly state: CollaborationState;
  readonly frameBody: string | null;
  readonly frameOrd: bigint | null;
  readonly frameRevision: number | null;
  readonly singletons: Map<HostedSingleton, LoadedHostedRow | null>;
  readonly loaded: Map<string, Map<string, LoadedHostedRow>>;
  readonly listKeys: Map<string, string[]>;
  readonly commands: Map<string, StoredCommand>;
}

export interface HostedSliceRowDiff {
  readonly before: string | undefined;
  readonly after: string | undefined;
}

export interface HostedSliceDiff {
  readonly cards: Map<string, HostedSliceRowDiff>;
  readonly deliveries: Map<string, HostedSliceRowDiff>;
  readonly homes: Map<string, HostedSliceRowDiff>;
}

function ensureHostedContainer(root: Record<string, unknown>, path: readonly string[], isArray: boolean): Record<string, unknown> | unknown[] {
  let cursor = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    if (!Object.hasOwn(cursor, seg) || cursor[seg] === undefined || cursor[seg] === null || typeof cursor[seg] !== 'object') {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  const leaf = path.at(-1)!;
  if (!Object.hasOwn(cursor, leaf) || cursor[leaf] === undefined || cursor[leaf] === null) {
    cursor[leaf] = isArray ? [] : {};
  }
  return cursor[leaf] as Record<string, unknown> | unknown[];
}

function readHostedContainer(root: Record<string, unknown>, path: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const seg of path) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, seg)) return undefined;
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

function injectHostedRow(slice: HostedK8Slice, area: string, logicalKey: string, loadedRow: LoadedHostedRow): void {
  let areaLoaded = slice.loaded.get(area);
  if (!areaLoaded) slice.loaded.set(area, areaLoaded = new Map());
  if (areaLoaded.has(logicalKey)) return;
  areaLoaded.set(logicalKey, loadedRow);
  const mapPath = HOSTED_MAP_TARGETS[area];
  if (mapPath) {
    const map = ensureHostedContainer(slice.state as unknown as Record<string, unknown>, mapPath, false) as Record<string, unknown>;
    define(map, logicalKey, JSON.parse(loadedRow.body));
    return;
  }
  const listPath = HOSTED_LIST_TARGETS[area];
  if (listPath) {
    const list = ensureHostedContainer(slice.state as unknown as Record<string, unknown>, listPath, true) as unknown[];
    let keys = slice.listKeys.get(area);
    if (!keys) slice.listKeys.set(area, keys = []);
    keys.push(logicalKey);
    list.push(JSON.parse(loadedRow.body));
  }
}

/** Opens an O(1) bounded Postgres row slice for one scope (`k8.meta` frame/singletons + optional single command record). */
export async function openHostedK8Slice(
  client: PoolClient,
  scopeKey: string,
  commandId?: string,
): Promise<HostedK8Slice> {
  const metaKeys = ['frame', ...HOSTED_SINGLETONS].map(storedKey);
  const metaRes = await client.query<{ key: string; body: string; ord: string | bigint; revision: string | number }>(
    `SELECT r.key, r.body, COALESCE(p.at, 0) AS ord, r.revision
     FROM extension_rows r
     LEFT JOIN extension_places p
       ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''
     WHERE r.tenant_id = $1 AND r.area = $2 AND r.key = ANY($3::text[])`,
    [scopeKey, HOSTED_META_AREA, metaKeys],
  );
  const metaByLogical = new Map<string, LoadedHostedRow>();
  for (const row of metaRes.rows) {
    metaByLogical.set(idOf(row.key), {
      encodedKey: row.key,
      body: row.body,
      ord: typeof row.ord === 'bigint' ? row.ord : BigInt(row.ord),
      revision: Number(row.revision),
    });
  }
  const frame = metaByLogical.get('frame') ?? null;
  const root: Record<string, unknown> = frame ? (JSON.parse(frame.body) as Record<string, unknown>) : {};
  const singletons = new Map<HostedSingleton, LoadedHostedRow | null>();
  for (const name of HOSTED_SINGLETONS) {
    const entry = metaByLogical.get(name) ?? null;
    singletons.set(name, entry);
    if (entry !== null) root[name] = JSON.parse(entry.body);
  }
  const state = frame ? stateOf({ collaboration: root as unknown as Json }) : stateOf({});
  const commands = new Map<string, StoredCommand>();
  if (commandId !== undefined) {
    const cmdRes = await client.query<{ key: string; evidence: string; result: string; root: string | null }>(
      'SELECT key, evidence, result::text, root FROM command WHERE scope = $1 AND key = $2',
      [scopeKey, storedKey(commandId)],
    );
    for (const row of cmdRes.rows) {
      commands.set(row.key, {
        evidence: row.evidence,
        result: row.result,
        ...(row.root === null ? {} : { root: row.root }),
      });
      define(state.commands as Record<string, unknown>, idOf(row.key), {
        evidence: row.evidence,
        result: JSON.parse(row.result),
        ...(row.root === null ? {} : { root: row.root }),
      });
    }
  }
  return {
    state,
    frameBody: frame?.body ?? null,
    frameOrd: frame?.ord ?? null,
    frameRevision: frame?.revision ?? null,
    singletons,
    loaded: new Map(),
    listKeys: new Map(),
    commands,
  };
}

/** Batch-loads specific `(area, logicalKey)` rows into a `HostedK8Slice` using one PK-indexed Postgres query. */
export async function loadHostedSliceKeys(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  keys: readonly { readonly area: string; readonly key: string }[],
): Promise<void> {
  const missingAreas: string[] = [];
  const missingEncodedKeys: string[] = [];
  const seen = new Set<string>();
  for (const item of keys) {
    const composite = `${item.area}\0${item.key}`;
    if (seen.has(composite) || slice.loaded.get(item.area)?.has(item.key)) continue;
    seen.add(composite);
    missingAreas.push(item.area);
    missingEncodedKeys.push(storedKey(item.key));
  }
  if (missingAreas.length === 0) return;
  const res = await client.query<{ area: string; key: string; body: string; ord: string | bigint; revision: string | number }>(
    `SELECT r.area, r.key, r.body, COALESCE(p.at, 0) AS ord, r.revision
     FROM unnest($2::text[], $3::text[]) AS q(area, key)
     JOIN extension_rows r
       ON r.tenant_id = $1 AND r.area = q.area AND r.key = q.key
     LEFT JOIN extension_places p
       ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''`,
    [scopeKey, missingAreas, missingEncodedKeys],
  );
  const byComposite = new Map<string, LoadedHostedRow>();
  for (const row of res.rows) {
    byComposite.set(`${row.area}\0${row.key}`, {
      encodedKey: row.key,
      body: row.body,
      ord: typeof row.ord === 'bigint' ? row.ord : BigInt(row.ord),
      revision: Number(row.revision),
    });
  }
  for (let i = 0; i < missingAreas.length; i++) {
    const area = missingAreas[i]!;
    const encodedKey = missingEncodedKeys[i]!;
    const loadedRow = byComposite.get(`${area}\0${encodedKey}`);
    if (loadedRow !== undefined) injectHostedRow(slice, area, idOf(encodedKey), loadedRow);
  }
}

/** Loads rows indexed in Postgres `extension_places` for `(area, index, group)` in O(matches). */
export async function loadHostedSliceByPlace(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  area: string,
  index: string,
  group: string,
  limit = 10_000,
  reverse = false,
): Promise<string[]> {
  const placesRes = await client.query<{ key: string }>(
    `SELECT key FROM extension_places
     WHERE tenant_id = $1 AND area = $2 AND name = $3 AND grp = $4
     ORDER BY at, key LIMIT $5`,
    [scopeKey, area, index, group, limit],
  );
  if (placesRes.rows.length === 0) return [];
  const rows = reverse ? [...placesRes.rows].reverse() : placesRes.rows;
  const logicalKeys = rows.map(r => idOf(r.key));
  await loadHostedSliceKeys(client, scopeKey, slice, logicalKeys.map(key => ({ area, key })));
  return logicalKeys;
}

/** Loads all rows indexed in Postgres `extension_places` across a batch of `(area, index, group)` keys in one query (`GK4B6-001`). */
export async function loadHostedSliceByPlaceGroups(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  area: string,
  index: string,
  groups: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(groups)];
  if (unique.length === 0) return [];
  const placesRes = await client.query<{ key: string }>(
    `SELECT DISTINCT key FROM extension_places
     WHERE tenant_id = $1 AND area = $2 AND name = $3 AND grp = ANY($4::text[])`,
    [scopeKey, area, index, unique],
  );
  if (placesRes.rows.length === 0) return [];
  const logicalKeys = placesRes.rows.map(r => idOf(r.key));
  await loadHostedSliceKeys(client, scopeKey, slice, logicalKeys.map(key => ({ area, key })));
  return logicalKeys;
}

/** Loads a bounded small area (e.g. `k8.bot`, capped at 24 rows) via PK prefix `(tenant_id, area)`. */
export async function loadHostedWholeSmallArea(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  area: string,
): Promise<void> {
  const res = await client.query<{ key: string; body: string; ord: string | bigint; revision: string | number }>(
    `SELECT r.key, r.body, COALESCE(p.at, 0) AS ord, r.revision
     FROM extension_rows r
     LEFT JOIN extension_places p
       ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''
     WHERE r.tenant_id = $1 AND r.area = $2
     ORDER BY COALESCE(p.at, 0), r.key`,
    [scopeKey, area],
  );
  for (const row of res.rows) {
    injectHostedRow(slice, area, idOf(row.key), {
      encodedKey: row.key,
      body: row.body,
      ord: typeof row.ord === 'bigint' ? row.ord : BigInt(row.ord),
      revision: Number(row.revision),
    });
  }
}

/** Restores ascending `ord` insertion order on loaded slice maps so rule iteration matches `loadCollaborationRows`. */
export function normalizeHostedSliceChronology(slice: HostedK8Slice): void {
  const reorder = (area: string, map: Record<string, unknown> | undefined) => {
    const loaded = slice.loaded.get(area);
    if (!map || !loaded || loaded.size <= 1) return;
    const entries = Object.entries(map).sort(([ka], [kb]) => {
      const oa = loaded.get(ka)?.ord ?? 0n;
      const ob = loaded.get(kb)?.ord ?? 0n;
      return oa < ob ? -1 : oa > ob ? 1 : ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    for (const key of Object.keys(map)) delete map[key];
    for (const [k, v] of entries) define(map, k, v);
  };
  reorder('k8.thread', slice.state.threads as Record<string, unknown>);
  reorder('k8.turn', slice.state.turns as Record<string, unknown>);
  reorder('k8.card', slice.state.cards as Record<string, unknown>);
  reorder('k8.question', slice.state.questions as Record<string, unknown>);
  if (slice.state.mailbox?.reports) reorder('k8.report', slice.state.mailbox.reports as Record<string, unknown>);
}

/** Persists ONLY modified/added/deleted rows from a bounded `HostedK8Slice` into Postgres, never touching unloaded history. */
export async function commitHostedK8Slice(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
): Promise<HostedSliceDiff> {
  const diff: HostedSliceDiff = {
    cards: new Map(),
    deliveries: new Map(),
    homes: new Map(),
  };
  const ordCache = new Map<string, bigint>();
  const nextOrd = async (area: string): Promise<bigint> => {
    const cached = ordCache.get(area);
    if (cached !== undefined) {
      const next = cached + 1n;
      ordCache.set(area, next);
      return next;
    }
    const res = await client.query<{ max_at: string }>(
      `SELECT COALESCE(MAX(at), 0)::text AS max_at FROM extension_places
       WHERE tenant_id = $1 AND area = $2 AND name = 'ord' AND grp = ''`,
      [scopeKey, area],
    );
    const next = BigInt(res.rows[0]?.max_at ?? 0) + 1n;
    ordCache.set(area, next);
    return next;
  };
  const upsertRow = async (area: string, logicalKey: string, prev: LoadedHostedRow | null, body: string, explicitOrd?: bigint): Promise<void> => {
    const encodedKey = prev?.encodedKey ?? storedKey(logicalKey);
    const ord = explicitOrd ?? (prev !== null ? prev.ord : await nextOrd(area));
    const wake = k8RowWake(area, logicalKey, body);
    const wakeParam = wake === null ? null : wake.toString();
    // GK4B2-017: enforce revision-checked row CAS (insert-only for absent rows, expected-revision update for loaded rows).
    if (prev === null) {
      const inserted = await client.query(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
         VALUES ($1, $2, $3, 1, $4, $5)
         ON CONFLICT (tenant_id, area, key) DO NOTHING`,
        [scopeKey, area, encodedKey, wakeParam, body],
      );
      if ((inserted.rowCount ?? 0) !== 1) {
        throw new StoreConflictError(`Hosted K8 row already exists: ${area}/${logicalKey}`);
      }
    } else {
      const updated = await client.query(
        `UPDATE extension_rows
         SET revision = revision + 1, wake = $4, body = $5
         WHERE tenant_id = $1 AND area = $2 AND key = $3 AND revision = $6`,
        [scopeKey, area, encodedKey, wakeParam, body, prev.revision],
      );
      if ((updated.rowCount ?? 0) !== 1) {
        throw new StoreConflictError(`Hosted K8 row revision conflict: ${area}/${logicalKey} (expected ${prev.revision})`);
      }
    }
    await replaceRowPlaces(client, scopeKey, area, logicalKey, encodedKey, body, ord);
  };
  const deleteRow = async (area: string, prev: LoadedHostedRow): Promise<void> => {
    // GK4B2-017: check expected revision on delete before removing secondary places.
    const deleted = await client.query(
      'DELETE FROM extension_rows WHERE tenant_id = $1 AND area = $2 AND key = $3 AND revision = $4',
      [scopeKey, area, prev.encodedKey, prev.revision],
    );
    if ((deleted.rowCount ?? 0) !== 1) {
      throw new StoreConflictError(`Hosted K8 row delete conflict: ${area}/${prev.encodedKey} (expected ${prev.revision})`);
    }
    await client.query('DELETE FROM extension_places WHERE tenant_id = $1 AND area = $2 AND key = $3', [scopeKey, area, prev.encodedKey]);
  };

  const rootCopy = JSON.parse(JSON.stringify(slice.state)) as Record<string, unknown>;

  // Persist new command records into `command` and clear `commands` from frame.
  if (Object.hasOwn(rootCopy, 'commands') && rootCopy.commands !== undefined) {
    if (!plain(rootCopy.commands)) throw new Error('Invalid command records');
    for (const [id, record] of Object.entries(rootCopy.commands)) {
      if (
        !plain(record)
        || typeof record.evidence !== 'string'
        || !plain(record.result)
        || (record.root !== undefined && typeof record.root !== 'string')
        || Object.keys(record).some(name => !COMMAND_FIELDS.has(name))
      ) {
        throw new Error('Invalid command record');
      }
      const key = storedKey(id);
      const nextCmd: StoredCommand = {
        evidence: record.evidence,
        result: JSON.stringify(record.result),
        ...(record.root === undefined ? {} : { root: record.root }),
      };
      const prior = slice.commands.get(key);
      if (prior && prior.evidence === nextCmd.evidence && prior.result === nextCmd.result && prior.root === nextCmd.root) continue;
      if (prior) throw new Error('A command record cannot change');
      await client.query(
        `INSERT INTO command (scope, key, ordinal, evidence, result, root)
         SELECT $1, $2, coalesce(max(ordinal) + 1, 0), $3, $4::json, $5 FROM command WHERE scope = $1`,
        [scopeKey, key, nextCmd.evidence, nextCmd.result, nextCmd.root ?? null],
      );
    }
    rootCopy.commands = {};
  }

  // Persist loaded or newly populated map areas.
  for (const [area, path] of Object.entries(HOSTED_MAP_TARGETS)) {
    const container = readHostedContainer(rootCopy, path);
    const loadedMap = slice.loaded.get(area);
    const hasEntries = container !== undefined && plain(container) && Object.keys(container).length > 0;
    if (!loadedMap && !hasEntries) continue;
    const currentMap = (plain(container) ? container : {}) as Record<string, unknown>;
    for (const [logicalKey, value] of Object.entries(currentMap)) {
      if (value === undefined) continue;
      const body = JSON.stringify(value);
      const prev = loadedMap?.get(logicalKey) ?? null;
      if (prev !== null && prev.body === body) continue;
      await upsertRow(area, logicalKey, prev, body);
      if (area === 'k8.card') diff.cards.set(logicalKey, { before: prev?.body, after: body });
      else if (area === 'k8.delivery') diff.deliveries.set(logicalKey, { before: prev?.body, after: body });
    }
    if (loadedMap) {
      for (const [logicalKey, prev] of loadedMap) {
        if (!Object.hasOwn(currentMap, logicalKey) || currentMap[logicalKey] === undefined) {
          await deleteRow(area, prev);
          if (area === 'k8.card') diff.cards.set(logicalKey, { before: prev.body, after: undefined });
          else if (area === 'k8.delivery') diff.deliveries.set(logicalKey, { before: prev.body, after: undefined });
        }
      }
    }
    if (container !== undefined) {
      const parent = path.length === 1 ? rootCopy : (readHostedContainer(rootCopy, path.slice(0, -1)) as Record<string, unknown>);
      parent[path.at(-1)!] = {};
    }
  }

  // Persist list areas (append-only for unloaded historical indices, monotonically keyed by `ord`).
  for (const [area, path] of Object.entries(HOSTED_LIST_TARGETS)) {
    const container = readHostedContainer(rootCopy, path);
    const loadedMap = slice.loaded.get(area);
    const keys = slice.listKeys.get(area) ?? [];
    const list = Array.isArray(container) ? container : [];
    if (!loadedMap && list.length === 0) continue;
    for (let i = 0; i < list.length; i++) {
      const body = JSON.stringify(list[i]);
      if (i < keys.length) {
        const logicalKey = keys[i]!;
        const prev = loadedMap?.get(logicalKey) ?? null;
        if (prev !== null && prev.body === body) continue;
        await upsertRow(area, logicalKey, prev, body);
        if (area === 'k8.home_op') diff.homes.set(logicalKey, { before: prev?.body, after: body });
      } else {
        const ord = await nextOrd(area);
        const logicalKey = ord.toString();
        await upsertRow(area, logicalKey, null, body, ord);
        if (area === 'k8.home_op') diff.homes.set(logicalKey, { before: undefined, after: body });
      }
    }
    for (let i = list.length; i < keys.length; i++) {
      const logicalKey = keys[i]!;
      const prev = loadedMap?.get(logicalKey) ?? null;
      if (prev !== null) {
        await deleteRow(area, prev);
        if (area === 'k8.home_op') diff.homes.set(logicalKey, { before: prev.body, after: undefined });
      }
    }
    if (container !== undefined) {
      const parent = path.length === 1 ? rootCopy : (readHostedContainer(rootCopy, path.slice(0, -1)) as Record<string, unknown>);
      parent[path.at(-1)!] = [];
    }
  }

  // Persist optional singletons.
  for (const name of HOSTED_SINGLETONS) {
    const prev = slice.singletons.get(name) ?? null;
    if (Object.hasOwn(rootCopy, name) && rootCopy[name] !== undefined) {
      const body = JSON.stringify(rootCopy[name]);
      if (prev === null || prev.body !== body) {
        await upsertRow(HOSTED_META_AREA, name, prev, body);
      }
      rootCopy[name] = {};
    } else if (prev !== null) {
      await deleteRow(HOSTED_META_AREA, prev);
    }
  }

  const nextFrame = JSON.stringify(rootCopy);
  if (Buffer.byteLength(nextFrame, 'utf8') > HOSTED_FRAME_MAX_BYTES) {
    throw new Error('K8 collaboration frame is too large: a state field has no row layout');
  }
  if (slice.frameBody === null || nextFrame !== slice.frameBody) {
    await upsertRow(
      HOSTED_META_AREA,
      'frame',
      slice.frameBody === null
        ? null
        : { encodedKey: storedKey('frame'), body: slice.frameBody, ord: slice.frameOrd ?? 1n, revision: slice.frameRevision ?? 1 },
      nextFrame,
    );
  }
  return diff;
}

/** O(open) read of ready `thread_cleanup` intents using Postgres `extension_places` (`index = 'open'`). */
export async function listReadyThreadCleanupsFromRows(
  client: PoolClient,
  scopeKey: string,
): Promise<ThreadCleanupIntent[]> {
  const res = await client.query<{ key: string; body: string }>(
    `SELECT r.key, r.body
     FROM extension_places p
     JOIN extension_rows r
       ON r.tenant_id = p.tenant_id AND r.area = p.area AND r.key = p.key
     WHERE p.tenant_id = $1 AND p.area = 'k8.thread_cleanup' AND p.name = 'open' AND p.grp = ''
     ORDER BY p.at, p.key`,
    [scopeKey],
  );
  if (res.rows.length === 0) return [];
  const map: Record<string, ThreadCleanupIntent> = {};
  for (const row of res.rows) {
    define(map as Record<string, unknown>, idOf(row.key), JSON.parse(row.body));
  }
  return readyThreadCleanups({ threadCleanups: map });
}

/** O(1) append of one audit entry row into `extension_rows` (`k8.audit`) without loading scope history. */
export async function appendAuditEntry(client: PoolClient, scopeKey: string, line: string): Promise<void> {
  // Ensure `k8.meta` frame exists so a scope created directly via `audit()` reads back cleanly.
  const hasFrame = await client.query(
    `SELECT 1 FROM extension_rows WHERE tenant_id = $1 AND area = 'k8.meta' AND key = '"frame"'`,
    [scopeKey],
  );
  if (hasFrame.rowCount === 0) {
    const initial = encodeCollaborationRows(stateOf({}));
    await writeCollaborationRowDiff(client, scopeKey, new Map(), new Map(), initial);
  }
  const next = await client.query<{ next_ord: string }>(
    `SELECT (COALESCE(MAX(at), 0) + 1)::text AS next_ord
     FROM extension_places
     WHERE tenant_id = $1 AND area = 'k8.audit' AND name = 'ord' AND grp = ''`,
    [scopeKey],
  );
  const ord = BigInt(next.rows[0]?.next_ord ?? 1);
  const encodedKey = storedKey(ord.toString());
  await client.query(
    `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body) VALUES ($1, 'k8.audit', $2, 1, NULL, $3)`,
    [scopeKey, encodedKey, JSON.stringify(line)],
  );
  await client.query(
    `INSERT INTO extension_places (tenant_id, area, name, grp, at, key) VALUES ($1, 'k8.audit', 'ord', '', $2, $3)`,
    [scopeKey, ord.toString(), encodedKey],
  );
}

/** O(1) deletion of one `thread_cleanup` row from `extension_rows` without loading scope history. */
export async function deleteThreadCleanupRow(client: PoolClient, scopeKey: string, cleanupId: string): Promise<boolean> {
  const encodedKey = storedKey(cleanupId);
  await client.query(
    `DELETE FROM extension_places WHERE tenant_id = $1 AND area = 'k8.thread_cleanup' AND key = $2`,
    [scopeKey, encodedKey],
  );
  const deleted = await client.query(
    `DELETE FROM extension_rows WHERE tenant_id = $1 AND area = 'k8.thread_cleanup' AND key = $2`,
    [scopeKey, encodedKey],
  );
  return (deleted.rowCount ?? 0) > 0;
}

/**
 * Wraps a `pg.Pool` so every connection and query runs with `search_path` pinned to `schema`,
 * enabling `PostgresExtensionRowStore`, `PostgresRunStore`, and `BotRowStore` directly on a hosted schema.
 */
export function createSchemaScopedPool(pool: Pool, schema: string): ByokPool {
  const setSearchPath = `SET search_path TO "${schema}"`;
  return {
    async connect(): Promise<PoolClient> {
      const client = await pool.connect();
      try {
        await client.query(setSearchPath);
      } catch (error) {
        client.release(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
      const rawRelease = client.release.bind(client);
      client.release = ((err?: Error | boolean) => {
        if (err) {
          rawRelease(err);
          return;
        }
        void client.query('RESET search_path').then(
          () => rawRelease(),
          (resetErr: unknown) => rawRelease(resetErr instanceof Error ? resetErr : new Error(String(resetErr))),
        );
      }) as PoolClient['release'];
      return client;
    },
    async query(textOrConfig: unknown, values?: unknown[]): Promise<unknown> {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query(setSearchPath);
        return values === undefined
          ? await (client.query as (arg: unknown) => Promise<unknown>)(textOrConfig)
          : await (client.query as (arg: unknown, params: unknown[]) => Promise<unknown>)(textOrConfig, values);
      } catch (error) {
        throw error;
      } finally {
        try {
          await client.query('RESET search_path');
        } catch (resetError) {
          broken = resetError instanceof Error ? resetError : new Error(String(resetError));
        }
        client.release(broken);
      }
    },
  } as unknown as ByokPool;
}
