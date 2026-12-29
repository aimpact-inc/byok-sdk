/**
 * Unit & crash-injection tests for `@byok-sdk/watch-worker/host` (`#3525`):
 * - Plugin SQLite store (`watch_settings`, `watch_checks`, `watch_cursors`, `watch_hits`)
 * - Crash-safe hit-confirm-once protocol: kill at every boundary between stored hit
 *   and Worker confirmation always produces exactly 1 turn (never 0, never 2)
 * - Pure Host watch rules (`validateWatchProposal`, `watchRequest`, `watchContextPack`, `watchPromptGuidance`)
 * - Entry boundary check: non-host entries never import `./host`, `node:*`, `zod`, or `@byok-sdk/bot-collaboration`
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOT_WATCH_MAX,
  checkWatchCatalog,
  WATCH_INBOX_PROTOCOL,
  type WatchCatalog,
  type WatchConfig,
  type WatchInboxHit,
  type WatchSourceDescriptor,
} from '../contract.js';
import { createWatchInboxReader, generateWatchInboxKey, type WatchInboxBinding } from '../inbox.js';
import {
  createWatchHitController,
  newWatchId,
  validateWatchProposal,
  WATCH_STORE_SCHEMA_VERSION,
  watchBranches,
  watchContextPack,
  WatchError,
  watchHitId,
  watchPromptGuidance,
  watchRequest,
  watchTurnKey,
  watchUsage,
  WatchPluginStore,
  type WatchContext,
  type WatchHostTurnPort,
} from '../host.js';

const HK: WatchSourceDescriptor = {
  id: 'hk-quote',
  label: 'HKEX quote',
  unit: 'HKD',
  tz: 'Asia/Hong_Kong',
  params: { symbol: { type: 'string', maxLength: 8, description: 'Five-digit stock code' } },
  channel: {
    mode: 'do_alarm_pull',
    cadence: '1m',
    calendar: {
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      sessions: [{ from: '09:30', to: '12:00' }, { from: '13:00', to: '16:00' }],
    },
  },
  secrets: ['HK_QUOTE_KEY'],
};

const CATALOG: WatchCatalog = checkWatchCatalog([HK]);

const CONFIG: WatchConfig = {
  title: 'Tencent below 380',
  source: { id: 'hk-quote', params: { symbol: '00700' } },
  condition: { op: 'crosses', value: 380, direction: 'down' },
  every: '5m',
  window: 'source',
  sustain: 2,
  cooldown: '2h',
};

const BINDING: WatchInboxBinding = {
  url: 'https://watch.example.workers.dev',
  bindingId: 'binda1234567',
  generation: 1,
  templateDigest: 'a'.repeat(64),
};

function makeHit(watchId: string, seq: number, overrides: Partial<WatchInboxHit> = {}): WatchInboxHit {
  return {
    generation: 1,
    seq,
    watchId,
    version: 1,
    checkedAt: Date.UTC(2026, 11, 4, 3, 15) + seq * 60_000,
    asOf: Date.UTC(2026, 11, 4, 3, 14) + seq * 60_000,
    value: 378.4 - seq,
    previous: 381.2,
    ...overrides,
  };
}

/** In-memory fake Worker inbox that holds unacked hits and deletes `seq <= through` on ack. */
function makeFakeWorkerInbox(binding: WatchInboxBinding, initialHits: WatchInboxHit[]) {
  let inbox = [...initialHits];
  const acks: number[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === '/v1/inbox' && (init?.method ?? 'GET') === 'GET') {
      const after = Number(url.searchParams.get('after') ?? '0');
      const hits = inbox.filter(h => h.seq > after);
      const latestSeq = inbox.reduce((max, h) => Math.max(max, h.seq), after);
      return new Response(JSON.stringify({
        inboxProtocol: WATCH_INBOX_PROTOCOL,
        bindingId: binding.bindingId,
        generation: binding.generation,
        hits,
        latestSeq,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/v1/inbox/ack' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { through: number };
      acks.push(body.through);
      inbox = inbox.filter(h => h.seq > body.through);
      return new Response(JSON.stringify({ through: body.through, pending: inbox.length }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  return {
    fetch: fetchImpl,
    acks,
    remaining: () => [...inbox],
    push: (...more: WatchInboxHit[]) => { inbox.push(...more); },
  };
}

/**
 * Simulates a Host turn store (e.g. `BotCollaboration.input`) that is idempotent on
 * `(botId, key)` and verifies identical `request` text on replay.
 */
function makeIdempotentHostTurns(opts: { activeBots?: readonly string[] } = {}) {
  const active = new Set(opts.activeBots ?? ['bot-1']);
  const byKey = new Map<string, { turnId: string; botId: string; request: string; authority: 'outside' }>();
  const created: { turnId: string; botId: string; key: string; request: string; authority: 'outside' }[] = [];
  let callCount = 0;

  const start = async (input: { botId: string; key: string; request: string; authority: 'outside' }) => {
    callCount += 1;
    const composite = `${input.botId}\0${input.key}`;
    const existing = byKey.get(composite);
    if (existing) {
      expect(existing.request).toBe(input.request);
      return existing.turnId;
    }
    const turnId = `turn-${created.length + 1}`;
    byKey.set(composite, { turnId, botId: input.botId, request: input.request, authority: input.authority });
    created.push({ turnId, ...input });
    return turnId;
  };

  return {
    created,
    callCount: () => callCount,
    port(overrides: Partial<WatchHostTurnPort> = {}): WatchHostTurnPort {
      return {
        startBotTurn: start,
        isBotActive: botId => active.has(botId),
        ...overrides,
      };
    },
  };
}

const dirs: string[] = [];
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'watch-plugin-test-'));
  dirs.push(dir);
  return join(dir, 'host', 'watch.sqlite');
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('WatchPluginStore', () => {
  it('initializes schema v1 with strict file permissions and fails closed on wrong schema version', () => {
    const dbPath = tempDbPath();
    const store = new WatchPluginStore(dbPath);
    const watchId = newWatchId('w1');
    const created = store.applyWatchWrite('bot-1', { watchId, version: 1, config: CONFIG, state: 'active' }, 1_000);
    expect(created).toMatchObject({ id: watchId, botId: 'bot-1', version: 1, state: 'active' });
    expect(store.liveWatches('bot-1')).toHaveLength(1);
    store.close();

    if (process.platform !== 'win32') {
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    }

    const raw = new DatabaseSync(dbPath);
    expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(WATCH_STORE_SCHEMA_VERSION);
    raw.exec('PRAGMA user_version = 99');
    raw.close();

    expect(() => new WatchPluginStore(dbPath)).toThrow(/Unsupported watch store schema version 99/);
  });

  it('persists watch_checks lifecycle and rejects stale watch_settings versions or removed watches', () => {
    const store = new WatchPluginStore(':memory:');
    const watchId = newWatchId('w2');
    store.applyWatchWrite('bot-1', { watchId, version: 2, config: CONFIG, state: 'active' }, 1_000);
    // Stale version 1 ignored.
    store.applyWatchWrite('bot-1', { watchId, version: 1, config: { ...CONFIG, title: 'Old' }, state: 'paused' }, 2_000);
    expect(store.watch(watchId)).toMatchObject({ version: 2, state: 'active', config: { title: CONFIG.title } });

    store.putWatchCheck({
      checkId: 'chk-1',
      botId: 'bot-1',
      action: 'watch_create',
      watchId,
      version: 2,
      config: CONFIG,
      targetState: 'active',
      status: 'checking',
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    const updated = store.updateWatchCheck('chk-1', { status: 'ready', cardId: 'card-1', updatedAt: 1_500 });
    expect(updated).toMatchObject({ status: 'ready', cardId: 'card-1' });
    expect(store.watchCheckByCard('card-1')?.checkId).toBe('chk-1');

    // Removed watch cannot be re-activated.
    store.applyWatchWrite('bot-1', { watchId, version: 2, config: CONFIG, state: 'removed' }, 3_000);
    store.applyWatchWrite('bot-1', { watchId, version: 3, config: CONFIG, state: 'active' }, 4_000);
    expect(store.watch(watchId)?.state).toBe('removed');
    expect(store.liveWatches('bot-1')).toHaveLength(0);
    store.close();
  });

  it('settles the check of a card together with its pending write, so a crash never leaves one without the other', () => {
    const store = new WatchPluginStore(':memory:');
    const input = { catalog: CATALOG, isBotActive: () => true, now: 5_000 };
    const pending = (seed: string) => {
      const watchId = newWatchId(seed);
      const write = { watchId, botId: 'bot-1', action: 'watch_create' as const, version: 1, config: CONFIG, targetState: 'active' as const, cardId: seed, createdAt: 1_000 };
      store.putWatchCheck({ ...write, checkId: seed, status: 'ready', updatedAt: 1_000 });
      store.putPendingWrite({ ...write, bindingId: 'binding-1', generation: 1 });
      return watchId;
    };
    const landed = pending('card-landed');
    store.completePendingWrite(landed, input);
    expect(store.watch(landed)?.state).toBe('active');
    expect(store.watchCheckByCard('card-landed')?.status).toBe('applied');

    store.clearPendingWrite(pending('card-refused'), input);
    expect(store.watchCheckByCard('card-refused')?.status).toBe('ready');

    // The connection goes away while nobody knows whether this one arrived.
    pending('card-unclear');
    store.retirePendingWritesForBinding('binding-1', input);
    expect(store.watchCheckByCard('card-unclear')?.status).toBe('cancelled');
    store.close();
  });

  it('classifies dispositions (unknown_watch, removed, superseded, paused, bot_inactive) and dedupes stale generation/seq', () => {
    const store = new WatchPluginStore(':memory:');
    const activeId = newWatchId('active');
    const pausedId = newWatchId('paused');
    const removedId = newWatchId('removed');
    const inactiveBotWatch = newWatchId('inactive-bot');

    store.applyWatchWrite('bot-1', { watchId: activeId, version: 2, config: CONFIG, state: 'active' }, 1);
    store.applyWatchWrite('bot-1', { watchId: pausedId, version: 1, config: CONFIG, state: 'paused' }, 1);
    store.applyWatchWrite('bot-1', { watchId: removedId, version: 1, config: CONFIG, state: 'active' }, 1);
    store.applyWatchWrite('bot-1', { watchId: removedId, version: 1, config: CONFIG, state: 'removed' }, 2);
    store.applyWatchWrite('bot-archived', { watchId: inactiveBotWatch, version: 1, config: CONFIG, state: 'active' }, 1);

    const res = store.recordInboxPage(BINDING.bindingId, [
      makeHit('w-missing', 1),
      makeHit(removedId, 2),
      makeHit(activeId, 3, { version: 1 }), // superseded (watch is v2)
      makeHit(pausedId, 4),
      makeHit(inactiveBotWatch, 5),
      makeHit(activeId, 6, { version: 2 }),
      makeHit(activeId, 7, { version: 2 }),
    ], {
      catalog: CATALOG,
      isBotActive: botId => botId === 'bot-1',
      now: 100,
    });

    expect(res.added).toBe(7);
    expect(res.pendingGroups).toHaveLength(1);
    expect(res.pendingGroups[0]!.hitIds).toEqual([
      watchHitId(BINDING.bindingId, 1, 6),
      watchHitId(BINDING.bindingId, 1, 7),
    ]);
    expect(res.pendingGroups[0]!.turnKey).toBe(watchTurnKey(watchHitId(BINDING.bindingId, 1, 6)));

    expect(store.hits().map(h => [h.seq, h.disposition, h.turnCommitted])).toEqual([
      [1, 'unknown_watch', true],
      [2, 'removed', true],
      [3, 'superseded', true],
      [4, 'paused', true],
      [5, 'bot_inactive', true],
      [6, 'pending', false],
      [7, 'pending', false],
    ]);

    // Replay of seq <= 7 or older generation is ignored cleanly.
    const replay = store.recordInboxPage(BINDING.bindingId, [makeHit(activeId, 6, { version: 2 })], {
      catalog: CATALOG,
      isBotActive: () => true,
      now: 200,
    });
    expect(replay.added).toBe(0);
    expect(store.cursor(BINDING.bindingId)).toMatchObject({ generation: 1, highestSeq: 7 });
    store.close();
  });
});

describe('crash-safe hit-confirm-once protocol', () => {
  const inboxKey = generateWatchInboxKey();
  const watchId = newWatchId('crash-watch');

  function seedStore(dbPath: string): void {
    const store = new WatchPluginStore(dbPath);
    store.applyWatchWrite('bot-1', { watchId, version: 1, config: CONFIG, state: 'active' }, 1_000);
    store.close();
  }

  it('crash 1: kill after persisting watch_hits (turn_committed=0) BEFORE calling Host startBotTurn -> exactly 1 turn on restart', async () => {
    const dbPath = tempDbPath();
    seedStore(dbPath);
    const worker = makeFakeWorkerInbox(BINDING, [makeHit(watchId, 1)]);
    const hostTurns = makeIdempotentHostTurns();

    // Process 1: persists hit to SQLite, then crashes BEFORE Host turn-start API runs.
    const store1 = new WatchPluginStore(dbPath);
    const ctrl1 = createWatchHitController({
      store: store1,
      catalog: CATALOG,
      host: hostTurns.port({
        startBotTurn: async () => { throw new Error('SIMULATED_CRASH_BEFORE_START_TURN'); },
      }),
    });
    const reader1 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: async hits => { await ctrl1.ingestPage(BINDING.bindingId, hits); },
      onAck: through => { ctrl1.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });

    await expect(reader1.drain()).rejects.toThrow('SIMULATED_CRASH_BEFORE_START_TURN');
    expect(hostTurns.created).toHaveLength(0);
    expect(worker.acks).toHaveLength(0); // Worker NOT acked!
    expect(worker.remaining()).toHaveLength(1);
    expect(store1.pendingTurnGroups()).toHaveLength(1);
    store1.close();

    // Process 2 restarts: recover() commits the frozen hit, then reader2 drains & acks Worker.
    const store2 = new WatchPluginStore(dbPath);
    const ctrl2 = createWatchHitController({ store: store2, catalog: CATALOG, host: hostTurns.port() });
    const recovered = await ctrl2.recover();
    expect(recovered).toBe(1);
    expect(hostTurns.created).toHaveLength(1);
    expect(hostTurns.created[0]!.authority).toBe('outside');

    const reader2 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: async hits => { await ctrl2.ingestPage(BINDING.bindingId, hits); },
      onAck: through => { ctrl2.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });
    await reader2.drain();

    expect(hostTurns.created).toHaveLength(1);
    expect(worker.acks).toEqual([1]);
    expect(worker.remaining()).toHaveLength(0);
    expect(store2.countHitTurns(watchId)).toBe(1);
    expect(store2.hits(watchId)[0]).toMatchObject({ disposition: 'turn', turnId: 'turn-1', turnCommitted: true });
    expect(store2.hits(watchId)[0]!.ackedAt).toBeTypeOf('number');
    store2.close();
  });

  it('crash 2: kill AFTER Host startBotTurn succeeds BEFORE local commitTurnGroup -> replay dedupes by turn_key -> exactly 1 turn', async () => {
    const dbPath = tempDbPath();
    seedStore(dbPath);
    const worker = makeFakeWorkerInbox(BINDING, [makeHit(watchId, 1)]);
    const hostTurns = makeIdempotentHostTurns();

    // Process 1: persists hit, Host commits turn-1, then process crashes before commitTurnGroup runs.
    const store1 = new WatchPluginStore(dbPath);
    const realPort = hostTurns.port();
    const ctrl1 = createWatchHitController({
      store: store1,
      catalog: CATALOG,
      host: {
        ...realPort,
        startBotTurn: async input => {
          await realPort.startBotTurn(input);
          throw new Error('SIMULATED_CRASH_AFTER_START_TURN_BEFORE_COMMIT');
        },
      },
    });
    const reader1 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: async hits => { await ctrl1.ingestPage(BINDING.bindingId, hits); },
    });

    await expect(reader1.drain()).rejects.toThrow('SIMULATED_CRASH_AFTER_START_TURN_BEFORE_COMMIT');
    expect(hostTurns.created).toHaveLength(1); // Host already created turn-1
    expect(worker.acks).toHaveLength(0);       // Worker NOT acked
    expect(store1.pendingTurnGroups()).toHaveLength(1); // Plugin SQLite still has turn_committed=0
    store1.close();

    // Process 2 restarts: replays exact frozen (turn_key, turn_request) -> Host returns existing turn-1 -> never creates turn-2!
    const store2 = new WatchPluginStore(dbPath);
    const ctrl2 = createWatchHitController({ store: store2, catalog: CATALOG, host: hostTurns.port() });
    const reader2 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: async hits => { await ctrl2.ingestPage(BINDING.bindingId, hits); },
      onAck: through => { ctrl2.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });
    // Even without calling recover() explicitly, ingestPage drains the uncommitted hit before acking!
    await reader2.drain();

    expect(hostTurns.created).toHaveLength(1);
    expect(hostTurns.callCount()).toBe(2); // Called twice with identical (turn_key, turn_request)
    expect(worker.acks).toEqual([1]);
    expect(worker.remaining()).toHaveLength(0);
    expect(store2.countHitTurns(watchId)).toBe(1);
    expect(store2.hits(watchId)[0]).toMatchObject({ disposition: 'turn', turnId: 'turn-1', turnCommitted: true });
    store2.close();
  });

  it('crash 3: kill AFTER local commitTurnGroup (turn_committed=1) BEFORE Worker ack succeeds -> redelivery is no-op -> exactly 1 turn', async () => {
    const dbPath = tempDbPath();
    seedStore(dbPath);
    const worker = makeFakeWorkerInbox(BINDING, [makeHit(watchId, 1)]);
    const hostTurns = makeIdempotentHostTurns();

    // Process 1: fail POST /v1/inbox/ack to simulate crash right before ack reaches Worker.
    let failAck = true;
    const crashingFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/v1/inbox/ack' && failAck) {
        throw new Error('SIMULATED_CRASH_BEFORE_WORKER_ACK');
      }
      return worker.fetch(input, init);
    };

    const store1 = new WatchPluginStore(dbPath);
    const ctrl1 = createWatchHitController({ store: store1, catalog: CATALOG, host: hostTurns.port() });
    const ackErrors: unknown[] = [];
    const reader1 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: crashingFetch,
      commit: async hits => { await ctrl1.ingestPage(BINDING.bindingId, hits); },
      onError: err => { ackErrors.push(err); },
      onAck: through => { ctrl1.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });

    await reader1.drain();
    expect(ackErrors.length).toBeGreaterThanOrEqual(1);
    expect(hostTurns.created).toHaveLength(1);
    expect(worker.remaining()).toHaveLength(1); // Worker still holds seq=1
    expect(store1.hits(watchId)[0]).toMatchObject({ turnCommitted: true, turnId: 'turn-1' });
    expect(store1.hits(watchId)[0]!.ackedAt).toBeUndefined();
    store1.close();

    // Process 2 restarts: Worker redelivers seq=1; plugin dedupes against cursor, does NOT call startBotTurn again, and acks Worker.
    failAck = false;
    const store2 = new WatchPluginStore(dbPath);
    const ctrl2 = createWatchHitController({ store: store2, catalog: CATALOG, host: hostTurns.port() });
    expect(await ctrl2.recover()).toBe(0);
    const reader2 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: crashingFetch,
      commit: async hits => { await ctrl2.ingestPage(BINDING.bindingId, hits); },
      onAck: through => { ctrl2.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });
    await reader2.drain();

    expect(hostTurns.created).toHaveLength(1);
    expect(hostTurns.callCount()).toBe(1); // Never re-called after commitTurnGroup!
    expect(worker.acks).toEqual([1]);
    expect(worker.remaining()).toHaveLength(0);
    expect(store2.hits(watchId)[0]!.ackedAt).toBeTypeOf('number');
    store2.close();
  });

  it('crash 4: crash with seq=1 uncommitted while seq=2 arrives on Worker -> frozen seq=1 and new seq=2 both commit once each', async () => {
    const dbPath = tempDbPath();
    seedStore(dbPath);
    const worker = makeFakeWorkerInbox(BINDING, [makeHit(watchId, 1)]);
    const hostTurns = makeIdempotentHostTurns();

    const store1 = new WatchPluginStore(dbPath);
    const ctrl1 = createWatchHitController({
      store: store1,
      catalog: CATALOG,
      host: hostTurns.port({ startBotTurn: async () => { throw new Error('CRASH'); } }),
    });
    const reader1 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: async hits => { await ctrl1.ingestPage(BINDING.bindingId, hits); },
    });
    await expect(reader1.drain()).rejects.toThrow('CRASH');
    store1.close();

    // New hit seq=2 arrives on Worker while Host is down.
    worker.push(makeHit(watchId, 2));

    const store2 = new WatchPluginStore(dbPath);
    const ctrl2 = createWatchHitController({ store: store2, catalog: CATALOG, host: hostTurns.port() });
    const reader2 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: async hits => { await ctrl2.ingestPage(BINDING.bindingId, hits); },
      onAck: through => { ctrl2.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });
    await reader2.drain();

    expect(hostTurns.created).toHaveLength(2);
    expect(hostTurns.created[0]!.key).toBe(watchTurnKey(watchHitId(BINDING.bindingId, 1, 1)));
    expect(hostTurns.created[1]!.key).toBe(watchTurnKey(watchHitId(BINDING.bindingId, 1, 2)));
    expect(worker.acks).toEqual([2]);
    expect(store2.countHitTurns(watchId)).toBe(2);
    store2.close();
  });

  it('abandons uncommitted hit group on permanent Host refusal instead of wedging inbox ack', async () => {
    const dbPath = tempDbPath();
    seedStore(dbPath);
    const worker = makeFakeWorkerInbox(BINDING, [makeHit(watchId, 1)]);
    const hostTurns = makeIdempotentHostTurns();

    const store = new WatchPluginStore(dbPath);
    const ctrl = createWatchHitController({
      store,
      catalog: CATALOG,
      host: hostTurns.port({
        startBotTurn: async () => { throw new Error('bot_archived'); },
        classifyPermanentRefusal: err => err instanceof Error && err.message === 'bot_archived' ? 'bot_inactive' : undefined,
      }),
    });
    const reader = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: async hits => { await ctrl.ingestPage(BINDING.bindingId, hits); },
      onAck: through => { ctrl.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });
    await reader.drain();

    expect(worker.acks).toEqual([1]);
    expect(store.hits(watchId)[0]).toMatchObject({ disposition: 'bot_inactive', turnCommitted: true });
    expect(store.pendingTurnGroups()).toHaveLength(0);
    store.close();
  });
});

describe('host watch rules & entry boundary isolation', () => {
  const ctx: WatchContext = {
    connection: 'connected',
    bots: ['bot-1'],
    secrets: { HK_QUOTE_KEY: 'in_worker' },
    catalog: CATALOG,
    hostBranches: [],
  };

  it('validates proposals, limits, ownership, and renders main-thread watchRequest without external text', () => {
    const created = validateWatchProposal({
      watches: [],
      botId: 'bot-1',
      action: 'watch_create',
      draft: { config: CONFIG },
      context: ctx,
      newIdSeed: 'seed-1',
    });
    expect(created).toMatchObject({ watchId: newWatchId('seed-1'), version: 1, state: 'active' });

    expect(() => validateWatchProposal({
      watches: [],
      botId: 'bot-2',
      action: 'watch_create',
      draft: { config: CONFIG },
      context: ctx,
    })).toThrow(WatchError);

    const maxed = Array.from({ length: BOT_WATCH_MAX }, (_, idx) => ({
      id: newWatchId(`w-${idx}`),
      botId: 'bot-1',
      version: 1,
      config: CONFIG,
      state: 'active' as const,
      createdAt: idx,
    }));
    expect(() => validateWatchProposal({
      watches: maxed,
      botId: 'bot-1',
      action: 'watch_create',
      draft: { config: CONFIG },
      context: ctx,
    })).toThrow(/watch_limit/);

    const request = watchRequest({ config: CONFIG }, HK, [makeHit(created.watchId, 1)]);
    expect(request).toContain('Watch hit: Tencent below 380');
    expect(request).toContain('Data as of 2026-12-04 11:15 Asia/Hong_Kong. State this data time in your reply.');
    // A hit comes from outside: it can only tell and ask, so it names no tool that starts work.
    expect(request).not.toContain('open_thread');

    const pack = watchContextPack([maxed[0]!], 'bot-1', ctx);
    expect(pack.watches).toHaveLength(1);
    expect(watchBranches(CATALOG, [maxed[0]!.id]).map(b => b.action)).toEqual([
      'watch_create', 'watch_update', 'watch_pause', 'watch_resume', 'watch_remove',
    ]);
    expect(watchUsage([maxed[0]!], CATALOG, maxed[0]!.id, CONFIG).checksPerDay).toBeGreaterThan(0);
    expect(watchPromptGuidance('list_watches')).toContain('The tool list_watches');
  });

  it('keeps non-host entries free of ./host, node:* builtins, zod, and @byok-sdk/bot-collaboration', () => {
    const srcDir = resolve(import.meta.dirname, '..');
    const neutralFiles = ['index.ts', 'contract.ts', 'inbox.ts', 'custody.ts'];
    const importPattern = (mod: string) => new RegExp(`(?:from|import)\\s+['"]${mod}`);
    for (const file of neutralFiles) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      expect(content, `${file} must not import node:*`).not.toMatch(importPattern('node:'));
      expect(content, `${file} must not import zod`).not.toMatch(importPattern('zod["\']'));
      expect(content, `${file} must not import bot-collaboration`).not.toMatch(importPattern('@byok-sdk/bot-collaboration'));
      expect(content, `${file} must not import ./host.js`).not.toMatch(importPattern('\\.\\/host(?:\\.js)?["\']'));
    }
    const hostFiles = ['host.ts', 'host/rules.ts', 'host/store.ts', 'host/controller.ts'];
    for (const file of hostFiles) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      expect(content, `${file} must not import bot-collaboration`).not.toMatch(importPattern('@byok-sdk/bot-collaboration'));
    }
  });

  it('enforces ADR-059 D8 per-watch 1-open-Turn bound via isTurnOpen, holds extra hits locally, and drains sequentially on settle', async () => {
    const dbPath = tempDbPath();
    const watchA = newWatchId('open-bound-a');
    const watchB = newWatchId('open-bound-b');
    const store = new WatchPluginStore(dbPath);
    try {
      store.applyWatchWrite('bot-1', { watchId: watchA, version: 1, config: CONFIG, state: 'active' }, 1);
      store.applyWatchWrite('bot-1', { watchId: watchB, version: 1, config: { ...CONFIG, title: 'Alibaba below 90' }, state: 'active' }, 2);

      const openTurns = new Set<string>();
      const hostTurns = makeIdempotentHostTurns();
      const basePort = hostTurns.port();
      const ctrl = createWatchHitController({
        store,
        catalog: CATALOG,
        host: {
          ...basePort,
          startBotTurn: async input => {
            const id = await basePort.startBotTurn(input);
            openTurns.add(id);
            return id;
          },
          isTurnOpen: turnId => openTurns.has(turnId),
        },
      });

      // Page 1: Watch A gets turn-1 (now open).
      await ctrl.ingestPage(BINDING.bindingId, [makeHit(watchA, 1)]);
      expect(hostTurns.created).toHaveLength(1);
      expect(store.latestHitTurnId(watchA)).toBe('turn-1');

      // Page 2 while turn-1 is still open: Watch A seq 2 stays held locally, while Watch B gets turn-2 immediately.
      await ctrl.ingestPage(BINDING.bindingId, [makeHit(watchA, 2), makeHit(watchB, 3)]);
      expect(hostTurns.created).toHaveLength(2);
      expect(store.latestHitTurnId(watchB)).toBe('turn-2');
      expect(store.pendingTurnGroups().map(g => g.watchId)).toEqual([watchA]);

      // Page 3 while turn-1 is still open: Watch A seq 4 also queues locally without starting a concurrent Turn.
      await ctrl.ingestPage(BINDING.bindingId, [makeHit(watchA, 4)]);
      expect(hostTurns.created).toHaveLength(2);
      expect(store.pendingTurnGroups().map(g => g.watchId)).toEqual([watchA, watchA]);

      // turn-1 concludes -> recover() drains ONLY the oldest queued group (seq 2 -> turn-3), keeping seq 4 held until turn-3 concludes.
      openTurns.delete('turn-1');
      expect(await ctrl.recover()).toBe(1);
      expect(hostTurns.created).toHaveLength(3);
      expect(store.latestHitTurnId(watchA)).toBe('turn-3');
      expect(store.pendingTurnGroups().map(g => g.watchId)).toEqual([watchA]);

      // turn-3 concludes -> recover() drains seq 4 -> turn-4.
      openTurns.delete('turn-3');
      expect(await ctrl.recover()).toBe(1);
      expect(hostTurns.created).toHaveLength(4);
      expect(store.latestHitTurnId(watchA)).toBe('turn-4');
      expect(store.pendingTurnGroups()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('acks Worker only through the highest contiguous committed seq when one watch holds behind an open Turn, survives restart, and flushes ack on settle (F1)', async () => {
    const dbPath = tempDbPath();
    const inboxKey = generateWatchInboxKey();
    const watchA = newWatchId('f1-watch-a');
    const watchB = newWatchId('f1-watch-b');
    const openTurns = new Set<string>();
    const hostTurns = makeIdempotentHostTurns();
    const makeHostPort = () => {
      const base = hostTurns.port();
      return {
        ...base,
        startBotTurn: async (input: { botId: string; key: string; request: string; authority: 'outside' }) => {
          const id = await base.startBotTurn(input);
          openTurns.add(id);
          return id;
        },
        isTurnOpen: (turnId: string) => openTurns.has(turnId),
      };
    };

    // Seed Watch A with an already-open prior Turn (seq 1 on gen 1 -> turn-1), then push mixed page [B:2, A:3(held), B:4].
    const worker = makeFakeWorkerInbox(BINDING, [makeHit(watchA, 1)]);
    const store1 = new WatchPluginStore(dbPath);
    store1.applyWatchWrite('bot-1', { watchId: watchA, version: 1, config: CONFIG, state: 'active' }, 1);
    store1.applyWatchWrite('bot-1', { watchId: watchB, version: 1, config: { ...CONFIG, title: 'Watch B' }, state: 'active' }, 2);
    const ctrl1 = createWatchHitController({ store: store1, catalog: CATALOG, host: makeHostPort() });
    const reader1 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: hits => ctrl1.ingestPage(BINDING.bindingId, hits),
      onAck: through => { ctrl1.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });
    await reader1.drain();
    expect(worker.acks).toEqual([1]);
    expect(hostTurns.created).toHaveLength(1); // turn-1 open on watchA

    // Page with Watch B (seq 2), Watch A (seq 3, held because turn-1 is open), Watch B (seq 4, grouped with seq 2 into one Turn for B).
    worker.push(makeHit(watchB, 2), makeHit(watchA, 3), makeHit(watchB, 4));
    await reader1.drain();

    // Watch B gets turn-2 immediately, while Worker ack stops at seq 2 (seq 3 and seq 4 stay unacked on Worker!).
    expect(hostTurns.created).toHaveLength(2);
    expect(worker.acks).toEqual([1, 2]);
    expect(worker.remaining().map(h => h.seq)).toEqual([3, 4]);
    expect(store1.hits().map(h => [h.seq, h.disposition, h.turnCommitted, h.ackedAt !== undefined])).toEqual([
      [1, 'turn', true, true],
      [2, 'turn', true, true],
      [3, 'pending', false, false],
      [4, 'turn', true, false],
    ]);
    store1.close();

    // Restart while turn-1 is STILL open: redelivery of [3, 4] creates ZERO duplicate Turns and does NOT ack past 2!
    const store2 = new WatchPluginStore(dbPath);
    const ctrl2 = createWatchHitController({ store: store2, catalog: CATALOG, host: makeHostPort() });
    const reader2 = createWatchInboxReader({
      binding: BINDING,
      inboxKey,
      fetch: worker.fetch,
      commit: hits => ctrl2.ingestPage(BINDING.bindingId, hits),
      onAck: through => { ctrl2.markAcked(BINDING.bindingId, BINDING.generation, through); },
    });
    await reader2.drain();
    expect(hostTurns.created).toHaveLength(2);
    expect(worker.acks).toEqual([1, 2]);
    expect(worker.remaining().map(h => h.seq)).toEqual([3, 4]);

    // Now turn-1 settles -> recover() commits Watch A seq 3 (turn-3) -> ackThrough flushes through 4!
    openTurns.delete('turn-1');
    expect(await ctrl2.recover()).toBe(1);
    expect(hostTurns.created).toHaveLength(3);
    const through = ctrl2.contiguousAckThrough(BINDING.bindingId, BINDING.generation);
    expect(through).toBe(4);
    await reader2.ackThrough(through);
    expect(worker.acks).toEqual([1, 2, 4]);
    expect(worker.remaining()).toEqual([]);
    expect(store2.hits().every(h => h.turnCommitted && h.ackedAt !== undefined)).toBe(true);
    store2.close();
  });

  it('revalidates unattempted held hit groups before admission (removed/paused/superseded/bot_inactive) while keeping idempotent replay for crash-interrupted groups (F5)', async () => {
    const dbPath = tempDbPath();
    const wRemoved = newWatchId('f5-removed');
    const wPaused = newWatchId('f5-paused');
    const wSuperseded = newWatchId('f5-superseded');
    const wInactive = newWatchId('f5-inactive');
    const wCrashed = newWatchId('f5-crashed');

    const store = new WatchPluginStore(dbPath);
    for (const [id, botId] of [
      [wRemoved, 'bot-1'],
      [wPaused, 'bot-1'],
      [wSuperseded, 'bot-1'],
      [wInactive, 'bot-off'],
      [wCrashed, 'bot-1'],
    ] as const) {
      store.applyWatchWrite(botId, { watchId: id, version: 1, config: CONFIG, state: 'active' }, 1);
    }

    const openTurns = new Set<string>();
    const activeBots = new Set(['bot-1', 'bot-off']);
    const hostTurns = makeIdempotentHostTurns();
    const base = hostTurns.port();
    const ctrl = createWatchHitController({
      store,
      catalog: CATALOG,
      host: {
        isBotActive: botId => activeBots.has(botId),
        isTurnOpen: turnId => openTurns.has(turnId),
        startBotTurn: async input => {
          const id = await base.startBotTurn(input);
          openTurns.add(id);
          return id;
        },
      },
    });

    // Seed one open Turn per watch (seq 1..4).
    await ctrl.ingestPage(BINDING.bindingId, [
      makeHit(wRemoved, 1),
      makeHit(wPaused, 2),
      makeHit(wSuperseded, 3),
      makeHit(wInactive, 4),
    ]);
    expect(hostTurns.created).toHaveLength(4);

    // Next hits (seq 5..8) are held locally with attemptStarted = false.
    await ctrl.ingestPage(BINDING.bindingId, [
      makeHit(wRemoved, 5),
      makeHit(wPaused, 6),
      makeHit(wSuperseded, 7),
      makeHit(wInactive, 8),
    ]);
    expect(hostTurns.created).toHaveLength(4);
    expect(store.pendingTurnGroups().every(g => g.attemptStarted === false)).toBe(true);

    // Mutate state while seq 5..8 are still held unattempted.
    store.applyWatchWrite('bot-1', { watchId: wRemoved, version: 1, config: CONFIG, state: 'removed' }, 10);
    store.applyWatchWrite('bot-1', { watchId: wPaused, version: 1, config: CONFIG, state: 'paused' }, 11);
    store.applyWatchWrite('bot-1', { watchId: wSuperseded, version: 2, config: { ...CONFIG, title: 'v2' }, state: 'active' }, 12);
    activeBots.delete('bot-off');

    // Open turns settle -> recover() abandons all 4 stale unattempted groups with ZERO new startBotTurn calls!
    openTurns.clear();
    expect(await ctrl.recover()).toBe(0);
    expect(hostTurns.created).toHaveLength(4);
    expect(store.pendingTurnGroups()).toEqual([]);
    expect(store.contiguousCommittedSeq(BINDING.bindingId, 1)).toBe(8);
    expect(store.hits().filter(h => h.seq >= 5).map(h => [h.seq, h.disposition, h.turnCommitted])).toEqual([
      [5, 'removed', true],
      [6, 'paused', true],
      [7, 'superseded', true],
      [8, 'bot_inactive', true],
    ]);

    // Contrast: crash AFTER Host startBotTurn creates turn-5 BEFORE commitTurnGroup (attemptStarted = true).
    // Even if the watch is paused before restart, recovery replays idempotently to reconcile turn-5!
    const crashCtrl = createWatchHitController({
      store,
      catalog: CATALOG,
      host: {
        isBotActive: () => true,
        startBotTurn: async input => {
          await base.startBotTurn(input);
          throw new Error('CRASH_AFTER_ADMISSION');
        },
      },
    });
    await expect(crashCtrl.ingestPage(BINDING.bindingId, [makeHit(wCrashed, 9)])).rejects.toThrow('CRASH_AFTER_ADMISSION');
    expect(store.pendingTurnGroups()).toMatchObject([{ watchId: wCrashed, attemptStarted: true }]);
    store.applyWatchWrite('bot-1', { watchId: wCrashed, version: 1, config: CONFIG, state: 'paused' }, 20);

    expect(await ctrl.recover()).toBe(1);
    expect(hostTurns.created).toHaveLength(5); // Same turn-5 reconciled, no duplicate created
    expect(store.hits(wCrashed)[0]).toMatchObject({ seq: 9, disposition: 'turn', turnId: 'turn-5', turnCommitted: true });
    store.close();
  });

  it('orders latestHitTurnId by monotonic local commit sequence across disconnect/reconnect with lower seq (F6)', async () => {
    const dbPath = tempDbPath();
    const watchId = newWatchId('f6-reconnect');
    const store = new WatchPluginStore(dbPath);
    try {
      store.applyWatchWrite('bot-1', { watchId, version: 1, config: CONFIG, state: 'active' }, 1);
      const openTurns = new Set<string>();
      const hostTurns = makeIdempotentHostTurns();
      const base = hostTurns.port();
      // Pin clock to the SAME timestamp to prove ordering does not rely on wall clock or seq/generation!
      const ctrl = createWatchHitController({
        store,
        catalog: CATALOG,
        now: () => 1_700_000_000_000,
        host: {
          ...base,
          startBotTurn: async input => {
            const id = await base.startBotTurn(input);
            openTurns.add(id);
            return id;
          },
          isTurnOpen: turnId => openTurns.has(turnId),
        },
      });

      // Old binding commits high seq = 50 -> turn-1, which then concludes.
      await ctrl.ingestPage('binding-old', [makeHit(watchId, 50, { generation: 2 })]);
      expect(store.latestHitTurnId(watchId)).toBe('turn-1');
      openTurns.delete('turn-1');

      // Disconnect + reconnect creates a new binding with generation 1, seq = 1 -> turn-2 (STILL OPEN).
      await ctrl.ingestPage('binding-new', [makeHit(watchId, 1, { generation: 1 })]);
      expect(store.latestHitTurnId(watchId)).toBe('turn-2');

      // Next hit on the new binding (seq = 2) MUST be held while turn-2 is open (never bypassed by concluded turn-1!).
      await ctrl.ingestPage('binding-new', [makeHit(watchId, 2, { generation: 1 })]);
      expect(hostTurns.created).toHaveLength(2);
      expect(store.pendingTurnGroups().map(g => g.watchId)).toEqual([watchId]);
      expect(store.contiguousCommittedSeq('binding-new', 1)).toBe(1);
    } finally {
      store.close();
    }
  });

  it('defers unattempted held hits while a watch_pending_writes pause/update is unresolved and revalidates once reconciled, while preserving crash-interrupted replay (R2)', async () => {
    const dbPath = tempDbPath();
    const watchA = newWatchId('r2-pause-pending');
    const watchCrashed = newWatchId('r2-crashed-pending');
    const store = new WatchPluginStore(dbPath);
    try {
      store.applyWatchWrite('bot-1', { watchId: watchA, version: 1, config: CONFIG, state: 'active' }, 1);
      store.applyWatchWrite('bot-1', { watchId: watchCrashed, version: 1, config: CONFIG, state: 'active' }, 2);

      const openTurns = new Set<string>();
      const hostTurns = makeIdempotentHostTurns();
      const base = hostTurns.port();
      const ctrl = createWatchHitController({
        store,
        catalog: CATALOG,
        host: {
          ...base,
          startBotTurn: async input => {
            const id = await base.startBotTurn(input);
            openTurns.add(id);
            return id;
          },
          isTurnOpen: turnId => openTurns.has(turnId),
        },
      });

      // Hit seq 1 opens turn-1 on watchA; hit seq 2 arrives while turn-1 is open and stays held unattempted.
      await ctrl.ingestPage(BINDING.bindingId, [makeHit(watchA, 1)]);
      await ctrl.ingestPage(BINDING.bindingId, [makeHit(watchA, 2)]);
      expect(hostTurns.created).toHaveLength(1);
      expect(ctrl.contiguousAckThrough(BINDING.bindingId, 1)).toBe(1);

      // Pause write loses its receipt: watch_pending_writes holds paused while watch_settings is still active.
      store.putPendingWrite({
        watchId: watchA, botId: 'bot-1', action: 'watch_pause', version: 1, config: CONFIG, targetState: 'paused', createdAt: 10,
      });

      // turn-1 concludes -> recover() MUST NOT admit seq 2 against stale active watch_settings and MUST NOT advance ack!
      openTurns.delete('turn-1');
      expect(await ctrl.recover()).toBe(0);
      expect(hostTurns.created).toHaveLength(1);
      expect(ctrl.contiguousAckThrough(BINDING.bindingId, 1)).toBe(1);
      expect(store.hits(watchA)[1]).toMatchObject({ seq: 2, disposition: 'pending', turnCommitted: false });

      // /v1/status reconciles that the pause landed -> recover() abandons seq 2 as 'paused' and unblocks ack through 2!
      store.completePendingWrite(watchA, { catalog: CATALOG, isBotActive: () => true, now: 20 });
      expect(await ctrl.recover()).toBe(0);
      expect(hostTurns.created).toHaveLength(1);
      expect(ctrl.contiguousAckThrough(BINDING.bindingId, 1)).toBe(2);
      expect(store.hits(watchA)[1]).toMatchObject({ seq: 2, disposition: 'paused', turnCommitted: true });

      // Contrast: a group whose Host admission ALREADY started before a crash (attemptStarted = true) still replays
      // idempotently even if a pending write is present so the already-created Host Turn reconciles locally.
      const crashCtrl = createWatchHitController({
        store,
        catalog: CATALOG,
        host: {
          isBotActive: () => true,
          startBotTurn: async input => {
            await base.startBotTurn(input);
            throw new Error('CRASH_AFTER_ADMIT');
          },
        },
      });
      await expect(crashCtrl.ingestPage(BINDING.bindingId, [makeHit(watchCrashed, 3)])).rejects.toThrow('CRASH_AFTER_ADMIT');
      store.putPendingWrite({
        watchId: watchCrashed, botId: 'bot-1', action: 'watch_pause', version: 1, config: CONFIG, targetState: 'paused', createdAt: 30,
      });
      expect(await ctrl.recover()).toBe(1);
      expect(store.hits(watchCrashed)[0]).toMatchObject({ seq: 3, disposition: 'turn', turnId: 'turn-2', turnCommitted: true });
    } finally {
      store.close();
    }
  });

  it('scopes pending-write deferral by (bindingId, generation, watchId) so an abandoned old-binding group never blocks fresh hits (#502 GK-003)', async () => {
    const dbPath = tempDbPath();
    const watchA = newWatchId('gk502-003-scoped');
    const store = new WatchPluginStore(dbPath);
    try {
      store.applyWatchWrite('bot-1', { watchId: watchA, version: 1, config: CONFIG, state: 'active' }, 1);
      // Old binding has an unattempted pending hit group + a pending pause write scoped to (oldBinding, gen 1).
      const oldBinding = '1111111111111111';
      const newBinding = '2222222222222222';
      store.recordInboxPage(oldBinding, [makeHit(watchA, 1)], { catalog: CATALOG, isBotActive: () => true, now: 10 });
      store.putPendingWrite({
        watchId: watchA, botId: 'bot-1', action: 'watch_pause', version: 1, config: CONFIG, targetState: 'paused',
        bindingId: oldBinding, generation: 1, createdAt: 11,
      });

      const hostTurns = makeIdempotentHostTurns();
      const ctrl = createWatchHitController({ store, catalog: CATALOG, host: hostTurns.port() });

      // Fresh hit on newBinding for the SAME watchId MUST NOT be blocked by oldBinding's deferred group!
      const res = await ctrl.ingestPage(newBinding, [makeHit(watchA, 1)]);
      expect(res.ackThrough).toBe(1);
      expect(hostTurns.created).toHaveLength(1);
      expect(ctrl.contiguousAckThrough(newBinding, 1)).toBe(1);
      expect(ctrl.contiguousAckThrough(oldBinding, 1)).toBe(0); // Old group remains safely deferred!

      // Retiring with bindingId = undefined clears abandoned pending writes even when binding record was lost/damaged.
      expect(store.retirePendingWritesForBinding(undefined, { catalog: CATALOG, isBotActive: () => true, now: 20 })).toBe(1);
      expect(store.pendingWrites()).toEqual([]);
    } finally {
      store.close();
    }
  });
});
