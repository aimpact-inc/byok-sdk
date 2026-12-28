import { type Intent, type Json, type LedgerState, occurrenceIntentKey } from '@byok-sdk/host';
import type { HostLedger, HostRowTransaction } from '@byok-sdk/host/node';
import { canonical, hash } from '@byok-sdk/kernel';
import type { RowKey, Versioned } from '@byok-sdk/store';
import { botRoutines } from './routines.js';
import { utf8ByteLength } from './rules/utf8.js';
import {
  stateOf,
  type Budget,
  type Card,
  type CollaborationState,
  type PendingCard,
  type Question,
  type Thread,
  type ThreadCleanupIntent,
  type Turn,
} from './model.js';
import { k8RowPlaces, k8RowWake } from './row-codec.js';
import { activeStandingRules, isValidActionDigest, isValidStandingRuleTarget, standingRuleKey, type StoredStandingRule } from './rules/standing-rules.js';
import { autonomyOf, type Autonomy } from './rules/autonomy.js';
import { rootBudgetExhausted, rootBudgetOverride, rootBudgetSpent, type RootBudgetPolicy } from './rules/budget.js';
import {
  cardCallDue,
  cardRunning,
  endCardRun,
  expireCard,
  recordCardLaterOutcome,
  recordCardResultTurn,
  settleCardCall,
  settleCardRun,
  startCardRun,
  validateCardClaim,
  type CardClaimValidationOptions,
  type CardSettle,
  type CardSettleResult,
} from './rules/cards.js';
import {
  commitCommand,
  isKeyless,
  refuseRetired,
  type AdmittedIds,
  type Command,
  type CommandPorts,
} from './rules/commands.js';
import type { CommandRecord, CommitRequest, CommitResult } from './rules/commit.js';
import { collaborationDue } from './rules/due.js';
import { confirmableSpecOf, outcomeOffer, type CheckedOffer, type ConfirmableSpec } from './rules/schema.js';
import { inactive } from './rules/team.js';
import { completeThreadCleanup, readyThreadCleanups } from './rules/thread-actions.js';
import {
  REACT_TARGETS_MAX,
  THREAD_BACKGROUND_TURNS,
  forwardTurnId,
  isMainThread,
  mainThreadId,
  reactionMessageKey,
  threadStatus,
  turnReactionRefs,
  type ThreadRuntimeFacts,
} from './rules/threads.js';
import { json, newBudget, turnForIntent, turnIntentKey } from './rules/turn.js';
import { admitDeviceSlot } from './rules/priority.js';
import { dispatchRow } from './thread-scheduling.js';
import { threadFacts } from './thread-status.js';
import { botDeviceRefusal, deviceTopology, type DeviceTopology } from './topology.js';
import { refuseExported, refuseImported } from './switch.js';
import { dueQuotaReads, quotaDue } from './providers.js';
import { dreamYield } from './dream.js';
import { deviceRefusal, homeSent } from './topology.js';
import {
  acceptDeliveryEcho,
  readbackDelivery,
  recoverDelivery,
  settleDelivery,
  startDelivery,
  unknownDelivery,
} from './delivery.js';
import {
  cleanReplyTokens,
  deliveryRoute,
  echoCandidates,
  refuseRoute,
  rememberFilteredInbound,
} from './delivery-routing.js';
import {
  inboundKey,
  type ChannelPort,
  type Delivery,
  type InboundMessage,
  type PushRoute,
  type ReplyRoute,
} from './channel.js';
import type { CardStart } from './commit.js';
import type { HostSyncContext, InjectedHistory } from './host-sync.js';

const AREA_META = 'k8.meta';
const FRAME_MAX_BYTES = 8192;

type ReadRowTx = Pick<
  HostRowTransaction,
  'db' | 'tenant' | 'loadRow' | 'loadRows' | 'places' | 'countPlaces' | 'wakingRows' | 'rows'
>;

export function usesK8RowStore(ledger: Pick<HostLedger, 'applicationAreaPrefix'>): boolean {
  return ledger.applicationAreaPrefix === 'k8.';
}

function readExistingOrd(tx: ReadRowTx, area: string, key: string): bigint | undefined {
  // GK4B5-003: seek by (tenant_id, area, key) via `places_of_rows` rather than scanning the PK ordinal prefix.
  const stmt = tx.db.prepare(
    `SELECT at FROM extension_places INDEXED BY places_of_rows
     WHERE tenant_id = ? AND area = ? AND key = ? AND name = 'ord' AND grp = ''`,
  );
  stmt.setReadBigInts(true);
  const row = stmt.get(tx.tenant, area, key) as { at: bigint } | undefined;
  return row?.at;
}

function nextAreaOrd(tx: ReadRowTx, area: string): bigint {
  const stmt = tx.db.prepare(
    `SELECT COALESCE(MAX(at), -1) AS max_at FROM extension_places WHERE tenant_id = ? AND area = ? AND name = 'ord' AND grp = ''`,
  );
  stmt.setReadBigInts(true);
  const row = stmt.get(tx.tenant, area) as { max_at: bigint } | undefined;
  return (row?.max_at ?? -1n) + 1n;
}

function allocAreaOrd(tx: ReadRowTx, area: string, ordCache: Map<string, bigint>): bigint {
  const cached = ordCache.get(area);
  const ord = cached !== undefined ? cached + 1n : nextAreaOrd(tx, area);
  ordCache.set(area, ord);
  return ord;
}

function listAreaRows(tx: ReadRowTx, area: string): { readonly key: string; readonly revision: number; readonly body: string }[] {
  const places = tx.places(area, 'ord', '', { limit: 100_000 });
  if (places.length === 0) return [];
  const loaded = tx.loadRows(places.map(p => ({ area, key: p.key })));
  const out: { readonly key: string; readonly revision: number; readonly body: string }[] = [];
  for (const p of places) {
    const row = loaded.get(`${area}\0${p.key}`);
    if (row !== undefined) out.push({ key: p.key, revision: row.revision, body: row.value });
  }
  return out;
}

function putK8Row(
  tx: HostRowTransaction,
  area: string,
  key: string,
  existing: { readonly revision: number } | null,
  body: string | null,
  ordCache: Map<string, bigint>,
  explicitOrd?: bigint,
): void {
  if (body === null) {
    if (existing !== null) {
      tx.deleteRow(area, key);
    }
    return;
  }
  let ord = explicitOrd ?? (existing !== null ? readExistingOrd(tx, area, key) : undefined);
  if (ord === undefined) {
    ord = allocAreaOrd(tx, area, ordCache);
  }
  tx.putRow({
    area,
    key,
    expected: existing?.revision ?? null,
    wake: k8RowWake(area, key, body),
    body,
    places: [{ index: 'ord', group: '', at: ord }, ...k8RowPlaces(area, key, body)],
  });
}

function parseJson<T>(row: Versioned<string> | undefined | null): T | undefined {
  return row ? (JSON.parse(row.value) as T) : undefined;
}

function ownMap(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

const K8_MAP_TARGETS: Readonly<Record<string, readonly string[]>> = {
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
  'k8.command': ['commands'],
  'k8.host_intent': ['hostIntents'],
  'k8.topology': ['topology'],
};

const K8_LIST_TARGETS: Readonly<Record<string, readonly string[]>> = {
  'k8.audit': ['audit'],
  'k8.rejected': ['rejected'],
  'k8.note': ['team', 'notes'],
  'k8.home_op': ['team', 'homeOperations'],
};

interface K8Slice {
  readonly state: CollaborationState;
  readonly frameRow: Versioned<string>;
  readonly frameBody: string;
  readonly singletons: Map<'dreams' | 'providers' | 'switchExport' | 'switchImport', Versioned<string> | null>;
  readonly loaded: Map<string, Map<string, Versioned<string>>>;
  readonly listKeys: Map<string, string[]>;
  readonly touchedAreas: Set<string>;
}

function ensureContainer(root: Record<string, unknown>, path: readonly string[], isArray: boolean): Record<string, unknown> | unknown[] {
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

function readContainer(root: Record<string, unknown>, path: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const seg of path) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, seg)) return undefined;
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

function openK8Slice(tx: ReadRowTx): K8Slice {
  const metaLoaded = tx.loadRows([
    { area: AREA_META, key: 'frame' },
    { area: AREA_META, key: 'dreams' },
    { area: AREA_META, key: 'providers' },
    { area: AREA_META, key: 'switchExport' },
    { area: AREA_META, key: 'switchImport' },
  ]);
  const frameRow = metaLoaded.get(`${AREA_META}\0frame`);
  if (!frameRow) throw new Error('Missing K8 collaboration frame row');
  const root = JSON.parse(frameRow.value) as Record<string, unknown>;
  const singletons = new Map<'dreams' | 'providers' | 'switchExport' | 'switchImport', Versioned<string> | null>();
  for (const key of ['dreams', 'providers', 'switchExport', 'switchImport'] as const) {
    const row = metaLoaded.get(`${AREA_META}\0${key}`) ?? null;
    singletons.set(key, row);
    if (row !== null) root[key] = JSON.parse(row.value);
  }
  const state = stateOf({ collaboration: root as unknown as Json });
  return {
    state,
    frameRow,
    frameBody: frameRow.value,
    singletons,
    loaded: new Map(),
    listKeys: new Map(),
    touchedAreas: new Set(),
  };
}

function injectLoadedRow(slice: K8Slice, area: string, key: string, row: Versioned<string>): void {
  let areaLoaded = slice.loaded.get(area);
  if (!areaLoaded) slice.loaded.set(area, areaLoaded = new Map());
  if (areaLoaded.has(key)) return;
  areaLoaded.set(key, row);
  slice.touchedAreas.add(area);
  const mapPath = K8_MAP_TARGETS[area];
  if (mapPath) {
    const map = ensureContainer(slice.state as unknown as Record<string, unknown>, mapPath, false) as Record<string, unknown>;
    ownMap(map, key, JSON.parse(row.value));
    return;
  }
  const listPath = K8_LIST_TARGETS[area];
  if (listPath) {
    const list = ensureContainer(slice.state as unknown as Record<string, unknown>, listPath, true) as unknown[];
    let keys = slice.listKeys.get(area);
    if (!keys) slice.listKeys.set(area, keys = []);
    keys.push(key);
    list.push(JSON.parse(row.value));
  }
}

function loadSliceKeys(tx: ReadRowTx, slice: K8Slice, keys: readonly RowKey[]): void {
  const missing: RowKey[] = [];
  const seen = new Set<string>();
  for (const k of keys) {
    const composite = `${k.area}\0${k.key}`;
    if (seen.has(composite)) continue;
    seen.add(composite);
    if (slice.loaded.get(k.area)?.has(k.key)) continue;
    missing.push(k);
  }
  if (missing.length === 0) return;
  const rows = tx.loadRows(missing);
  for (const k of missing) {
    const row = rows.get(`${k.area}\0${k.key}`);
    if (row !== undefined) injectLoadedRow(slice, k.area, k.key, row);
  }
}

function loadSliceByPlace(
  tx: ReadRowTx,
  slice: K8Slice,
  area: string,
  index: string,
  group: string,
  limit = 10_000,
  reverse = false,
): string[] {
  const places = tx.places(area, index, group, { limit });
  if (places.length === 0) return [];
  if (reverse) places.reverse();
  const keys = places.map(p => ({ area, key: p.key }));
  loadSliceKeys(tx, slice, keys);
  return places.map(p => p.key);
}

/**
 * Restores chronological map insertion order for `turns`, `cards`, `questions`, and `mailbox.reports` in `slice.state`
 * when different indexes (e.g., `open` vs `by_thread_desc` vs `by_consumed_by`) loaded newer rows before older rows (`GK4B4-008`).
 */
function normalizeSliceChronology(tx: ReadRowTx, slice: K8Slice): void {
  const turnEntries = Object.entries(slice.state.turns);
  if (turnEntries.length > 1) {
    turnEntries.sort(([, a], [, b]) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    const ordered: Record<string, Turn> = {};
    for (const [key, turn] of turnEntries) ownMap(ordered, key, turn);
    slice.state.turns = ordered;
  }
  const ordinalOf = (turnId: string): number => slice.state.turns[turnId]?.ordinal ?? Number.MAX_SAFE_INTEGER;
  const cardEntries = Object.entries(slice.state.cards);
  if (cardEntries.length > 1) {
    cardEntries.sort(([, a], [, b]) => ordinalOf(a.turnId) - ordinalOf(b.turnId));
    const ordered: Record<string, Card> = {};
    for (const [key, card] of cardEntries) ownMap(ordered, key, card);
    slice.state.cards = ordered;
  }
  const questionEntries = Object.entries(slice.state.questions);
  if (questionEntries.length > 1) {
    questionEntries.sort(([, a], [, b]) => ordinalOf(a.turnId) - ordinalOf(b.turnId));
    const ordered: Record<string, Question> = {};
    for (const [key, q] of questionEntries) ownMap(ordered, key, q);
    slice.state.questions = ordered;
  }
  const reports = slice.state.mailbox?.reports;
  if (reports) {
    const reportEntries = Object.entries(reports);
    if (reportEntries.length > 1) {
      // GK4B5-003: per-key seek on `places_of_rows (tenant_id, area, key)` keeps report ordering O(loaded) independent of history size.
      const ordByKey = new Map<string, bigint>();
      const stmt = tx.db.prepare(
        `SELECT at FROM extension_places INDEXED BY places_of_rows
         WHERE tenant_id = ? AND area = 'k8.report' AND key = ? AND name = 'ord' AND grp = ''`,
      );
      stmt.setReadBigInts(true);
      for (const [key] of reportEntries) {
        const row = stmt.get(tx.tenant, key) as { at: bigint } | undefined;
        if (row !== undefined) ordByKey.set(key, row.at);
      }
      reportEntries.sort(([ka, ra], [kb, rb]) => {
        const oa = ordByKey.get(ka) ?? BigInt(ra.createdAt);
        const ob = ordByKey.get(kb) ?? BigInt(rb.createdAt);
        return oa < ob ? -1 : oa > ob ? 1 : ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      const ordered: NonNullable<CollaborationState['mailbox']>['reports'] = {};
      for (const [key, report] of reportEntries) ownMap(ordered, key, report);
      slice.state.mailbox!.reports = ordered;
    }
  }
}

function loadWholeSmallArea(tx: ReadRowTx, slice: K8Slice, area: string): void {
  for (const row of listAreaRows(tx, area)) {
    injectLoadedRow(slice, area, row.key, { revision: row.revision, value: row.body });
  }
}

function commitK8Slice(tx: HostRowTransaction, slice: K8Slice): void {
  const ordCache = new Map<string, bigint>();
  const rootCopy = JSON.parse(JSON.stringify(slice.state)) as Record<string, unknown>;

  // Persist every map area that was either loaded or populated during execution.
  for (const [area, path] of Object.entries(K8_MAP_TARGETS)) {
    const container = readContainer(rootCopy, path);
    const loadedMap = slice.loaded.get(area);
    const hasEntries = container !== undefined && typeof container === 'object' && container !== null
      && Object.keys(container as Record<string, unknown>).length > 0;
    if (!loadedMap && !hasEntries) continue;

    const currentMap = (container && typeof container === 'object' ? container : {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(currentMap)) {
      if (value === undefined) continue;
      const body = JSON.stringify(value);
      const prev = loadedMap?.get(key) ?? null;
      if (prev !== null && prev.value === body) continue;
      putK8Row(tx, area, key, prev, body, ordCache);
    }
    if (loadedMap) {
      for (const [key, prev] of loadedMap) {
        if (!Object.hasOwn(currentMap, key) || currentMap[key] === undefined) {
          putK8Row(tx, area, key, prev, null, ordCache);
        }
      }
    }
    // Keep empty container on the frame if the map exists in state (exact parity with botCollaborationRowCodec.write).
    if (container !== undefined) {
      const parent = path.length === 1 ? rootCopy : (readContainer(rootCopy, path.slice(0, -1)) as Record<string, unknown>);
      parent[path.at(-1)!] = {};
    }
  }

  // Persist list areas without overwriting unloaded historical indices!
  for (const [area, path] of Object.entries(K8_LIST_TARGETS)) {
    const container = readContainer(rootCopy, path);
    const loadedMap = slice.loaded.get(area);
    const keys = slice.listKeys.get(area) ?? [];
    const list = Array.isArray(container) ? container : [];
    if (!loadedMap && list.length === 0) continue;

    for (let i = 0; i < list.length; i++) {
      const body = JSON.stringify(list[i]);
      if (i < keys.length) {
        const key = keys[i]!;
        const prev = loadedMap?.get(key) ?? null;
        if (prev !== null && prev.value === body) continue;
        putK8Row(tx, area, key, prev, body, ordCache);
      } else {
        const ord = allocAreaOrd(tx, area, ordCache);
        const key = ord.toString();
        putK8Row(tx, area, key, null, body, ordCache, ord);
      }
    }
    // Handle deletions of previously loaded list slots (rare; e.g. compaction).
    for (let i = list.length; i < keys.length; i++) {
      const key = keys[i]!;
      const prev = loadedMap?.get(key) ?? null;
      if (prev !== null) putK8Row(tx, area, key, prev, null, ordCache);
    }
    if (container !== undefined) {
      const parent = path.length === 1 ? rootCopy : (readContainer(rootCopy, path.slice(0, -1)) as Record<string, unknown>);
      parent[path.at(-1)!] = [];
    }
  }

  // Persist optional singletons (`dreams`, `providers`, `switchExport`, `switchImport`).
  for (const key of ['dreams', 'providers', 'switchExport', 'switchImport'] as const) {
    const prev = slice.singletons.get(key) ?? null;
    if (Object.hasOwn(rootCopy, key) && rootCopy[key] !== undefined) {
      const body = JSON.stringify(rootCopy[key]);
      if (prev === null || prev.value !== body) {
        putK8Row(tx, AREA_META, key, prev, body, ordCache);
      }
      rootCopy[key] = {};
    } else if (prev !== null) {
      putK8Row(tx, AREA_META, key, prev, null, ordCache);
    }
  }

  const nextFrame = JSON.stringify(rootCopy);
  if (utf8ByteLength(nextFrame) > FRAME_MAX_BYTES) {
    throw new Error('K8 collaboration frame is too large: a state field has no row layout');
  }
  if (nextFrame !== slice.frameBody) {
    putK8Row(tx, AREA_META, 'frame', slice.frameRow, nextFrame, ordCache);
  }
}

/** O(1) check whether this ledger has been exported (`switchExport`), throwing `SwitchExportError` if so. */
export function refuseK8Exported(ledger: HostLedger): void {
  const row = ledger.readRows(tx => tx.loadRow(AREA_META, 'switchExport'));
  if (row !== null) {
    const stub = stateOf({});
    stub.switchExport = JSON.parse(row.value) as NonNullable<CollaborationState['switchExport']>;
    refuseExported(stub);
  }
}

/**
 * Bounded O(active) channel loader shared by SQLite sync, echo, and delivery-token cleanup (`GK4B3-008`, `GK4B5-001`, `GK4B6-001`).
 * Never scans the mixed `'open'` delivery index (which could be dominated by unrelated `unknown` rows):
 * loads push routes, staged deliveries, open dispositions, `has_reply`, root-indexed inbounds, and staged-route targets FIRST,
 * then loads complete per-inbound reservation facts via `'by_inbound'` for EVERY token-bearing inbound present in the final slice
 * before `cleanReplyTokens` evaluates token deletion.
 */
function loadK8ChannelActiveSlice(
  tx: ReadRowTx,
  slice: K8Slice,
  options: {
    readonly loadOpenDispositions?: boolean;
    readonly loadHasReply?: boolean;
    readonly loadStagedDeliveries?: boolean;
    readonly loadPushRoutes?: boolean;
    readonly roots?: readonly string[];
  },
): void {
  if (options.loadPushRoutes) {
    loadSliceByPlace(tx, slice, 'k8.push_route', 'active', '');
  }
  const extraKeys: RowKey[] = [];
  if (options.loadStagedDeliveries) {
    const stagedIds = loadSliceByPlace(tx, slice, 'k8.delivery', 'staged_all', '');
    for (const did of stagedIds) {
      const row = slice.state.channel?.deliveries[did];
      if (!row) continue;
      extraKeys.push({ area: 'k8.turn', key: row.turnId });
      if (row.route.kind === 'reply') {
        extraKeys.push({ area: 'k8.inbound', key: row.route.inboundId });
      } else {
        extraKeys.push({ area: 'k8.push_route', key: row.route.pushRouteId });
      }
    }
  }
  if (options.loadOpenDispositions) {
    loadSliceByPlace(tx, slice, 'k8.inbound', 'open_disposition', '');
  }
  if (options.loadHasReply) {
    loadSliceByPlace(tx, slice, 'k8.inbound', 'has_reply', '');
  }
  if (options.roots && options.roots.length > 0) {
    for (const root of new Set(options.roots)) {
      loadSliceByPlace(tx, slice, 'k8.inbound', 'by_root_desc', root, 4);
    }
  }
  if (extraKeys.length > 0) loadSliceKeys(tx, slice, extraKeys);
  if (options.loadHasReply) {
    for (const inbound of Object.values(slice.state.channel?.inbounds ?? {})) {
      if (!inbound.reply?.token) continue;
      loadSliceByPlace(tx, slice, 'k8.delivery', 'by_inbound', inbound.id);
    }
  }
  const rootKeys: RowKey[] = [];
  for (const inbound of Object.values(slice.state.channel?.inbounds ?? {})) {
    if (inbound.root !== undefined) {
      rootKeys.push(
        { area: 'k8.turn', key: inbound.root },
        { area: 'k8.batch', key: inbound.root },
      );
    }
  }
  if (rootKeys.length > 0) loadSliceKeys(tx, slice, rootKeys);
}

/** O(active rules) read of standing rules stored in `k8.rule` (`extension_places` index `'active'`). */
export function readK8StandingRules(ledger: HostLedger, owner: string): StoredStandingRule[] {
  return ledger.readRows(tx => {
    const places = tx.places('k8.rule', 'active', owner, { limit: 10_000 });
    if (places.length === 0) return [];
    const loaded = tx.loadRows(places.map(p => ({ area: 'k8.rule', key: p.key })));
    const rules: Record<string, StoredStandingRule> = {};
    for (const p of places) {
      const row = loaded.get(`k8.rule\0${p.key}`);
      if (row) rules[p.key] = JSON.parse(row.value) as StoredStandingRule;
    }
    return activeStandingRules({ standingRules: rules }, owner);
  });
}

/** O(1) point read of root budget spent (active or archived). */
export function readK8RootBudgetSpent(
  ledger: HostLedger,
  root: string,
  now: number,
): { durationMs: number; tokens: number; settledDurationMs: number; settledTokens: number } {
  return ledger.readRows(tx => {
    const live = parseJson<Budget>(tx.loadRow('k8.budget', root));
    if (live !== undefined) return rootBudgetSpent({ budgets: { [root]: live } }, root, now);
    const archived = tx.rows.get('budgets', root) as Budget | undefined;
    if (!archived) return { durationMs: 0, tokens: 0, settledDurationMs: 0, settledTokens: 0 };
    return rootBudgetSpent({ budgets: { [root]: archived } }, root, now);
  });
}

/** O(1) point update of a root's budget policy override. */
export function writeK8RootBudget(ledger: HostLedger, root: string, policy: RootBudgetPolicy | null): boolean {
  const next = policy === null ? undefined : rootBudgetOverride(policy);
  return ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    if (tx.rows.isRetired('root', root)) return false;
    loadSliceKeys(tx, slice, [{ area: 'k8.budget', key: root }]);
    const existing = slice.state.budgets[root];
    if (canonical(existing?.policy ?? null) === canonical(next ?? null)) {
      refuseExported(slice.state);
      return false;
    }
    if (next === undefined) {
      if (existing) delete existing.policy;
    } else {
      (slice.state.budgets[root] ??= newBudget()).policy = next;
    }
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
    return true;
  });
}

/** O(1) point read of an input command's root Turn id. */
export function readK8InputRoot(ledger: HostLedger, commandId: string): CommandRecord | undefined {
  return ledger.readRows(tx => {
    const live = parseJson<CommandRecord>(tx.loadRow('k8.command', commandId));
    if (live !== undefined) return live;
    return tx.rows.get('commands', commandId) as CommandRecord | undefined;
  });
}

/** O(1) point read of a device's topology record. */
export function readK8Topology(ledger: HostLedger, deviceId: string): DeviceTopology {
  return ledger.readRows(tx => {
    const row = parseJson<CollaborationState['topology'] extends infer T ? T extends Record<string, infer V> ? V : never : never>(
      tx.loadRow('k8.topology', deviceId),
    );
    return deviceTopology({ ...stateOf({}), topology: row ? { [deviceId]: row } : {} }, deviceId);
  });
}

/** O(1) point read of a Bot's resolved autonomy. */
export function readK8Autonomy(ledger: HostLedger, botId: string): Autonomy {
  return ledger.readRows(tx => {
    const bot = parseJson<CollaborationState['team']['bots'][string]>(tx.loadRow('k8.bot', botId));
    if (!bot) throw new Error('Bot not found');
    return autonomyOf(bot);
  });
}

/** O(open) read of ready thread cleanup intents. */
export function readK8ReadyThreadCleanups(ledger: HostLedger): ThreadCleanupIntent[] {
  return ledger.readRows(tx => {
    const places = tx.places('k8.thread_cleanup', 'open', '', { limit: 10_000 });
    if (places.length === 0) return [];
    const loaded = tx.loadRows(places.map(p => ({ area: 'k8.thread_cleanup', key: p.key })));
    const map: Record<string, ThreadCleanupIntent> = {};
    for (const p of places) {
      const row = loaded.get(`k8.thread_cleanup\0${p.key}`);
      if (row) map[p.key] = JSON.parse(row.value) as ThreadCleanupIntent;
    }
    return readyThreadCleanups({ threadCleanups: map });
  });
}

/** O(1) completion (deletion) of one thread cleanup intent. */
export function completeK8ThreadCleanup(ledger: HostLedger, cleanupId: string): boolean {
  return ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceKeys(tx, slice, [{ area: 'k8.thread_cleanup', key: cleanupId }]);
    const removed = completeThreadCleanup(slice.state, cleanupId);
    refuseExported(slice.state);
    if (removed) commitK8Slice(tx, slice);
    return removed;
  });
}

/** O(1) append of one audit entry into `k8.audit` without loading prior history. */
export function appendK8AuditRow(ledger: HostLedger, line: string): void {
  ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    slice.state.audit.push(line.slice(0, 1024));
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
  });
}

/** O(threads) read of threads without loading turns/cards/questions/intents. */
export function readK8Threads(ledger: HostLedger, botId?: string): Thread[] {
  return ledger.readRows(tx =>
    listAreaRows(tx, 'k8.thread')
      .map(r => JSON.parse(r.body) as Thread)
      .filter(thread => botId === undefined || thread.botId === botId),
  );
}

/** O(1) check whether the ledger holds a switchExport mark. */
export function isK8Exported(ledger: HostLedger): boolean {
  return ledger.readRows(tx => tx.loadRow(AREA_META, 'switchExport') !== null);
}

/** O(live runs) reaping of card AbortControllers without reading full state. */
export function reapK8CardRuns(ledger: HostLedger, runs: Map<string, AbortController>): void {
  if (runs.size === 0) return;
  const ids = [...runs.keys()];
  const cards = ledger.readRows(tx => tx.loadRows(ids.map(key => ({ area: 'k8.card', key }))));
  for (const id of ids) {
    const row = cards.get(`k8.card\0${id}`);
    const card = row ? (JSON.parse(row.value) as Card) : undefined;
    if (card && cardRunning(card)) continue;
    const controller = runs.get(id)!;
    runs.delete(id);
    if (!card || (card.runEnd && card.runEnd !== 'deadline')) {
      controller.abort(new Error('Connector run ended with no settle; external outcome is unknown'));
    }
  }
}

/** O(unknown) read of open unknown cards for `connector.find`. */
export function readK8UnknownCards(ledger: HostLedger): Card[] {
  return ledger.readRows(tx => {
    const places = tx.places('k8.card', 'unknown', '', { limit: 10_000 });
    if (places.length === 0) return [];
    const loaded = tx.loadRows(places.map(p => ({ area: 'k8.card', key: p.key })));
    const cards: Card[] = [];
    for (const p of places) {
      const row = loaded.get(`k8.card\0${p.key}`);
      if (!row) continue;
      const card = JSON.parse(row.value) as Card;
      if (card.outcome?.kind === 'unknown' && card.outcome.later.kind === 'open') cards.push(card);
    }
    return cards;
  });
}

/** O(1) commit of a late `connector.find` discovery for one unknown card (GK4B-009 / #657). */
export function recordK8CardLaterOutcome(
  ledger: HostLedger,
  cardId: string,
  learned: CardSettle,
  now: number,
): boolean {
  return ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceKeys(tx, slice, [{ area: 'k8.card', key: cardId }]);
    const live = slice.state.cards[cardId];
    const ok = recordCardLaterOutcome(live, learned, now);
    refuseExported(slice.state);
    if (ok && live) {
      tx.publishProjection(`card:${live.id}:learned`, json(live));
    }
    // Persist both learned outcomes AND 24h not_found_out closures (clearing `wake` and `unknown` place).
    if (live) commitK8Slice(tx, slice);
    return ok;
  });
}

/** O(pending cards) read of pending pre-staging cards. */
export function readK8PendingCards(ledger: HostLedger): PendingCard[] {
  return ledger.readRows(tx => {
    const places = tx.places('k8.pending_card', 'open', '', { limit: 10_000 });
    if (places.length === 0) return [];
    const loaded = tx.loadRows(places.map(p => ({ area: 'k8.pending_card', key: p.key })));
    const out: PendingCard[] = [];
    for (const p of places) {
      const row = loaded.get(`k8.pending_card\0${p.key}`);
      if (row) out.push(JSON.parse(row.value) as PendingCard);
    }
    return out;
  });
}

function loadOpenAsks(tx: ReadRowTx, slice: K8Slice): void {
  const openCardIds = loadSliceByPlace(tx, slice, 'k8.card', 'open', '');
  const openQuestionIds = loadSliceByPlace(tx, slice, 'k8.question', 'open', '');
  const openPendingCardIds = loadSliceByPlace(tx, slice, 'k8.pending_card', 'open', '');
  const extraTurns: RowKey[] = [];
  for (const cid of openCardIds) {
    const c = slice.state.cards[cid];
    if (c) extraTurns.push({ area: 'k8.turn', key: c.turnId });
  }
  for (const qid of openQuestionIds) {
    const q = slice.state.questions[qid];
    if (q) extraTurns.push({ area: 'k8.turn', key: q.turnId });
  }
  for (const pid of openPendingCardIds) {
    const p = slice.state.pendingCards?.[pid];
    if (p) extraTurns.push({ area: 'k8.turn', key: p.turnId });
  }
  loadSliceKeys(tx, slice, extraTurns);
}

function loadOpenBatchesForThread(tx: ReadRowTx, slice: K8Slice, threadId: string): void {
  const batchIds = loadSliceByPlace(tx, slice, 'k8.batch', 'open_by_thread', threadId);
  if (batchIds.length === 0) return;
  const extraKeys: RowKey[] = [];
  for (const bid of batchIds) {
    extraKeys.push({ area: 'k8.turn', key: bid }, { area: 'k8.budget', key: bid });
    for (const iid of slice.state.inputBatches?.[bid]?.inputIds ?? []) {
      extraKeys.push({ area: 'k8.input', key: iid });
    }
  }
  loadSliceKeys(tx, slice, extraKeys);
  // Boundary-sealing an open batch inserts a `user` Turn via `addBatchTurns` -> `insertTurn`,
  // which checks `queuedCount + openAskCountForThread >= 64`.
  loadSliceByPlace(tx, slice, 'k8.turn', 'open_by_thread', threadId);
  loadOpenAsks(tx, slice);
}

/** O(1) settle of a running card and single-commit `action_result` Turn creation (Correction #13). */
export function settleK8CardInRows(
  ledger: HostLedger,
  cardId: string,
  outcome: CardSettle,
  now: number,
): CardSettleResult {
  return ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceKeys(tx, slice, [{ area: 'k8.card', key: cardId }]);
    const card = slice.state.cards[cardId];
    if (card) {
      loadSliceKeys(tx, slice, [{ area: 'k8.turn', key: card.turnId }]);
      const origin = slice.state.turns[card.turnId];
      if (origin) {
        loadSliceKeys(tx, slice, [
          { area: 'k8.bot', key: origin.botId },
          { area: 'k8.thread', key: origin.threadId },
          { area: 'k8.budget', key: origin.root },
          { area: 'k8.turn', key: hash(['action_result', card.id]) },
        ]);
        loadOpenBatchesForThread(tx, slice, origin.threadId);
      }
    }
    const result = settleCardRun(card, outcome, now, slice.state, (key, value) => tx.publishProjection(key, value));
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
    return result;
  });
}

/** O(claimable) claim of due/restarted card runs enforcing full B-2 authorization (GK4B-007). */
export function claimK8CardRunsInRows(
  ledger: HostLedger,
  offer: CheckedOffer,
  now: number,
  live: (cardId: string) => boolean,
  confirmableForBot?: (botId: string, base: readonly ConfirmableSpec[]) => readonly ConfirmableSpec[],
  validation?: CardClaimValidationOptions,
): CardStart[] {
  const claimableIds = ledger.readRows(tx => tx.places('k8.card', 'claimable', '', { limit: 10_000 }).map(p => p.key));
  if (claimableIds.length === 0) return [];
  return ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    const ids = loadSliceByPlace(tx, slice, 'k8.card', 'claimable', '');
    const turnKeys: RowKey[] = [];
    for (const id of ids) {
      const card = slice.state.cards[id];
      if (card) turnKeys.push({ area: 'k8.turn', key: card.turnId }, { area: 'k8.turn', key: hash(['action_result', card.id]) });
    }
    loadSliceKeys(tx, slice, turnKeys);
    const entityKeys: RowKey[] = [];
    let needsRules = false;
    for (const id of ids) {
      const card = slice.state.cards[id];
      if (!card) continue;
      if (card.confirmedBy === 'rule') needsRules = true;
      const origin = slice.state.turns[card.turnId];
      if (origin) {
        entityKeys.push(
          { area: 'k8.bot', key: origin.botId },
          { area: 'k8.thread', key: origin.threadId },
          { area: 'k8.budget', key: origin.root },
        );
      }
    }
    loadSliceKeys(tx, slice, entityKeys);
    for (const id of ids) {
      const origin = slice.state.turns[slice.state.cards[id]?.turnId ?? ''];
      if (origin) loadOpenBatchesForThread(tx, slice, origin.threadId);
    }
    if (needsRules) {
      const ruleOwner = validation?.owner ?? 'owner';
      loadSliceByPlace(tx, slice, 'k8.rule', 'active', ruleOwner);
      if (ruleOwner !== 'owner') loadSliceByPlace(tx, slice, 'k8.rule', 'active', 'owner');
    }

    const starts: CardStart[] = [];
    const emit = (key: string, value: Json) => tx.publishProjection(key, value);
    const botOffers = new Map<string, CheckedOffer>();
    const specFor = (card: Card): ConfirmableSpec | undefined => {
      if (confirmableForBot) {
        const botId = slice.state.turns[card.turnId]?.botId;
        if (botId !== undefined) {
          let botOffer = botOffers.get(botId);
          if (botOffer === undefined) {
            botOffer = outcomeOffer({
              ...(offer.actions ? { actions: offer.actions } : {}),
              ...(offer.timeZones ? { timeZones: offer.timeZones } : {}),
              confirmable: confirmableForBot(botId, offer.confirmable ?? []),
            });
            botOffers.set(botId, botOffer);
          }
          return confirmableSpecOf(botOffer, card.action.action);
        }
      }
      return confirmableSpecOf(offer, card.action.action);
    };

    for (const id of ids) {
      const card = slice.state.cards[id];
      if (!card) continue;
      if (cardRunning(card) && !live(card.id)) endCardRun(card, 'restart', now, slice.state, emit);
      expireCard(card, now, slice.state, emit);
      if (!cardCallDue(card)) continue;
      const check = validateCardClaim(slice.state, card, specFor(card), now, validation);
      if (!check.ok) {
        settleCardCall(card, { error: new Error(check.error) });
        card.outcome = { kind: 'not_run', reason: check.reason, error: check.error };
        recordCardResultTurn(slice.state, card, emit);
        continue;
      }
      startCardRun(card, now, check.runDeadlineMs);
      starts.push({ id: card.id, action: card.action.action, draft: card.action.draft, deadlineAt: card.run!.deadlineAt });
    }
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
    return starts;
  });
}

const O1_COMMAND_KINDS = new Set<Command['kind']>([
  'mark_thread_viewed',
  'rename_thread',
  'reopen_thread',
  'allow_rule',
  'revoke_rule',
  'set_autonomy',
  'clear_context',
  'decide',
  'answer',
  'cancel_card',
  'input',
  'receive',
  'enable_push_route',
  'revoke_push_route',
  'resend_delivery',
]);

/**
 * Executes hot owner commands strictly in O(1)/O(open) rows via `HostLedger.rowTransaction`,
 * running the exact single-source-of-truth `commitCommand` + `refuseRetired` + switch guards.
 */
export function tryCommitK8RowCommand(
  ledger: HostLedger,
  request: CommitRequest<Command>,
  portsFactory: (state: CollaborationState, publish: (id: string, value: Json) => void) => CommandPorts,
): { readonly handled: true; readonly result: CommitResult } | { readonly handled: false } {
  if (!usesK8RowStore(ledger) || !O1_COMMAND_KINDS.has(request.command.kind)) {
    return { handled: false };
  }
  const command = request.command;
  const result = ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);

    if (!isKeyless(command)) {
      loadSliceKeys(tx, slice, [{ area: 'k8.command', key: request.commandId }]);
    }

    const loadBotAndDevice = (botId: string) => {
      loadSliceKeys(tx, slice, [{ area: 'k8.bot', key: botId }]);
      const deviceId = slice.state.team.bots[botId]?.execution.deviceId;
      if (deviceId) loadSliceKeys(tx, slice, [{ area: 'k8.topology', key: deviceId }]);
    };

    const loadThreadStatusContext = (threadId: string, viewedTurnId?: string) => {
      loadSliceKeys(tx, slice, [
        { area: 'k8.thread', key: threadId },
        { area: 'k8.thread_view', key: threadId },
        ...(viewedTurnId ? [{ area: 'k8.turn', key: viewedTurnId }] : []),
      ]);
      const thread = slice.state.threads[threadId];
      if (!thread) return;
      loadBotAndDevice(thread.botId);
      if (thread.last?.turnId) {
        loadSliceKeys(tx, slice, [{ area: 'k8.turn', key: thread.last.turnId }]);
      } else if (thread.lastTurnOrdinal > 0) {
        loadSliceByPlace(tx, slice, 'k8.turn', 'by_thread_desc', threadId, 1);
      }
      loadSliceByPlace(tx, slice, 'k8.turn', 'open_by_thread', threadId);
      loadSliceByPlace(tx, slice, 'k8.batch', 'open_by_thread', threadId);
      loadOpenAsks(tx, slice);
    };

    switch (command.kind) {
      case 'mark_thread_viewed':
        loadThreadStatusContext(command.threadId, command.turnId);
        break;
      case 'rename_thread':
      case 'reopen_thread': {
        loadSliceKeys(tx, slice, [{ area: 'k8.thread', key: command.threadId }]);
        const thread = slice.state.threads[command.threadId];
        if (thread) loadBotAndDevice(thread.botId);
        break;
      }
      case 'clear_context': {
        loadSliceKeys(tx, slice, [{ area: 'k8.thread', key: command.threadId }]);
        const thread = slice.state.threads[command.threadId];
        if (thread) {
          loadBotAndDevice(thread.botId);
          loadSliceByPlace(tx, slice, 'k8.turn', 'open_by_thread', command.threadId);
        }
        break;
      }
      case 'set_autonomy':
        loadBotAndDevice(command.botId);
        break;
      case 'allow_rule': {
        const digest = command.actionDigest === undefined ? hash(['action-contract', command.action]) : command.actionDigest;
        if (isValidActionDigest(digest) && (command.target === undefined || isValidStandingRuleTarget(command.target))) {
          const ruleId = standingRuleKey(
            command.owner,
            command.scope,
            command.action,
            digest,
            command.target,
          );
          loadSliceKeys(tx, slice, [{ area: 'k8.rule', key: ruleId }]);
        }
        break;
      }
      case 'revoke_rule':
        loadSliceKeys(tx, slice, [{ area: 'k8.rule', key: command.ruleId }]);
        break;
      case 'decide':
      case 'cancel_card': {
        loadSliceKeys(tx, slice, [{ area: 'k8.card', key: command.cardId }]);
        const card = slice.state.cards[command.cardId];
        if (card) {
          loadSliceKeys(tx, slice, [
            { area: 'k8.turn', key: card.turnId },
            { area: 'k8.turn', key: hash(['action_result', card.id]) },
          ]);
          const origin = slice.state.turns[card.turnId];
          if (origin) {
            loadBotAndDevice(origin.botId);
            loadSliceKeys(tx, slice, [
              { area: 'k8.thread', key: origin.threadId },
              { area: 'k8.budget', key: origin.root },
            ]);
            loadOpenBatchesForThread(tx, slice, origin.threadId);
            if (command.kind === 'decide' && command.decision === 'confirmed'
              && isValidActionDigest(card.actionDigest)
              && isValidStandingRuleTarget(card.target)) {
              const ruleOwner = command.owner ?? 'owner';
              if (card.action.action === 'propose_rule') {
                const draft = card.action.draft as { action?: string };
                if (typeof draft.action === 'string' && draft.action.length > 0) {
                  const rid = standingRuleKey(
                    ruleOwner,
                    { scope: 'bot', botId: origin.botId },
                    draft.action,
                    card.actionDigest,
                    card.target,
                  );
                  loadSliceKeys(tx, slice, [{ area: 'k8.rule', key: rid }]);
                }
              } else if (command.always) {
                const rid = standingRuleKey(
                  ruleOwner,
                  { scope: 'bot', botId: origin.botId },
                  card.action.action,
                  card.actionDigest,
                  card.target,
                );
                loadSliceKeys(tx, slice, [{ area: 'k8.rule', key: rid }]);
              }
            }
          }
        }
        break;
      }
      case 'answer': {
        loadSliceKeys(tx, slice, [{ area: 'k8.question', key: command.questionId }]);
        const q = slice.state.questions[command.questionId];
        if (q) {
          const answerTurnId = hash(['answer', q.id]);
          loadSliceKeys(tx, slice, [
            { area: 'k8.turn', key: q.turnId },
            { area: 'k8.turn', key: answerTurnId },
            { area: 'k8.budget', key: answerTurnId },
          ]);
          const origin = slice.state.turns[q.turnId];
          if (origin) {
            loadBotAndDevice(origin.botId);
            loadSliceKeys(tx, slice, [
              { area: 'k8.thread', key: origin.threadId },
              { area: 'k8.budget', key: origin.root },
            ]);
            loadOpenBatchesForThread(tx, slice, origin.threadId);
            loadSliceByPlace(tx, slice, 'k8.turn', 'open_by_thread', origin.threadId);
          }
        }
        break;
      }
      case 'input': {
        const inputId = hash(['user', command.threadId, command.key]);
        loadSliceKeys(tx, slice, [
          { area: 'k8.thread', key: command.threadId },
          { area: 'k8.turn', key: inputId },
          { area: 'k8.input', key: inputId },
          { area: 'k8.budget', key: inputId },
        ]);
        const thread = slice.state.threads[command.threadId];
        if (thread) {
          loadBotAndDevice(thread.botId);
          loadSliceByPlace(tx, slice, 'k8.turn', 'open_by_thread', command.threadId);
          loadOpenBatchesForThread(tx, slice, command.threadId);
          // Settled #1 & #6 (Correction #20): 64-slot queue check counts open asks on this thread.
          loadOpenAsks(tx, slice);
        }
        break;
      }
      case 'receive': {
        const threadId = mainThreadId(command.botId);
        const inputId = hash(['user', threadId, command.key]);
        loadBotAndDevice(command.botId);
        loadSliceKeys(tx, slice, [
          { area: 'k8.thread', key: threadId },
          { area: 'k8.turn', key: inputId },
          { area: 'k8.input', key: inputId },
          { area: 'k8.budget', key: inputId },
          { area: 'k8.inbound', key: command.key },
        ]);
        loadSliceByPlace(tx, slice, 'k8.turn', 'open_by_thread', threadId);
        loadOpenBatchesForThread(tx, slice, threadId);
        loadOpenAsks(tx, slice);
        break;
      }
      case 'enable_push_route': {
        if (typeof command.conversation.id === 'string' && command.conversation.id.trim()) {
          loadBotAndDevice(command.conversation.id);
        }
        loadSliceByPlace(tx, slice, 'k8.push_route', 'active', '');
        loadSliceByPlace(tx, slice, 'k8.delivery', 'pending', '');
        break;
      }
      case 'revoke_push_route': {
        loadSliceKeys(tx, slice, [{ area: 'k8.push_route', key: command.routeId }]);
        loadSliceByPlace(tx, slice, 'k8.delivery', 'pending', '');
        break;
      }
      case 'resend_delivery': {
        loadSliceKeys(tx, slice, [{ area: 'k8.delivery', key: command.deliveryId }]);
        loadSliceByPlace(tx, slice, 'k8.delivery', 'by_resend_of', command.deliveryId);
        loadSliceByPlace(tx, slice, 'k8.push_route', 'active', '');
        const old = slice.state.channel?.deliveries[command.deliveryId];
        if (old) {
          if (old.route.kind === 'reply') {
            loadSliceKeys(tx, slice, [{ area: 'k8.inbound', key: old.route.inboundId }]);
          } else {
            loadSliceKeys(tx, slice, [{ area: 'k8.push_route', key: old.route.pushRouteId }]);
          }
        }
        break;
      }
      default:
        break;
    }

    const publish = (id: string, value: Json) => tx.publishProjection(id, value);
    let admitted: AdmittedIds | undefined;
    const commitResult = commitCommand(
      slice.state,
      request,
      {
        scope: ledger.tenant,
        recordCallbacks: false,
        archived: id => tx.rows.get('commands', id) as CommandRecord | undefined,
        admitted: ids => { admitted = ids; },
      },
      portsFactory(slice.state, publish),
    );
    refuseRetired(admitted, (namespace, id) => tx.rows.isRetired(namespace, id));
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
    return commitResult;
  });
  return { handled: true, result };
}

/**
 * O(open) next timer delay computation replacing `ledger.snapshot()` in `armTimer()`.
 * Reads ONLY open batches, open/unknown cards, open questions, open reports, open threads
 * (plus each open thread's `last` turn & view), open turns, open deliveries, pending homes,
 * open intents, routines, and outbox rows — ZERO scan of settled history!
 */
export function computeNextTimerDelayMsFromRows(ctx: HostSyncContext): number | undefined {
  const k4 = ctx.ledger.k4OpenSnapshot();
  let unexamined = false;
  const state = ctx.ledger.readRows(tx => {
    const slice = openK8Slice(tx);
    if (slice.state.switchExport) return slice.state;
    loadWholeSmallArea(tx, slice, 'k8.bot');
    loadWholeSmallArea(tx, slice, 'k8.topology');
    loadSliceByPlace(tx, slice, 'k8.batch', 'open', '');
    const openCards = loadSliceByPlace(tx, slice, 'k8.card', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.card', 'unknown', '');
    const openPendingCards = loadSliceByPlace(tx, slice, 'k8.pending_card', 'open', '');
    const openQuestions = loadSliceByPlace(tx, slice, 'k8.question', 'open', '');
    const openReports = loadSliceByPlace(tx, slice, 'k8.report', 'open', '');
    const openThreads = loadSliceByPlace(tx, slice, 'k8.thread', 'open', '');
    const openTurns = loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    // Unknown rows start at zero and move past zero on an inconclusive readback.
    // Only unexamined rows need another automatic pass, never an unsupported port.
    if (ctx.options.channel?.port.readback) {
      unexamined = tx.places('k8.delivery', 'unknown', '', { limit: 1 })[0]?.at === 0n;
    }
    loadSliceByPlace(tx, slice, 'k8.delivery', 'pending', '', 1);
    loadSliceByPlace(tx, slice, 'k8.inbound', 'has_reply', '', 1);
    loadSliceByPlace(tx, slice, 'k8.home_op', 'pending_all', '');
    for (const bot of Object.values(slice.state.team.bots)) {
      if (bot.readyRevision !== bot.revision) {
        loadSliceByPlace(tx, slice, 'k8.home_op', 'failed_rev', `${bot.id}:${bot.revision}`);
      }
    }

    const extraKeys: RowKey[] = [];
    for (const tid of openThreads) {
      extraKeys.push({ area: 'k8.thread_view', key: tid });
      const th = slice.state.threads[tid];
      if (th?.last?.turnId) extraKeys.push({ area: 'k8.turn', key: th.last.turnId });
      else if (th && th.lastTurnOrdinal > 0) loadSliceByPlace(tx, slice, 'k8.turn', 'by_thread_desc', tid, 1);
    }
    for (const cid of openCards) {
      const c = slice.state.cards[cid];
      if (c) extraKeys.push({ area: 'k8.turn', key: c.turnId });
    }
    for (const pid of openPendingCards) {
      const p = slice.state.pendingCards?.[pid];
      if (p) extraKeys.push({ area: 'k8.turn', key: p.turnId });
    }
    for (const qid of openQuestions) {
      const q = slice.state.questions[qid];
      if (q) extraKeys.push({ area: 'k8.turn', key: q.turnId });
    }
    loadSliceKeys(tx, slice, extraKeys);

    const budgetKeys: RowKey[] = [];
    for (const turnId of openTurns) {
      const t = slice.state.turns[turnId];
      if (t) budgetKeys.push({ area: 'k8.budget', key: t.root });
    }
    for (const qid of openQuestions) {
      const t = slice.state.turns[slice.state.questions[qid]?.turnId ?? ''];
      if (t) budgetKeys.push({ area: 'k8.budget', key: t.root });
    }
    for (const rid of openReports) {
      const r = slice.state.mailbox?.reports[rid];
      if (r) budgetKeys.push({ area: 'k8.budget', key: r.root });
    }
    loadSliceKeys(tx, slice, budgetKeys);
    return slice.state;
  });

  if (state.switchExport) return undefined;
  if (unexamined) return 1;
  k4.application = { collaboration: state as unknown as Json };
  const routines = botRoutines(Object.values(k4.routines));
  const statusOfThread = (thread: Thread) => threadStatus(thread, threadFacts(k4, thread.id, ctx.owner.id, routines));
  const canDispatch = (botId: string, root: string) =>
    !inactive(state.team.bots[botId]) && botDeviceRefusal(state, botId) === undefined
    && !rootBudgetExhausted(state, root, ctx.rootBudget(), ctx.now());
  const due = [
    ...(ctx.options.channel ? Object.values(state.channel?.deliveries ?? {}).filter(row => row.state === 'pending').map(row => row.nextAttemptAt ?? ctx.now()) : []),
    ...Object.values(state.channel?.inbounds ?? {}).filter(row => row.reply?.token).map(row => row.reply!.expiresAt),
    ...collaborationDue(state, statusOfThread, canDispatch),
    ...quotaDue(state, ctx.now()),
    ...(ctx.server.tasks.get && Object.values(k4.intents).some(intent =>
      intent.phase === 'inflight' && intent.execution.payload.homeAccess === 'memory-reader' && turnForIntent(state.turns, intent.key) !== undefined) ? [ctx.now() + 1000] : []),
    ...state.team.homeOperations.filter(op => op.status === 'pending' && (homeSent(op) || !deviceRefusal(state, op.request.deviceId)))
      .map(op => Math.max(ctx.now() + 1000, op.retryAt ?? 0)),
    ...(ctx.unread.size ? [ctx.now() + 1000] : []),
  ];
  if (due.length === 0) return undefined;
  return Math.max(1, Math.min(60_000, Math.min(...due) - ctx.now()));
}

/** O(1) check whether any pending home operation exists in `k8.home_op`. */
export function hasPendingK8Homes(ledger: HostLedger): boolean {
  return ledger.readRows(tx => tx.places('k8.home_op', 'pending_all', '', { limit: 1 }).length > 0);
}

/** O(open) fixed-point continuation check for `runHostPass` without scanning settled history. */
export function hasMoreHostPassWorkFromRows(
  ctx: HostSyncContext,
  mayFreeze: (s: LedgerState, state: CollaborationState, turn: Turn) => boolean,
): boolean {
  const k4 = ctx.ledger.k4OpenSnapshot();
  if (Object.values(k4.intents).some(intent => intent.phase === 'queued' && intent.cancelReason && !intent.conclusion)) {
    return true;
  }
  const openTurnsCount = ctx.ledger.readRows(tx => tx.places('k8.turn', 'open', '', { limit: 1 }).length);
  if (openTurnsCount === 0) return false;
  const state = ctx.ledger.readRows(tx => {
    const slice = openK8Slice(tx);
    loadWholeSmallArea(tx, slice, 'k8.bot');
    loadWholeSmallArea(tx, slice, 'k8.topology');
    loadSliceByPlace(tx, slice, 'k8.home_op', 'pending_all', '');
    for (const bot of Object.values(slice.state.team.bots)) {
      if (bot.readyRevision !== bot.revision) {
        loadSliceByPlace(tx, slice, 'k8.home_op', 'failed_rev', `${bot.id}:${bot.revision}`);
      }
    }
    const openTurnIds = loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    const threadKeys: RowKey[] = [];
    for (const id of openTurnIds) {
      const t = slice.state.turns[id];
      if (t) threadKeys.push({ area: 'k8.thread', key: t.threadId });
    }
    loadSliceKeys(tx, slice, threadKeys);
    return slice.state;
  });
  k4.application = { collaboration: state as unknown as Json };
  return Object.values(state.turns).some(turn => {
    if (turn.status === 'blocked' || turn.conclusion || turn.held || turn.status === 'failed' || ctx.unread.has(turn.id)) return false;
    const bot = state.team.bots[turn.botId];
    if (!bot || inactive(bot) || bot.readyRevision !== bot.revision) return false;
    const intentKey = turnIntentKey(turn);
    if (k4.intents[hash(intentKey)] || ctx.ledger.getIntent(hash(intentKey))) return false;
    return mayFreeze(k4, state, turn);
  });
}

/**
 * O(open) work probe for `runHostPass`: returns `false` immediately when the Host is completely quiet
 * (zero open turns/intents/batches/cards/questions/reports/homes/deliveries/cleanups/dreams/due auto-closes),
 * avoiding any full-ledger snapshot or transaction on quiet commands like `allowRule`/`revokeRule`/`markThreadViewed`.
 */
export function hasOpenHostWorkFromRows(
  ctx: HostSyncContext,
  intentFailuresSize: number,
  pendingTurnCancelsSize: number,
  liveRunsSize: number,
): { readonly exported: boolean; readonly hasWork: boolean } {
  const k4 = ctx.ledger.k4OpenSnapshot();
  const hasK4Work = Object.keys(k4.intents).length > 0
    || Object.keys(k4.outbox).length > 0
    || Object.keys(k4.occurrences).length > 0
    || k4.scanWake !== null
    || Object.values(k4.routines).some(r => r.status === 'schedule_retrying' || r.pending !== undefined);

  return ctx.ledger.readRows(tx => {
    if (tx.loadRow(AREA_META, 'switchExport') !== null) {
      return { exported: true, hasWork: false };
    }
    if (hasK4Work || intentFailuresSize > 0 || pendingTurnCancelsSize > 0 || liveRunsSize > 0 || ctx.unread.size > 0) {
      return { exported: false, hasWork: true };
    }
    if (
      tx.places('k8.turn', 'open', '', { limit: 1 }).length > 0
      || tx.places('k8.batch', 'open', '', { limit: 1 }).length > 0
      || tx.places('k8.batch', 'unprojected', '', { limit: 1 }).length > 0
      || tx.places('k8.inbound', 'open_disposition', '', { limit: 1 }).length > 0
      || tx.places('k8.inbound', 'has_reply', '', { limit: 1 }).length > 0
      || tx.places('k8.card', 'open', '', { limit: 1 }).length > 0
      || tx.places('k8.card', 'claimable', '', { limit: 1 }).length > 0
      || tx.places('k8.card', 'unknown', '', { limit: 1 }).length > 0
      || tx.places('k8.pending_card', 'open', '', { limit: 1 }).length > 0
      || tx.places('k8.question', 'open', '', { limit: 1 }).length > 0
      || tx.places('k8.report', 'open', '', { limit: 1 }).length > 0
      || tx.places('k8.home_op', 'pending_all', '', { limit: 1 }).length > 0
      || tx.places('k8.delivery', 'pending', '', { limit: 1 }).length > 0
      || tx.places('k8.delivery', 'staged_all', '', { limit: 1 }).length > 0
      || tx.places('k8.delivery', 'sending', '', { limit: 1 }).length > 0
      || (ctx.options.channel?.port.readback !== undefined && tx.places('k8.delivery', 'unknown', '', { limit: 1 }).length > 0)
      || tx.places('k8.thread_cleanup', 'open', '', { limit: 1 }).length > 0
      || tx.places('k8.host_intent', 'open', '', { limit: 1 }).length > 0
    ) {
      return { exported: false, hasWork: true };
    }
    const dreamsRow = tx.loadRow(AREA_META, 'dreams');
    if (dreamsRow !== null || ctx.dreaming !== undefined) {
      return { exported: false, hasWork: true };
    }
    if (ctx.options.runtime?.accountUsage) {
      const slice = openK8Slice(tx);
      loadWholeSmallArea(tx, slice, 'k8.bot');
      loadWholeSmallArea(tx, slice, 'k8.topology');
      if ([...dueQuotaReads(slice.state, ctx.models(), ctx.options.runtime, ctx.now())].length > 0) {
        return { exported: false, hasWork: true };
      }
    }
    // Check if any open non-main thread is due for 7-day idle auto-close.
    const openThreadIds = tx.places('k8.thread', 'open', '', { limit: 10_000 }).map(p => p.key);
    if (openThreadIds.length > 0) {
      const slice = openK8Slice(tx);
      loadSliceKeys(tx, slice, openThreadIds.flatMap(id => [
        { area: 'k8.thread', key: id },
        { area: 'k8.thread_view', key: id },
      ]));
      const now = ctx.now();
      const nonMain = openThreadIds
        .map(id => slice.state.threads[id])
        .filter((th): th is Thread => th !== undefined && th.origin !== 'main' && th.origin !== 'routine' && th.review?.kind !== 'park');
      if (nonMain.length > 0) {
        const lastKeys: RowKey[] = [];
        for (const th of nonMain) {
          if (th.last?.turnId) lastKeys.push({ area: 'k8.turn', key: th.last.turnId });
          else if (th.lastTurnOrdinal > 0) loadSliceByPlace(tx, slice, 'k8.turn', 'by_thread_desc', th.id, 1);
        }
        loadSliceKeys(tx, slice, lastKeys);
        const dueTimes = collaborationDue(slice.state);
        if (dueTimes.some(at => at <= now)) {
          return { exported: false, hasWork: true };
        }
      }
    }
    return { exported: false, hasWork: false };
  });
}

/** O(1) device refusal check when `HostExecutionCore` supplies an open K4 state without `application.collaboration`. */
export function deviceRefusalFromRows(
  ledger: HostLedger,
  deviceId: string,
  activeTx?: ReadRowTx,
): ReturnType<typeof deviceRefusal> {
  const run = (tx: ReadRowTx) => {
    const row = parseJson<CollaborationState['topology'] extends infer T ? T extends Record<string, infer V> ? V : never : never>(
      tx.loadRow('k8.topology', deviceId),
    );
    return deviceRefusal({ ...stateOf({}), topology: row ? { [deviceId]: row } : {} }, deviceId);
  };
  return activeTx ? run(activeTx) : ledger.readRows(run);
}

/** O(open) `admitsThreadSubmit` when `HostExecutionCore` supplies an open K4 state without `application.collaboration`. */
export function admitsThreadSubmitFromRows(
  ledger: HostLedger,
  intent: Intent,
  k4State: LedgerState,
  activeTx?: ReadRowTx,
): boolean {
  const baseKey = intent.key.replace(/:fresh(?::account-\d+)?$|:account-\d+$/, '');
  const run = (tx: ReadRowTx) => {
    const targetRow = parseJson<Turn>(tx.loadRow('k8.turn', baseKey)) ?? parseJson<Turn>(tx.loadRow('k8.turn', intent.key));
    if (!targetRow?.threadId) return true;
    const openIds = tx.places('k8.turn', 'open_by_thread', targetRow.threadId, { limit: 1_000 }).map(p => p.key);
    if (openIds.length === 0) return true;
    const loaded = tx.loadRows(openIds.map(key => ({ area: 'k8.turn', key })));
    for (const id of openIds) {
      const row = loaded.get(`k8.turn\0${id}`);
      if (!row) continue;
      const prev = JSON.parse(row.value) as Turn;
      if (prev.conclusion) continue;
      const prevIntentKey = turnIntentKey(prev);
      const prevIntentId = hash(prevIntentKey);
      const prevIntent = k4State.intents[prevIntentId] ?? parseJson<Intent>(tx.loadRow('k4.intent', prevIntentId));
      if (prevIntent?.conclusion !== undefined) return false;
    }
    return true;
  };
  return activeTx ? run(activeTx) : ledger.readRows(run);
}

/** O(open) `admitsDeviceSlot` when `HostExecutionCore` supplies an open K4 state without `application.collaboration`. */
export function admitsDeviceSlotFromRows(
  ledger: HostLedger,
  intent: Intent,
  k4State: LedgerState,
  deviceConcurrency: number,
  activeTx?: ReadRowTx,
): boolean {
  const openIntents = Object.values(k4State.intents);
  const keys = new Set<string>([intent.key, ...openIntents.map(r => r.key)]);
  const run = (tx: ReadRowTx) => {
    const slice = openK8Slice(tx);
    const turnKeys: RowKey[] = [];
    for (const k of keys) {
      const base = k.replace(/:fresh(?::account-\d+)?$|:account-\d+$/, '');
      turnKeys.push({ area: 'k8.turn', key: k });
      if (base !== k) turnKeys.push({ area: 'k8.turn', key: base });
    }
    loadSliceKeys(tx, slice, turnKeys);
    const threadKeys: RowKey[] = [];
    for (const t of Object.values(slice.state.turns)) {
      if (t.threadId) threadKeys.push({ area: 'k8.thread', key: t.threadId });
    }
    loadSliceKeys(tx, slice, threadKeys);
    return slice.state;
  };
  const collaboration = activeTx ? run(activeTx) : ledger.readRows(run);
  const rows = openIntents.map(row => dispatchRow(k4State, collaboration, row));
  return admitDeviceSlot(dispatchRow(k4State, collaboration, intent), rows, deviceConcurrency);
}

/**
 * O(open + contextWindow) bounded sync transaction for `BotCollaboration`:
 * runs the exact `syncCollaborationLedger` on ONLY open entities + the bounded `contextTurnLimit`
 * recent turns of threads with an open Turn, persisting only modified K4 and K8 rows.
 */
export function syncCollaborationFromRows(
  ctx: HostSyncContext,
  runSync: (s: LedgerState, rows: HostRowTransaction['rows'], injected?: InjectedHistory) => boolean,
  injected?: InjectedHistory,
): { readonly handled: true; readonly value: boolean } | { readonly handled: false } {
  // Dreaming (opt-in, default OFF) keeps its existing full-state path. IM channel uses bounded indexed slices (`GK4B3-008`).
  if (!usesK8RowStore(ctx.ledger) || ctx.dreaming !== undefined) {
    return { handled: false };
  }
  // Collect open Turn + active report + active channel intent IDs (so k4OpenTransaction loads their intents & terminal executions too!).
  const extraIntentIds = ctx.ledger.readRows(tx => {
    const openTurnIds = tx.places('k8.turn', 'open', '', { limit: 10_000 }).map(p => p.key);
    const hostIntentIds = tx.places('k8.host_intent', 'open', '', { limit: 10_000 }).map(p => p.key);
    const openReportIds = tx.places('k8.report', 'open', '', { limit: 10_000 }).map(p => p.key);
    const openThreadIds = tx.places('k8.thread', 'open', '', { limit: 10_000 }).map(p => p.key);
    const untoldThreadIds = tx.places('k8.thread', 'untold', '', { limit: 10_000 }).map(p => p.key);
    const openDispInboundIds = tx.places('k8.inbound', 'open_disposition', '', { limit: 10_000 }).map(p => p.key);
    const hasReplyInboundIds = tx.places('k8.inbound', 'has_reply', '', { limit: 10_000 }).map(p => p.key);
    const stagedDeliveryIds = tx.places('k8.delivery', 'staged_all', '', { limit: 10_000 }).map(p => p.key);
    const inspectThreadIds = [...new Set([...openThreadIds, ...untoldThreadIds])];
    const reportIds = new Set<string>(openReportIds);
    for (const tid of openThreadIds) {
      for (const p of tx.places('k8.report', 'by_thread_desc', tid, { limit: 1 })) {
        reportIds.add(p.key);
      }
    }
    // GK4B3-006: load every report already consumed by an open undispatched `thread_report` Turn so terminal text & payload stay complete on merge!
    for (const tid of openTurnIds) {
      for (const p of tx.places('k8.report', 'by_consumed_by', tid, { limit: 10_000 })) {
        reportIds.add(p.key);
      }
    }
    const ids = new Set<string>(hostIntentIds.map(k => hash(k)));
    const turnIdsToInspect = new Set<string>(openTurnIds);
    const stagedInboundIds: string[] = [];
    if (stagedDeliveryIds.length > 0) {
      const loadedDeliveries = tx.loadRows(stagedDeliveryIds.map(key => ({ area: 'k8.delivery', key })));
      for (const did of stagedDeliveryIds) {
        const row = loadedDeliveries.get(`k8.delivery\0${did}`);
        if (!row) continue;
        const delivery = JSON.parse(row.value) as { turnId?: string; route?: { kind?: string; inboundId?: string } };
        if (delivery.turnId) turnIdsToInspect.add(delivery.turnId);
        if (delivery.route?.kind === 'reply' && delivery.route.inboundId) stagedInboundIds.push(delivery.route.inboundId);
      }
    }
    const activeInboundIds = [...new Set([...openDispInboundIds, ...hasReplyInboundIds, ...stagedInboundIds])];
    if (activeInboundIds.length > 0) {
      const loadedInbounds = tx.loadRows(activeInboundIds.map(key => ({ area: 'k8.inbound', key })));
      for (const iid of activeInboundIds) {
        const row = loadedInbounds.get(`k8.inbound\0${iid}`);
        if (!row) continue;
        const inbound = JSON.parse(row.value) as { root?: string };
        if (inbound.root) turnIdsToInspect.add(inbound.root);
      }
    }
    if (inspectThreadIds.length > 0) {
      const loadedThreads = tx.loadRows(inspectThreadIds.map(key => ({ area: 'k8.thread', key })));
      for (const tid of inspectThreadIds) {
        const row = loadedThreads.get(`k8.thread\0${tid}`);
        if (!row) continue;
        const thread = JSON.parse(row.value) as Thread;
        if (thread.untold) {
          for (const turnIds of Object.values(thread.untold)) {
            for (const turnId of turnIds) turnIdsToInspect.add(turnId);
          }
        }
      }
    }
    if (reportIds.size > 0) {
      const loadedReports = tx.loadRows([...reportIds].map(key => ({ area: 'k8.report', key })));
      for (const rid of reportIds) {
        const row = loadedReports.get(`k8.report\0${rid}`);
        if (!row) continue;
        const report = JSON.parse(row.value) as { turnId?: string };
        if (report.turnId) turnIdsToInspect.add(report.turnId);
      }
    }
    if (turnIdsToInspect.size > 0) {
      const loaded = tx.loadRows([...turnIdsToInspect].map(key => ({ area: 'k8.turn', key })));
      for (const tid of turnIdsToInspect) {
        const row = loaded.get(`k8.turn\0${tid}`);
        if (!row) {
          ids.add(hash(tid));
          continue;
        }
        const turn = JSON.parse(row.value) as Turn;
        ids.add(hash(turn.id));
        ids.add(hash(turnIntentKey(turn)));
      }
    }
    return [...ids];
  });

  const value = ctx.ledger.k4OpenTransaction((k4State, tx) => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadWholeSmallArea(tx, slice, 'k8.bot');
    loadWholeSmallArea(tx, slice, 'k8.topology');
    loadWholeSmallArea(tx, slice, 'k8.note');
    loadSliceByPlace(tx, slice, 'k8.host_intent', 'open', '');
    for (const hostKey of Object.keys(slice.state.hostIntents ?? {})) {
      loadSliceByPlace(tx, slice, 'k8.reply', 'by_turn', hostKey);
    }
    loadSliceByPlace(tx, slice, 'k8.thread_cleanup', 'open', '');
    const openPendingCardIds = loadSliceByPlace(tx, slice, 'k8.pending_card', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.home_op', 'pending_all', '');
    for (const bot of Object.values(slice.state.team.bots)) {
      if (bot.readyRevision !== bot.revision) {
        loadSliceByPlace(tx, slice, 'k8.home_op', 'failed_rev', `${bot.id}:${bot.revision}`);
      }
    }
    loadSliceByPlace(tx, slice, 'k8.rejected', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.rule', 'active', ctx.owner.id);

    const openThreadIds = loadSliceByPlace(tx, slice, 'k8.thread', 'open', '');
    const untoldThreadIds = loadSliceByPlace(tx, slice, 'k8.thread', 'untold', '');
    const loadedThreadIds = [...new Set([...openThreadIds, ...untoldThreadIds])];
    const openTurnIds = loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    const openBatchIds = loadSliceByPlace(tx, slice, 'k8.batch', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.batch', 'unprojected', '');
    const openRoots = ctx.options.channel !== undefined
      ? openTurnIds.flatMap(id => {
        const t = slice.state.turns[id];
        return t ? [t.root] : [];
      })
      : undefined;
    loadK8ChannelActiveSlice(tx, slice, {
      loadOpenDispositions: true,
      loadHasReply: true,
      loadStagedDeliveries: true,
      loadPushRoutes: ctx.options.channel !== undefined,
      roots: openRoots,
    });
    const openCardIds = loadSliceByPlace(tx, slice, 'k8.card', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.card', 'unknown', '');
    const openQuestionIds = loadSliceByPlace(tx, slice, 'k8.question', 'open', '');
    const openReportIds = loadSliceByPlace(tx, slice, 'k8.report', 'open', '');

    // Load views, latest report, untold entries, open occurrence turns, and last ended turn for every open/untold thread.
    const threadExtraKeys: RowKey[] = [];
    for (const occKey of Object.keys(k4State.occurrences)) {
      threadExtraKeys.push({ area: 'k8.turn', key: occurrenceIntentKey(occKey) });
    }
    for (const tid of loadedThreadIds) {
      threadExtraKeys.push({ area: 'k8.thread_view', key: tid });
      const th = slice.state.threads[tid];
      if (th?.last?.turnId) threadExtraKeys.push({ area: 'k8.turn', key: th.last.turnId });
      else if (th && th.lastTurnOrdinal > 0) loadSliceByPlace(tx, slice, 'k8.turn', 'by_thread_desc', tid, 1);
      if (th?.untold) {
        for (const [rootId, turnIds] of Object.entries(th.untold)) {
          threadExtraKeys.push({ area: 'k8.budget', key: rootId });
          for (const turnId of turnIds) {
            threadExtraKeys.push(
              { area: 'k8.turn', key: turnId },
              { area: 'k8.report', key: hash(['thread-report', turnId]) },
            );
          }
        }
      }
      loadSliceByPlace(tx, slice, 'k8.report', 'by_thread_desc', tid, 1);
    }

    // Load inputs of open batches + threads of open turns/batches/cards/questions/reports.
    const activeThreadIds = new Set<string>();
    for (const bid of openBatchIds) {
      const b = slice.state.inputBatches?.[bid];
      if (!b) continue;
      activeThreadIds.add(b.threadId);
      threadExtraKeys.push({ area: 'k8.thread', key: b.threadId }, { area: 'k8.budget', key: b.id });
      for (const iid of b.inputIds) threadExtraKeys.push({ area: 'k8.input', key: iid });
    }
    const consumedReportIds: string[] = [];
    for (const tid of openTurnIds) {
      loadSliceByPlace(tx, slice, 'k8.rejected', 'by_turn', tid);
      const t = slice.state.turns[tid];
      if (!t) continue;
      activeThreadIds.add(t.threadId);
      if (t.source === 'thread_report') {
        consumedReportIds.push(...loadSliceByPlace(tx, slice, 'k8.report', 'by_consumed_by', t.id));
      }
      threadExtraKeys.push(
        { area: 'k8.thread', key: t.threadId },
        { area: 'k8.schema', key: t.id },
        { area: 'k8.budget', key: t.root },
      );
      if (t.forwardedFrom) {
        threadExtraKeys.push({ area: 'k8.turn', key: t.forwardedFrom.turnId });
        if (t.forwardedFrom.inputId) threadExtraKeys.push({ area: 'k8.input', key: t.forwardedFrom.inputId });
      }
      for (const iid of t.inputIds ?? []) threadExtraKeys.push({ area: 'k8.input', key: iid });
    }
    for (const cid of openCardIds) {
      const c = slice.state.cards[cid];
      if (c) threadExtraKeys.push({ area: 'k8.turn', key: c.turnId });
    }
    for (const pid of openPendingCardIds) {
      const p = slice.state.pendingCards?.[pid];
      if (p) threadExtraKeys.push({ area: 'k8.turn', key: p.turnId });
    }
    for (const qid of openQuestionIds) {
      const q = slice.state.questions[qid];
      if (q) threadExtraKeys.push({ area: 'k8.turn', key: q.turnId });
    }
    for (const rid of [...new Set([...openReportIds, ...consumedReportIds])]) {
      const r = slice.state.mailbox?.reports[rid];
      if (r) {
        threadExtraKeys.push(
          { area: 'k8.thread', key: r.threadId },
          { area: 'k8.turn', key: r.turnId },
          { area: 'k8.budget', key: r.root },
        );
        if (r.reason?.kind === 'question') threadExtraKeys.push({ area: 'k8.question', key: r.reason.questionId });
        else if (r.reason?.kind === 'card') threadExtraKeys.push({ area: 'k8.card', key: r.reason.cardId });
      }
    }
    // GK4B3-007: resolve authoritative local ordinal by identity for injected history rows missing `ordinal` across ClearContext.
    if (injected?.turns) {
      for (const entry of injected.turns.values()) {
        for (const row of [...entry.rows, ...(entry.background ?? [])]) {
          if (row.ordinal === undefined && slice.state.threads[row.threadId]?.cleared) {
            threadExtraKeys.push({ area: 'k8.turn', key: row.id });
          }
        }
      }
    }
    loadSliceKeys(tx, slice, threadExtraKeys);

    // For every thread that has an open Turn or open batch, load ONLY its bounded recent ContextPack window
    // in ascending chronological order (oldest first).
    const windowLimit = Math.max(ctx.contextTurnLimit, REACT_TARGETS_MAX) + 4;
    for (const threadId of activeThreadIds) {
      const recentIds = loadSliceByPlace(tx, slice, 'k8.turn', 'by_thread_desc', threadId, windowLimit, true);
      const th = slice.state.threads[threadId];
      if (th?.parentThreadId) {
        loadSliceKeys(tx, slice, [{ area: 'k8.thread', key: th.parentThreadId }]);
        loadSliceByPlace(tx, slice, 'k8.turn', 'by_thread_desc', th.parentThreadId, THREAD_BACKGROUND_TURNS + 4, true);
      }
      // Load inputs, cards, questions, replies, and reactions attached to those bounded window turns.
      const windowExtra: RowKey[] = [];
      for (const turnId of recentIds) {
        const turn = slice.state.turns[turnId];
        if (turn) {
          windowExtra.push({ area: 'k8.budget', key: turn.root });
          for (const iid of turn.inputIds ?? []) windowExtra.push({ area: 'k8.input', key: iid });
          for (const ref of turnReactionRefs(turn)) {
            windowExtra.push({ area: 'k8.reaction', key: reactionMessageKey(ref) });
          }
          if (turn.forwardedFrom) {
            windowExtra.push({ area: 'k8.turn', key: turn.forwardedFrom.turnId });
            if (turn.forwardedFrom.inputId) windowExtra.push({ area: 'k8.input', key: turn.forwardedFrom.inputId });
          }
        }
        loadSliceByPlace(tx, slice, 'k8.card', 'by_turn', turnId);
        loadSliceByPlace(tx, slice, 'k8.question', 'by_turn', turnId);
        loadSliceByPlace(tx, slice, 'k8.reply', 'by_turn', turnId);
      }
      loadSliceKeys(tx, slice, windowExtra);
    }

    // Load replies, reactions & budgets for any loaded forwardedFrom/card/question origin turns.
    const originExtra: RowKey[] = [];
    for (const turn of Object.values(slice.state.turns)) {
      originExtra.push({ area: 'k8.budget', key: turn.root });
      if (turn.forwardedFrom) {
        loadSliceByPlace(tx, slice, 'k8.reply', 'by_turn', turn.forwardedFrom.turnId);
      }
    }
    loadSliceKeys(tx, slice, originExtra);
    normalizeSliceChronology(tx, slice);

    // Run exact `syncCollaborationLedger` on the bounded slice!
    k4State.application = { collaboration: slice.state as unknown as Json };
    const changed = runSync(k4State, tx.rows, injected);
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
    return changed;
  }, { extraIntentIds });

  return { handled: true, value };
}

/**
 * O(1)/O(open) bounded K8 outcome slice loader & committer (`GK4B2-015`).
 * Runs inside `HostExecutionCore.finish()`'s `k4OpenTransaction` without ever invoking
 * `HostLedger.transaction` (`#readFullState`).
 */
export function applyK8OutcomeInRows(
  tx: HostRowTransaction,
  intentKey: string,
  taskId: string,
  document: unknown,
  ownerId: string,
  run: (state: CollaborationState, isHostIntent: boolean) => void,
  channel = false,
): void {
  const slice = openK8Slice(tx);
  refuseImported(slice.state);
  loadSliceKeys(tx, slice, [
    { area: 'k8.command', key: taskId },
    { area: 'k8.host_intent', key: intentKey },
    { area: 'k8.turn', key: intentKey },
  ]);
  const isHostIntent = Boolean(slice.state.hostIntents && Object.hasOwn(slice.state.hostIntents, intentKey));
  if (!isHostIntent) {
    loadWholeSmallArea(tx, slice, 'k8.bot');
    loadWholeSmallArea(tx, slice, 'k8.topology');
    loadWholeSmallArea(tx, slice, 'k8.note');
    loadSliceByPlace(tx, slice, 'k8.thread', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    const openBatchIds = loadSliceByPlace(tx, slice, 'k8.batch', 'open', '');
    loadOpenAsks(tx, slice);
    loadSliceByPlace(tx, slice, 'k8.rule', 'active', ownerId);
    if (ownerId !== 'owner') loadSliceByPlace(tx, slice, 'k8.rule', 'active', 'owner');
    if (channel) {
      loadSliceByPlace(tx, slice, 'k8.push_route', 'active', '');
      loadSliceByPlace(tx, slice, 'k8.delivery', 'staged', taskId);
      loadSliceByPlace(tx, slice, 'k8.report', 'open', '');
    }

    const turn = turnForIntent(slice.state.turns, intentKey);
    if (channel && turn) {
      loadSliceByPlace(tx, slice, 'k8.inbound', 'by_root_desc', turn.root, 4);
    }
    const extraKeys: RowKey[] = [];
    for (const bid of openBatchIds) {
      extraKeys.push({ area: 'k8.turn', key: bid }, { area: 'k8.budget', key: bid });
      for (const iid of slice.state.inputBatches?.[bid]?.inputIds ?? []) {
        extraKeys.push({ area: 'k8.input', key: iid });
      }
    }
    for (const tid of Object.keys(slice.state.threads)) {
      extraKeys.push({ area: 'k8.thread_view', key: tid });
    }
    if (turn) {
      extraKeys.push(
        { area: 'k8.schema', key: turn.id },
        { area: 'k8.budget', key: turn.root },
        { area: 'k8.budget', key: turn.id },
        { area: 'k8.thread', key: turn.threadId },
        { area: 'k8.thread_view', key: turn.threadId },
        { area: 'k8.thread', key: mainThreadId(turn.botId) },
      );
      if (turn.inputIds) {
        for (const iid of turn.inputIds) extraKeys.push({ area: 'k8.input', key: iid });
      }
      if (turn.forwardedFrom) {
        extraKeys.push({ area: 'k8.turn', key: turn.forwardedFrom.turnId });
        if (turn.forwardedFrom.inputId) extraKeys.push({ area: 'k8.input', key: turn.forwardedFrom.inputId });
      }
    } else {
      extraKeys.push({ area: 'k8.schema', key: intentKey });
    }

    // Point-load any specific threads, turns, or reaction buckets referenced by the outcome document.
    if (document && typeof document === 'object' && !Array.isArray(document)) {
      const doc = document as Record<string, unknown>;
      const addThreadIds = (items: unknown) => {
        if (!Array.isArray(items)) return;
        for (const item of items) {
          if (item && typeof item === 'object' && typeof (item as { threadId?: unknown }).threadId === 'string') {
            extraKeys.push({ area: 'k8.thread', key: (item as { threadId: string }).threadId });
          }
        }
      };
      addThreadIds(doc.message_thread);
      addThreadIds(doc.retitle_thread);
      addThreadIds(doc.retarget_thread);
      addThreadIds(doc.resolve_thread);
      if (Array.isArray(doc.forward_to_thread)) {
        addThreadIds(doc.forward_to_thread);
        for (const item of doc.forward_to_thread) {
          if (!item || typeof item !== 'object') continue;
          const targetId = (item as { threadId?: unknown }).threadId;
          const ref = (item as { messageRef?: unknown }).messageRef;
          if (typeof targetId === 'string' && typeof ref === 'string' && turn) {
            const quotedRef = turn.inputIds?.includes(ref)
              ? { turnId: turn.id, inputId: ref }
              : turn.forwardedFrom && ref === turn.id
                ? turn.forwardedFrom
                : { turnId: turn.id, inputId: ref };
            extraKeys.push({ area: 'k8.turn', key: forwardTurnId(quotedRef, targetId) });
          }
        }
      }
      if (Array.isArray(doc.react) && doc.react.length > 0 && turn?.threadId) {
        loadSliceByPlace(tx, slice, 'k8.turn', 'by_thread_desc', turn.threadId, REACT_TARGETS_MAX + 8, true);
        for (const t of Object.values(slice.state.turns)) {
          if (t.threadId !== turn.threadId) continue;
          for (const ref of turnReactionRefs(t)) {
            extraKeys.push({ area: 'k8.reaction', key: reactionMessageKey(ref) });
          }
        }
      }
    }
    loadSliceKeys(tx, slice, extraKeys);
    normalizeSliceChronology(tx, slice);
  }
  run(slice.state, isHostIntent);
  commitK8Slice(tx, slice);
}

/** O(1)/O(open) bounded K8 message acceptance slice loader & committer (`GK4B3-008`). */
export function applyK8MessageInRows<T>(
  tx: HostRowTransaction,
  intentKey: string,
  taskId: string,
  messageId: string,
  channel: boolean,
  run: (state: CollaborationState, isHostIntent: boolean) => T,
): T {
  const slice = openK8Slice(tx);
  refuseImported(slice.state);
  loadSliceKeys(tx, slice, [
    { area: 'k8.command', key: `${taskId}:${messageId}` },
    { area: 'k8.reply', key: taskId },
    { area: 'k8.host_intent', key: intentKey },
    { area: 'k8.turn', key: intentKey },
  ]);
  const isHostIntent = Boolean(slice.state.hostIntents && Object.hasOwn(slice.state.hostIntents, intentKey));
  if (!isHostIntent) {
    if (!slice.state.turns[intentKey]) {
      loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    }
    const turn = turnForIntent(slice.state.turns, intentKey);
    if (turn) {
      loadSliceKeys(tx, slice, [
        { area: 'k8.bot', key: turn.botId },
        { area: 'k8.thread', key: turn.threadId },
        { area: 'k8.budget', key: turn.root },
      ]);
      if (channel) {
        loadSliceByPlace(tx, slice, 'k8.push_route', 'active', '');
        loadSliceByPlace(tx, slice, 'k8.delivery', 'staged', taskId);
        loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
        loadSliceByPlace(tx, slice, 'k8.batch', 'open', '');
        loadSliceByPlace(tx, slice, 'k8.report', 'open', '');
        loadSliceByPlace(tx, slice, 'k8.inbound', 'by_root_desc', turn.root, 4);
      }
    }
  }
  const result = run(slice.state, isHostIntent);
  refuseExported(slice.state);
  commitK8Slice(tx, slice);
  return result;
}

/** O(1)/O(active) SQLite row-based echo acceptance + reply-token cleanup (`GK4B3-008`). */
export function receiveEchoInRows(ledger: HostLedger, message: InboundMessage, now: number): void {
  const extraIntentIds = ledger.readRows(tx => {
    const ids = new Set<string>();
    const hasReplyIds = tx.places('k8.inbound', 'has_reply', '', { limit: 10_000 }).map(p => p.key);
    if (hasReplyIds.length === 0) return [];
    const inbounds = tx.loadRows(hasReplyIds.map(key => ({ area: 'k8.inbound', key })));
    const turnIds = new Set<string>();
    for (const iid of hasReplyIds) {
      const row = inbounds.get(`k8.inbound\0${iid}`);
      if (!row) continue;
      const parsed = JSON.parse(row.value) as { root?: string };
      if (parsed.root) turnIds.add(parsed.root);
    }
    if (turnIds.size > 0) {
      const turns = tx.loadRows([...turnIds].map(key => ({ area: 'k8.turn', key })));
      for (const tid of turnIds) {
        const row = turns.get(`k8.turn\0${tid}`);
        if (!row) { ids.add(hash(tid)); continue; }
        const turn = JSON.parse(row.value) as Turn;
        ids.add(hash(turn.id));
        ids.add(hash(turnIntentKey(turn)));
      }
    }
    return [...ids];
  });
  ledger.k4OpenTransaction((k4State, tx) => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    if (message.deliveryId !== undefined) {
      loadSliceKeys(tx, slice, [{ area: 'k8.delivery', key: message.deliveryId }]);
    } else {
      loadSliceByPlace(tx, slice, 'k8.delivery', 'by_platform_msg', message.platformMessageId);
    }
    loadK8ChannelActiveSlice(tx, slice, { loadHasReply: true });
    loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.batch', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.report', 'open', '');
    const matches = echoCandidates(slice.state, message);
    if (matches.length !== 1 || !acceptDeliveryEcho(matches[0]!, message.platformMessageId)) {
      slice.state.audit.push(`Delivery unmatched_echo: ${message.channel} ${message.platformMessageId}`.slice(0, 1024));
    }
    cleanReplyTokens(k4State, slice.state, now);
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
  }, { extraIntentIds });
}

/** O(1) SQLite row-based filtered inbound / audit recording (`GK4B3-008`). */
export function receiveFilteredInRows(
  ledger: HostLedger,
  message: InboundMessage,
  filtered: string | undefined,
  auditLine: string,
): void {
  ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    if (filtered) {
      if (typeof message.channel === 'string' && message.channel.trim() && typeof message.platformMessageId === 'string' && message.platformMessageId) {
        loadSliceKeys(tx, slice, [{ area: 'k8.inbound', key: inboundKey(message) }]);
      }
      rememberFilteredInbound(slice.state, message, filtered);
    }
    slice.state.audit.push(auditLine.slice(0, 1024));
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
  });
}

/** Bounded fair batch cap for unknown-delivery readbacks per flush (`GK4B5-002`). */
export const UNKNOWN_READBACK_BATCH_LIMIT = 128;

/**
 * O(actionable) read of pending + (when readback is supported) bounded fair batch of unsuperseded unknown deliveries
 * for `flushHostDeliveries` (`GK4B3-008`, `GK4B4-006`, `GK4B5-002`).
 */
export function readK8OpenDeliveriesForFlush(
  ledger: HostLedger,
  options?: { readonly includeUnknown?: boolean; readonly unknownLimit?: number },
): {
  readonly unknownToReadback: readonly Delivery[];
  readonly pendingDue: readonly Delivery[];
  readonly hasActiveReplyTokens: boolean;
} {
  const includeUnknown = options?.includeUnknown ?? true;
  const unknownLimit = options?.unknownLimit ?? UNKNOWN_READBACK_BATCH_LIMIT;
  return ledger.readRows(tx => {
    const hasActiveReplyTokens = tx.places('k8.inbound', 'has_reply', '', { limit: 1 }).length > 0;
    const pendingIds = tx.places('k8.delivery', 'pending', '', { limit: 10_000 }).map(p => p.key);
    const unknown = includeUnknown && unknownLimit > 0
      ? tx.places('k8.delivery', 'unknown', '', { limit: unknownLimit })
      : [];
    // A short final batch must not immediately retry the deferred prefix.
    const batch = unknown[0]?.at === 0n ? unknown.filter(p => p.at === 0n) : unknown;
    const unknownIds = batch.map(p => p.key);
    if (pendingIds.length === 0 && unknownIds.length === 0) {
      return { unknownToReadback: [], pendingDue: [], hasActiveReplyTokens };
    }
    const slice = openK8Slice(tx);
    loadSliceKeys(tx, slice, [...pendingIds, ...unknownIds].map(key => ({ area: 'k8.delivery', key })));
    const deliveries = slice.state.channel?.deliveries ?? {};
    const unknownToReadback: Delivery[] = [];
    const pendingDue: Delivery[] = [];
    // `k8RowPlaces` excludes rows with persisted `supersededBy` from `'unknown'`, so no per-original `by_resend_of` scan is needed.
    for (const did of unknownIds) {
      const row = deliveries[did];
      if (row && row.state === 'unknown' && row.supersededBy === undefined) unknownToReadback.push(row);
    }
    for (const did of pendingIds) {
      const row = deliveries[did];
      if (row && row.state === 'pending') pendingDue.push(row);
    }
    return { unknownToReadback, pendingDue, hasActiveReplyTokens };
  });
}

/**
 * Advances `nextReadbackAt` monotonically for unresolved (`'unsupported'` or thrown) unknown deliveries in ONE
 * atomic row transaction (`GK4B5-002`), moving them behind unexamined rows in the `'unknown'` place index.
 */
export function deferK8DeliveryReadbacks(
  ledger: HostLedger,
  items: ReadonlyArray<{ readonly id: string; readonly attempts: number }>,
  now: number,
): void {
  if (items.length === 0) return;
  ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceKeys(tx, slice, items.map(item => ({ area: 'k8.delivery', key: item.id })));
    const deliveries = slice.state.channel?.deliveries ?? {};
    let changed = false;
    for (const item of items) {
      const row = deliveries[item.id];
      if (!row || row.state !== 'unknown' || row.attempts !== item.attempts || row.supersededBy !== undefined) continue;
      row.nextReadbackAt = Math.max(now, row.nextReadbackAt ?? 0) + 1;
      changed = true;
    }
    if (!changed) return;
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
  });
}

/** O(1) readback settle for one unknown delivery (`GK4B3-008`, `GK4B6-004`). */
export function applyK8DeliveryReadback(
  ledger: HostLedger,
  deliveryId: string,
  attempt: number,
  result: Awaited<ReturnType<NonNullable<ChannelPort['readback']>>>,
  now: number,
): void {
  ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceKeys(tx, slice, [{ area: 'k8.delivery', key: deliveryId }]);
    const row = slice.state.channel?.deliveries[deliveryId];
    if (row && row.supersededBy === undefined) {
      readbackDelivery(row, attempt, result, now);
    }
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
  });
}

/** O(1) pending delivery claim or route refusal (`GK4B3-008`). */
export function claimK8DeliveryInRows(
  ledger: HostLedger,
  deliveryId: string,
  now: number,
): { readonly row: Delivery; readonly route: ReplyRoute | PushRoute } | undefined {
  return ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceKeys(tx, slice, [{ area: 'k8.delivery', key: deliveryId }]);
    loadSliceByPlace(tx, slice, 'k8.push_route', 'active', '');
    const row = slice.state.channel?.deliveries[deliveryId];
    if (!row || row.state !== 'pending' || (row.nextAttemptAt ?? 0) > now) return undefined;
    if (row.route.kind === 'reply') {
      loadSliceKeys(tx, slice, [{ area: 'k8.inbound', key: row.route.inboundId }]);
    } else {
      loadSliceKeys(tx, slice, [{ area: 'k8.push_route', key: row.route.pushRouteId }]);
    }
    const route = deliveryRoute(slice.state, row, now);
    if (!route) {
      refuseRoute(slice.state, row);
      refuseExported(slice.state);
      commitK8Slice(tx, slice);
      return undefined;
    }
    const started = startDelivery(row, now);
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
    return started ? { row: structuredClone(row), route } : undefined;
  });
}

/** O(1) send outcome settle for one delivery attempt (`GK4B3-008`). */
export function settleK8DeliveryInRows(
  ledger: HostLedger,
  deliveryId: string,
  attempt: number,
  outcome: { readonly result: Awaited<ReturnType<ChannelPort['send']>> } | { readonly unknownCode: string },
  now: number,
): void {
  ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceKeys(tx, slice, [{ area: 'k8.delivery', key: deliveryId }]);
    const row = slice.state.channel?.deliveries[deliveryId];
    if (row) {
      if ('result' in outcome) settleDelivery(row, attempt, outcome.result, now);
      else unknownDelivery(row, attempt, outcome.unknownCode);
    }
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
  });
}

/** O(active) reply-token cleanup for `flushHostDeliveries` (`GK4B3-008`). */
export function cleanK8ReplyTokensInRows(ledger: HostLedger, now: number): boolean {
  const tokenInboundIds = ledger.readRows(tx => tx.places('k8.inbound', 'has_reply', '', { limit: 10_000 }).map(p => p.key));
  if (tokenInboundIds.length === 0) return false;
  const extraIntentIds = ledger.readRows(tx => {
    const ids = new Set<string>();
    const inbounds = tx.loadRows(tokenInboundIds.map(key => ({ area: 'k8.inbound', key })));
    const turnIds = new Set<string>();
    for (const iid of tokenInboundIds) {
      const row = inbounds.get(`k8.inbound\0${iid}`);
      if (!row) continue;
      const parsed = JSON.parse(row.value) as { root?: string };
      if (parsed.root) turnIds.add(parsed.root);
    }
    if (turnIds.size > 0) {
      const turns = tx.loadRows([...turnIds].map(key => ({ area: 'k8.turn', key })));
      for (const tid of turnIds) {
        const row = turns.get(`k8.turn\0${tid}`);
        if (!row) { ids.add(hash(tid)); continue; }
        const turn = JSON.parse(row.value) as Turn;
        ids.add(hash(turn.id));
        ids.add(hash(turnIntentKey(turn)));
      }
    }
    return [...ids];
  });
  return ledger.k4OpenTransaction((k4State, tx) => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadK8ChannelActiveSlice(tx, slice, { loadHasReply: true });
    loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.batch', 'open', '');
    loadSliceByPlace(tx, slice, 'k8.report', 'open', '');
    const beforeCount = Object.values(slice.state.channel?.inbounds ?? {}).filter(row => Boolean(row.reply?.token)).length;
    cleanReplyTokens(k4State, slice.state, now);
    const afterCount = Object.values(slice.state.channel?.inbounds ?? {}).filter(row => Boolean(row.reply?.token)).length;
    if (afterCount === beforeCount) return false;
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
    return true;
  }, { extraIntentIds });
}

/** O(sending) startup recovery of in-flight `sending` deliveries (`GK4B3-008`, `GK4B4-006`). */
export function recoverK8DeliveriesInRows(ledger: HostLedger): void {
  const hasSending = ledger.readRows(tx => tx.places('k8.delivery', 'sending', '', { limit: 1 }).length > 0);
  if (!hasSending) return;
  ledger.rowTransaction(tx => {
    const slice = openK8Slice(tx);
    refuseImported(slice.state);
    loadSliceByPlace(tx, slice, 'k8.delivery', 'sending', '');
    for (const row of Object.values(slice.state.channel?.deliveries ?? {})) recoverDelivery(row);
    refuseExported(slice.state);
    commitK8Slice(tx, slice);
  });
}

/** O(open) `dreamYield` check for `HostExecutionCore.yieldUnclaimed` without full-ledger `snapshot()` (`GK4B2-015`). */
export function dreamYieldFromRows(ledger: HostLedger, intentKey: string): 'user_input' | undefined {
  return ledger.readRows(tx => {
    if (tx.loadRow(AREA_META, 'dreams') === null) return undefined;
    const slice = openK8Slice(tx);
    loadSliceByPlace(tx, slice, 'k8.turn', 'open', '');
    return dreamYield(slice.state, intentKey);
  });
}
