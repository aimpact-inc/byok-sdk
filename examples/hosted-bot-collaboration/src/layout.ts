import type { Pool, PoolClient } from 'pg';
import type { ByokPool } from '@byok-sdk/cloud-dataplane';
import type { ApplicationRowEntry, Json } from '@byok-sdk/server/execution-core';
import { botCollaborationRowCodec, stateOf, type CollaborationState } from '@byok-sdk/bot-collaboration/host-kit';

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
      await client.query(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
         VALUES ($1, $2, $3, 1, NULL, $4)
         ON CONFLICT (tenant_id, area, key) DO UPDATE
           SET revision = extension_rows.revision + 1, wake = NULL, body = EXCLUDED.body`,
        [scopeKey, area, encodedKey, entry.body],
      );
      if (prev === undefined || prev.ord !== ord) {
        await client.query(
          `DELETE FROM extension_places WHERE tenant_id = $1 AND area = $2 AND key = $3 AND name = 'ord' AND grp = ''`,
          [scopeKey, area, encodedKey],
        );
        await client.query(
          `INSERT INTO extension_places (tenant_id, area, name, grp, at, key) VALUES ($1, $2, 'ord', '', $3, $4)`,
          [scopeKey, area, ord.toString(), encodedKey],
        );
      }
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
  const next = await client.query<{ next_pos: string; next_ord: string }>(
    `SELECT COUNT(*)::text AS next_pos, (COALESCE(MAX(p.at), 0) + 1)::text AS next_ord
     FROM extension_rows r
     LEFT JOIN extension_places p
       ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''
     WHERE r.tenant_id = $1 AND r.area = 'k8.audit'`,
    [scopeKey],
  );
  const pos = Number(next.rows[0]?.next_pos ?? 0);
  const ord = BigInt(next.rows[0]?.next_ord ?? 1);
  const encodedKey = storedKey(String(pos));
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
