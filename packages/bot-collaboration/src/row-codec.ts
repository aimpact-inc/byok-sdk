import type { RowPlace } from '@byok-sdk/core';
import type { ApplicationRowCodec, ApplicationRowEntry, Json } from '@byok-sdk/server/execution-core';
import { utf8ByteLength } from './rules/utf8.js';

const K8_AREA_PREFIX = 'k8.';
const AREA_META = 'k8.meta';
const FRAME_MAX_BYTES = 8192;
/** Descending index base (`Number.MAX_SAFE_INTEGER`) so `ORDER BY at ASC LIMIT N` returns newest rows in O(N). */
export const K8_DESC_BASE = 9_007_199_254_740_991n;

function clampAt(value: unknown): bigint {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0;
  if (n <= 0) return 0n;
  if (n >= Number.MAX_SAFE_INTEGER) return K8_DESC_BASE;
  return BigInt(n);
}

function validGroup(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

/**
 * Single source of truth for secondary `extension_places` indexes on `k8.*` rows (shared by SQLite `HostLedger`
 * and Postgres `HostedCollaborationStore`). Completed history rows carry zero `open`/`claimable`/`unknown`/`active`
 * places so hot commands and due/open scans stay strictly O(1) / O(open) regardless of history size.
 */
export function k8RowPlaces(area: string, _key: string, body: string): readonly RowPlace[] {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return [];
  }
  if (!plain(value)) return [];
  switch (area) {
    case 'k8.thread': {
      const places: RowPlace[] = [];
      if (value.state === 'open') {
        places.push({ index: 'open', group: '', at: 0n });
        if (validGroup(value.botId)) places.push({ index: 'by_bot_open', group: value.botId, at: 0n });
      }
      if (plain(value.untold) && Object.keys(value.untold).length > 0) {
        places.push({ index: 'untold', group: '', at: 0n });
      }
      return places;
    }
    case 'k8.turn': {
      const ord = clampAt(value.ordinal);
      const places: RowPlace[] = [];
      if (validGroup(value.threadId)) {
        places.push({ index: 'by_thread_desc', group: value.threadId, at: K8_DESC_BASE - ord });
      }
      if (value.conclusion === undefined) {
        places.push({ index: 'open', group: '', at: ord });
        if (validGroup(value.threadId)) places.push({ index: 'open_by_thread', group: value.threadId, at: ord });
      }
      return places;
    }
    case 'k8.card': {
      const places: RowPlace[] = [];
      if (validGroup(value.turnId)) places.push({ index: 'by_turn', group: value.turnId, at: 0n });
      const settled = value.result !== undefined || value.error !== undefined || value.outcome !== undefined;
      if (value.state === 'pending' || (value.state === 'confirmed' && !settled)) {
        places.push({ index: 'open', group: '', at: 0n });
      }
      if (value.state === 'confirmed' && !settled) {
        places.push({ index: 'claimable', group: '', at: 0n });
      }
      const outcome = plain(value.outcome) ? value.outcome : undefined;
      const later = outcome && plain(outcome.later) ? outcome.later : undefined;
      if (outcome?.kind === 'unknown' && later?.kind === 'open') {
        places.push({ index: 'unknown', group: '', at: clampAt(outcome.at) });
      }
      return places;
    }
    case 'k8.question': {
      const places: RowPlace[] = [];
      if (validGroup(value.turnId)) places.push({ index: 'by_turn', group: value.turnId, at: 0n });
      if (value.answer === undefined && value.closed !== true) {
        places.push({ index: 'open', group: '', at: 0n });
      }
      return places;
    }
    case 'k8.batch': {
      if (value.state === 'open') {
        const at = clampAt(value.sealAt);
        const places: RowPlace[] = [{ index: 'open', group: '', at }];
        if (validGroup(value.threadId)) places.push({ index: 'open_by_thread', group: value.threadId, at });
        return places;
      }
      if (value.state === 'sealed' && (typeof value.revision !== 'number' || value.revision < 2)) {
        return [{ index: 'unprojected', group: '', at: 0n }];
      }
      return [];
    }
    case 'k8.rule': {
      if (value.revokedAt !== undefined || !validGroup(value.owner)) return [];
      return [{ index: 'active', group: value.owner, at: clampAt(value.changedAt) }];
    }
    case 'k8.report': {
      const createdAt = clampAt(value.createdAt);
      const places: RowPlace[] = [];
      if (validGroup(value.threadId)) {
        places.push({ index: 'by_thread_desc', group: value.threadId, at: K8_DESC_BASE - createdAt });
      }
      if (value.consumedBy === undefined && value.suppressed === undefined) {
        places.push({ index: 'open', group: '', at: createdAt });
      } else if (validGroup(value.consumedBy)) {
        places.push({ index: 'by_consumed_by', group: value.consumedBy, at: createdAt });
      }
      return places;
    }
    case 'k8.reply': {
      return validGroup(value.turnId) ? [{ index: 'by_turn', group: value.turnId, at: 0n }] : [];
    }
    case 'k8.rejected': {
      if (value.consumedBy !== undefined) {
        return validGroup(value.consumedBy) ? [{ index: 'by_turn', group: value.consumedBy, at: 0n }] : [];
      }
      const places: RowPlace[] = [{ index: 'open', group: '', at: 0n }];
      if (validGroup(value.threadId)) places.push({ index: 'open_by_thread', group: value.threadId, at: 0n });
      return places;
    }
    case 'k8.delivery': {
      const places: RowPlace[] = [];
      // GK4B4-006 / GK4B5-001 / GK4B5-002: superseded unknown originals retain their historical outcome without occupying actionable or reservation indexes.
      if (value.state !== 'accepted' && value.state !== 'rejected' && value.supersededBy === undefined) {
        places.push({ index: 'open', group: '', at: clampAt(value.nextAttemptAt) });
        if (value.state === 'pending') {
          places.push({ index: 'pending', group: '', at: clampAt(value.nextAttemptAt) });
        } else if (value.state === 'unknown') {
          places.push({ index: 'unknown', group: '', at: clampAt(value.nextReadbackAt) });
        } else if (value.state === 'sending') {
          places.push({ index: 'sending', group: '', at: 0n });
        } else if (value.state === 'staged') {
          places.push({ index: 'staged_all', group: '', at: 0n });
          if (validGroup(value.taskId)) places.push({ index: 'staged', group: value.taskId, at: 0n });
        }
        const route = plain(value.route) ? value.route : undefined;
        if (route?.kind === 'reply' && validGroup(route.inboundId)) {
          places.push({ index: 'by_inbound', group: route.inboundId, at: 0n });
        }
      }
      if (validGroup(value.resendOf)) {
        places.push({ index: 'by_resend_of', group: value.resendOf, at: 0n });
      }
      if (validGroup(value.platformMessageId)) {
        places.push({ index: 'by_platform_msg', group: value.platformMessageId, at: 0n });
      }
      return places;
    }
    case 'k8.push_route': {
      if (value.revokedAt !== undefined) return [];
      return [{ index: 'active', group: '', at: clampAt(value.optedInAt) }];
    }
    case 'k8.home_op': {
      const at = clampAt(value.sequence);
      if (value.status === 'pending') {
        const places: RowPlace[] = [{ index: 'pending_all', group: '', at }];
        if (validGroup(value.botId)) places.push({ index: 'pending', group: value.botId, at });
        return places;
      }
      if (value.status === 'failed' && validGroup(value.botId)) {
        const req = plain(value.request) ? value.request : undefined;
        const payload = req && plain(req.payload) ? req.payload : undefined;
        const agentRef = payload && plain(payload.agentRef) ? payload.agentRef : undefined;
        if (agentRef && validGroup(agentRef.profileRevision)) {
          return [{ index: 'failed_rev', group: `${value.botId}:${agentRef.profileRevision}`, at }];
        }
      }
      return [];
    }
    case 'k8.pending_card':
      return [{ index: 'open', group: '', at: clampAt(value.createdAt) }];
    case 'k8.thread_cleanup':
      return [{ index: 'open', group: '', at: clampAt(value.closedAt) }];
    case 'k8.inbound': {
      const seq = clampAt(value.sequence);
      const places: RowPlace[] = [];
      if (value.projectedDisposition === undefined && (value.filtered !== undefined || value.root !== undefined)) {
        places.push({ index: 'open_disposition', group: '', at: seq });
      }
      const reply = plain(value.reply) ? value.reply : undefined;
      if (reply && typeof reply.token === 'string' && reply.token.length > 0) {
        places.push({ index: 'has_reply', group: '', at: clampAt(reply.expiresAt) });
      }
      if (validGroup(value.root)) {
        places.push({ index: 'by_root_desc', group: value.root, at: K8_DESC_BASE - seq });
      }
      return places;
    }
    case 'k8.host_intent':
      return [{ index: 'open', group: '', at: 0n }];
    case 'k8.would_do':
      return validGroup(value.turnId) ? [] : [{ index: 'invalid_old', group: '', at: 0n }];
    default:
      return [];
  }
}

/**
 * Single source of truth for `extension_rows.wake` on `k8.*` rows (`GK4B3-010` / `GK4B3-013`):
 * open unknown cards carry their next `connector.find` lookup timestamp (`nextFindAt ?? at`)
 * so cross-tenant discovery uses the canonical `waking_rows (area, wake, tenant_id, key)` index.
 */
export function k8RowWake(area: string, _key: string, body: string): bigint | null {
  if (area !== 'k8.card') return null;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (!plain(value)) return null;
  const outcome = plain(value.outcome) ? value.outcome : undefined;
  const later = outcome && plain(outcome.later) ? outcome.later : undefined;
  if (outcome?.kind === 'unknown' && later?.kind === 'open') {
    return clampAt(later.nextFindAt ?? outcome.at);
  }
  return null;
}

const K8_MAPS = [
  ['k8.bot', ['team', 'bots']],
  ['k8.thread', ['threads']],
  ['k8.thread_view', ['threadViews']],
  ['k8.reaction', ['reactions']],
  ['k8.thread_cleanup', ['threadCleanups']],
  ['k8.turn', ['turns']],
  ['k8.budget', ['budgets']],
  ['k8.report', ['mailbox', 'reports']],
  ['k8.reply', ['replies']],
  ['k8.schema', ['schemas']],
  ['k8.question', ['questions']],
  ['k8.card', ['cards']],
  ['k8.rule', ['standingRules']],
  ['k8.input', ['inputs']],
  ['k8.batch', ['inputBatches']],
  ['k8.would_do', ['wouldDo']],
  ['k8.pending_card', ['pendingCards']],
  ['k8.inbound', ['channel', 'inbounds']],
  ['k8.push_route', ['channel', 'pushRoutes']],
  ['k8.delivery', ['channel', 'deliveries']],
  ['k8.command', ['commands']],
  ['k8.host_intent', ['hostIntents']],
  ['k8.topology', ['topology']],
] as const satisfies ReadonlyArray<readonly [string, readonly string[]]>;

const K8_LISTS = [
  ['k8.audit', ['audit']],
  ['k8.rejected', ['rejected']],
  ['k8.note', ['team', 'notes']],
  ['k8.home_op', ['team', 'homeOperations']],
] as const satisfies ReadonlyArray<readonly [string, readonly string[]]>;

type Container = Record<string, unknown>;
const own = (value: Container, name: string): unknown => (Object.hasOwn(value, name) ? value[name] : undefined);
const plain = (value: unknown): value is Container => value !== null && typeof value === 'object' && !Array.isArray(value);
const define = (target: Container, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

function parentOf(root: Container, path: readonly string[]): Container | undefined {
  let at: unknown = root;
  for (const name of path.slice(0, -1)) {
    at = plain(at) ? own(at, name) : undefined;
  }
  return plain(at) ? at : undefined;
}

/**
 * Row-based codec for K8 `CollaborationState` inside `HostLedger` (`extension_rows` + `extension_places`).
 * Stores every entity map entry and list element as its own row under `k8.*`, eliminating whole-state JSON blobs
 * while preserving exact JS property insertion order via `ord` places.
 */
export const botCollaborationRowCodec: ApplicationRowCodec = Object.freeze({
  areaPrefix: K8_AREA_PREFIX,
  placesOf: k8RowPlaces,
  wakeOf: k8RowWake,

  read(areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>): Record<string, Json> {
    const metaRows = areas.get(AREA_META);
    if (!metaRows || metaRows.length === 0) return {};
    const metaByKey = new Map(metaRows.map(entry => [entry.key, entry.body]));
    const frameBody = metaByKey.get('frame');
    if (frameBody === undefined) throw new Error('Missing K8 collaboration frame row');
    const root = JSON.parse(frameBody) as Container;
    if (!plain(root)) throw new Error('Invalid K8 collaboration frame');

    const dreamsBody = metaByKey.get('dreams');
    if (Object.hasOwn(root, 'dreams') !== (dreamsBody !== undefined)) {
      throw new Error('Stored K8 dreams row and frame disagree');
    }
    if (dreamsBody !== undefined) root.dreams = JSON.parse(dreamsBody);

    const providersBody = metaByKey.get('providers');
    if (Object.hasOwn(root, 'providers') !== (providersBody !== undefined)) {
      throw new Error('Stored K8 providers row and frame disagree');
    }
    if (providersBody !== undefined) root.providers = JSON.parse(providersBody);

    const switchExportBody = metaByKey.get('switchExport');
    if (Object.hasOwn(root, 'switchExport') !== (switchExportBody !== undefined)) {
      throw new Error('Stored K8 switchExport row and frame disagree');
    }
    if (switchExportBody !== undefined) root.switchExport = JSON.parse(switchExportBody);

    const switchImportBody = metaByKey.get('switchImport');
    if (Object.hasOwn(root, 'switchImport') !== (switchImportBody !== undefined)) {
      throw new Error('Stored K8 switchImport row and frame disagree');
    }
    if (switchImportBody !== undefined) root.switchImport = JSON.parse(switchImportBody);

    for (const [area, path] of K8_MAPS) {
      const entries = areas.get(area);
      if (!entries || entries.length === 0) continue;
      const parent = parentOf(root, path);
      const map = parent && own(parent, path.at(-1)!);
      if (!plain(map)) throw new Error(`Stored ${area} rows have no map in the K8 frame`);
      for (const entry of entries) define(map, entry.key, JSON.parse(entry.body));
    }

    for (const [area, path] of K8_LISTS) {
      const entries = areas.get(area);
      if (!entries || entries.length === 0) continue;
      const parent = parentOf(root, path);
      const target = parent && own(parent, path.at(-1)!);
      if (!Array.isArray(target) || target.length > 0) throw new Error(`Stored ${area} rows have no list in the K8 frame`);
      for (const entry of entries) target.push(JSON.parse(entry.body));
    }

    return { collaboration: root as unknown as Json };
  },

  write(application: Record<string, Json>): {
    readonly areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>;
    readonly remaining: Record<string, Json>;
  } {
    const remaining: Record<string, Json> = {};
    for (const [key, value] of Object.entries(application)) {
      if (key !== 'collaboration') remaining[key] = value;
    }
    const areas = new Map<string, ApplicationRowEntry[]>();
    if (!Object.hasOwn(application, 'collaboration') || application.collaboration === undefined) {
      return { areas, remaining };
    }
    const root = JSON.parse(JSON.stringify(application.collaboration)) as Container;
    if (!plain(root)) throw new Error('Invalid K8 collaboration state');

    for (const [area, path] of K8_MAPS) {
      const parent = parentOf(root, path);
      const name = path.at(-1)!;
      const map = parent && own(parent, name);
      if (map === undefined) continue;
      if (!plain(map)) throw new Error(`Invalid K8 ${area} map`);
      const entries: ApplicationRowEntry[] = [];
      for (const [key, value] of Object.entries(map)) {
        if (value === undefined) continue;
        entries.push({ key, body: JSON.stringify(value) });
      }
      if (entries.length > 0) areas.set(area, entries);
      parent![name] = {};
    }

    for (const [area, path] of K8_LISTS) {
      const parent = parentOf(root, path);
      const name = path.at(-1)!;
      if (!parent || own(parent, name) === undefined) continue;
      const list = parent[name];
      if (!Array.isArray(list)) throw new Error(`Invalid K8 ${area} list`);
      const entries: ApplicationRowEntry[] = [];
      for (let i = 0; i < list.length; i++) {
        entries.push({ key: String(i), body: JSON.stringify(list[i]) });
      }
      if (entries.length > 0) areas.set(area, entries);
      parent[name] = [];
    }

    const metaEntries: ApplicationRowEntry[] = [];
    for (const singleton of ['dreams', 'providers', 'switchExport', 'switchImport'] as const) {
      if (Object.hasOwn(root, singleton) && root[singleton] !== undefined) {
        metaEntries.push({ key: singleton, body: JSON.stringify(root[singleton]) });
        root[singleton] = {};
      }
    }
    const frame = JSON.stringify(root);
    if (utf8ByteLength(frame) > FRAME_MAX_BYTES) {
      throw new Error('K8 collaboration frame is too large: a state field has no row layout');
    }
    metaEntries.unshift({ key: 'frame', body: frame });
    areas.set(AREA_META, metaEntries);

    return { areas, remaining };
  },
});
