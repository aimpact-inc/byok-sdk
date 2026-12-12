import { expect, it } from 'vitest';
import { WATCH_PUSH_FANOUT_MAX, type WatchCatalog, type WatchConfig } from '@byok-sdk/protocol/watch';
import {
  admitWatchDecision,
  applyWatchWrite,
  materializeWatchTurns,
  proposeWatch,
  recordWatchHits,
  watchContextPack,
  watchesOf,
  watchRequest,
  watchThreadId,
  type Watch,
  type WatchContext,
  type WatchStateRows,
} from './watches.js';
import { outcomeOffer, systemPrompt, SYSTEM_PROMPT, SYSTEM_PROMPT_MAX } from './schema.js';
import { addMainThread, addThread, ownerThreadId } from './threads.js';
import { json, type Turn } from './turn.js';

const CATALOG: WatchCatalog = [
  {
    id: 'fx', label: 'USD/HKD', unit: 'HKD', tz: 'UTC', params: {}, secrets: [],
    channel: { mode: 'do_alarm_pull', cadence: '1m', calendar: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], sessions: [{ from: '00:00', to: '24:00' }] } },
  },
  {
    id: 'push-fx', label: 'FX Alert', unit: 'HKD', tz: 'Asia/Hong_Kong',
    params: { pair: { type: 'string', maxLength: 8 } },
    secrets: ['FX_WEBHOOK_SECRET'],
    channel: {
      mode: 'signed_vendor_push',
      vendor: 'acme-feed',
      auth: { scheme: 'hmac-sha256', currentSecret: 'FX_WEBHOOK_SECRET', previousSecret: 'FX_WEBHOOK_SECRET_OLD' },
      eventIdStrategy: 'vendor_event_id',
      replayWindowSec: 300,
      maxClockSkewSec: 60,
    },
  },
];
const CONFIG: WatchConfig = { title: 'Peg', source: { id: 'fx', params: {} }, condition: { op: 'gt', value: 7.85 }, every: '1m', window: 'source', sustain: 1, cooldown: '15m' };
const PUSH_CONFIG: WatchConfig = { title: 'Push peg', source: { id: 'push-fx', params: { pair: 'USDHKD' } }, condition: { op: 'gt', value: 7.85 }, sustain: 1, cooldown: '15m' };

function rows(): WatchStateRows {
  const state: WatchStateRows = { turns: {}, budgets: {}, threads: {}, threadViews: {}, reactions: {}, cards: {}, rejected: [], team: { bots: { b: { archived: false } } } };
  addMainThread(state, 'b', 0);
  return state;
}
const publish = (): void => {};

it('D1, D9: one rule writes the watch row; a stale version changes nothing and a remove closes through the caller', () => {
  const state = rows(), closed: string[] = [];
  applyWatchWrite(state, 'b', { watchId: 'w', version: 2, config: CONFIG, state: 'active' }, 5, publish, id => closed.push(id));
  expect(state.threads[watchThreadId('b', 'w')]).toMatchObject({ origin: 'watch', title: 'Peg', state: 'open', createdAt: 5 });
  applyWatchWrite(state, 'b', { watchId: 'w', version: 1, config: { ...CONFIG, title: 'Old' }, state: 'paused' }, 6, publish, id => closed.push(id));
  expect(watchesOf(state).rows.w).toMatchObject({ version: 2, state: 'active' });
  applyWatchWrite(state, 'b', { watchId: 'w', version: 3, config: { ...CONFIG, title: 'New peg' }, state: 'active' }, 7, publish, id => closed.push(id));
  expect(state.threads[watchThreadId('b', 'w')]!.title).toBe('New peg');
  applyWatchWrite(state, 'b', { watchId: 'w', version: 3, config: CONFIG, state: 'removed' }, 8, publish, id => closed.push(id));
  expect(closed).toEqual([watchThreadId('b', 'w')]);
  applyWatchWrite(state, 'b', { watchId: 'w', version: 4, config: CONFIG, state: 'active' }, 9, publish, id => closed.push(id));
  expect(watchesOf(state).rows.w).toMatchObject({ version: 3, state: 'removed' });
});

it('D6: a resend and an older generation are no-ops; a newer generation starts its own cursor', () => {
  const state = rows();
  applyWatchWrite(state, 'b', { watchId: 'w', version: 1, config: CONFIG, state: 'active' }, 0, publish, () => {});
  const facts = { hasIntent: () => false, catalog: CATALOG };
  const hit = (generation: number, seq: number) => ({ generation, seq, watchId: 'w', version: 1, checkedAt: 2, asOf: 1, value: 8, previous: null });
  expect(recordWatchHits(state, 'bind', [hit(1, 1), hit(1, 2)], facts, publish)).toBe(2);
  expect(recordWatchHits(state, 'bind', [hit(1, 2)], facts, publish)).toBe(0);
  expect(recordWatchHits(state, 'bind', [hit(2, 1)], facts, publish)).toBe(1);
  expect(watchesOf(state).cursors).toEqual({ 'bind:2': 1 });
  // The generation 1 cursor is gone, and a replayed generation 1 page is still a no-op.
  expect(recordWatchHits(state, 'bind', [hit(1, 1), hit(1, 3)], facts, publish)).toBe(0);
  expect(watchesOf(state).cursors).toEqual({ 'bind:2': 1 });
  // One open watch Turn, which has no intent yet, so it took all three hits.
  expect(Object.values(state.turns).map(turn => turn.request.match(/^- /gm)?.length)).toEqual([3]);
});

it('D7: a waiting hit is checked again, so a Turn never renders it with another version or a paused watch', () => {
  const state = rows(), published: [string, unknown][] = [];
  const record = (key: string, value: unknown) => { published.push([key, value]); };
  applyWatchWrite(state, 'b', { watchId: 'w', version: 1, config: CONFIG, state: 'active' }, 0, publish, () => {});
  const hit = (seq: number, version = 1) => ({ generation: 1, seq, watchId: 'w', version, checkedAt: 2, asOf: 1, value: 8, previous: null });
  let frozen = false;
  const facts = { hasIntent: () => frozen, catalog: CATALOG };
  recordWatchHits(state, 'bind', [hit(1)], facts, record);
  const [turn] = Object.values(state.turns);
  frozen = true;
  recordWatchHits(state, 'bind', [hit(2)], facts, record);
  expect(Object.keys(watchesOf(state).hits)).toHaveLength(2);
  // An update settles while hit 2 waits behind the frozen Turn: hit 2 is superseded, not rendered with the new config.
  applyWatchWrite(state, 'b', { watchId: 'w', version: 2, config: { ...CONFIG, title: 'New peg' }, state: 'active' }, 3, publish, () => {});
  materializeWatchTurns(state, facts, record);
  expect(Object.values(watchesOf(state).hits).map(row => row.seq)).toEqual([1]);
  expect(published.at(-1)).toEqual([expect.stringMatching(/^watch-hit:/), expect.objectContaining({ seq: 2, disposition: 'superseded' })]);
  // A new-version hit does not join the unfrozen Turn that still holds a version 1 hit.
  frozen = false;
  recordWatchHits(state, 'bind', [hit(3, 2)], facts, record);
  expect(Object.values(state.turns)).toHaveLength(1);
  expect(turn!.request).toContain('Watch hit: Peg');
  expect(watchesOf(state).hits[Object.keys(watchesOf(state).hits).find(id => watchesOf(state).hits[id]!.seq === 3)!]!.turnId).toBeUndefined();
  // Pausing drops the waiting hit.
  applyWatchWrite(state, 'b', { watchId: 'w', version: 2, config: { ...CONFIG, title: 'New peg' }, state: 'paused' }, 4, publish, () => {});
  materializeWatchTurns(state, facts, record);
  expect(Object.values(watchesOf(state).hits).map(row => row.seq)).toEqual([1]);
  expect(published.at(-1)![1]).toMatchObject({ seq: 3, disposition: 'paused' });
});

it('D7: the hit request holds only confirmed config, catalog text and numbers, with the data time', () => {
  const watch: Watch = { id: 'w', botId: 'b', threadId: 't', version: 1, config: CONFIG, state: 'active', createdAt: 0 };
  const text = watchRequest(watch, CATALOG[0], [{ id: 'h', bindingId: 'x', generation: 1, seq: 1, watchId: 'w', version: 1, checkedAt: Date.UTC(2026, 11, 4, 3, 5),
    asOf: Date.UTC(2026, 11, 4, 3, 4), value: 7.86, previous: 7.84 }]);
  expect(text).toBe([
    'Watch hit: Peg',
    'Source: USD/HKD. Condition: above 7.85 HKD; sustain 1, cooldown 15m.',
    'Hits, oldest first:',
    '- 7.86 HKD (previous check 7.84), data as of 2026-12-04 03:04 UTC, checked 2026-12-04 03:05 UTC',
    'Data as of 2026-12-04 03:04 UTC. State this data time in your reply.',
    'This Turn can reply, ask the owner with ask_user, or open an analysis thread with open_thread.',
  ].join('\n'));
});

it('D9: K8 owns the watch branch names and the watch guidance; the longest prompt bounds the instruction minimum', () => {
  expect(() => outcomeOffer({ confirmable: [{ action: 'watch_create', draft: { type: 'object' }, runDeadlineMs: 60_000 }] })).toThrow("K8's own watch branch");
  expect(SYSTEM_PROMPT).not.toContain('watch');
  expect(systemPrompt(undefined, 'connected')).toContain('Propose watch_create');
  expect(systemPrompt(undefined, 'none')).toContain('With connection none');
  for (const role of ['coordinator', 'executor'] as const) {
    for (const connection of ['connected', 'none', 'upgrade_needed'] as const) {
      expect(Buffer.byteLength(SYSTEM_PROMPT_MAX)).toBeGreaterThanOrEqual(Buffer.byteLength(systemPrompt(undefined, connection, role)));
    }
  }
});

it('an executor signed-push create opens a card immediately and refuses fanout above WATCH_PUSH_FANOUT_MAX', () => {
  const state = rows();
  for (let i = 0; i < WATCH_PUSH_FANOUT_MAX; i += 1) {
    const botId = `bot-${i}`;
    (state.team.bots as Record<string, { archived: boolean }>)[botId] = { archived: false };
    addMainThread(state, botId, 0);
  }
  const thread = addThread(state, { id: ownerThreadId('b', 'push'), botId: 'b', title: 'Watch setup', origin: 'owner', createdAt: 0 });
  const turn: Turn = { id: 't1', root: 't1', source: 'user', request: 'watch', botId: 'b', threadId: thread.id, ordinal: 1, status: 'processing', authority: 'owner' };
  state.turns.t1 = turn;
  const ctx: WatchContext = {
    connection: 'connected',
    bots: ['b', ...Array.from({ length: WATCH_PUSH_FANOUT_MAX }, (_, i) => `bot-${i}`)],
    secrets: { FX_WEBHOOK_SECRET: 'in_worker' }, // optional FX_WEBHOOK_SECRET_OLD omitted on purpose
    catalog: CATALOG,
    hostBranches: [],
  };

  // Push watch_create opens card immediately with pushPath preview and 0 queued dry-run checks.
  const card = proposeWatch(state, turn, 'task-1', 0, { action: 'watch_create', summary: 'Push watch', draft: json({ config: PUSH_CONFIG }) }, ctx, 100, publish);
  expect(card).toBeDefined();
  expect(state.cards[card!.id]).toMatchObject({ state: 'pending', turnId: turn.id });
  expect(watchesOf(state).checks).toEqual({});
  expect(card!.watch?.preview).toMatchObject({
    pushPath: '/v1/push/push-fx',
    vendor: 'acme-feed',
    usage: { pushWatchCount: 1, checksPerDay: 0 },
  });

  // Settle 32 push watches across Bots on the same (sourceId, params) tuple -> 33rd proposal & decision fail with watch_push_fanout_limit.
  delete state.cards[card!.id];
  for (let i = 0; i < WATCH_PUSH_FANOUT_MAX; i += 1) {
    applyWatchWrite(state, `bot-${i}`, { watchId: `pw-${i}`, version: 1, config: PUSH_CONFIG, state: 'active' }, 10 + i, publish, () => {});
  }
  expect(() => proposeWatch(state, turn, 'task-over', 0, { action: 'watch_create', summary: 'Over', draft: json({ config: PUSH_CONFIG }) }, ctx, 200, publish))
    .toThrow(/watch_push_fanout_limit/);
  // Updating an existing watch in the 32-watch tuple still passes; confirming a race card that would become #33 fails admitWatchDecision.
  const t0: Turn = { id: 'tb0', root: 'tb0', source: 'user', request: 'upd', botId: 'bot-0', threadId: 'main:bot-0', ordinal: 1, status: 'processing', authority: 'owner' };
  state.turns.tb0 = t0;
  const updateCard = proposeWatch(state, t0, 'task-upd', 0, {
    action: 'watch_update', summary: 'Update pw-0', draft: json({ watchId: 'pw-0', config: { ...PUSH_CONFIG, title: 'Updated' } }),
  }, ctx, 200, publish);
  expect(updateCard).toBeDefined();
  expect(() => admitWatchDecision(state, updateCard!)).not.toThrow();
  expect(() => admitWatchDecision(state, card!)).toThrow(/watch_push_fanout_limit/);

  // ContextPack emits channel metadata and omits every/window on push watch rows.
  applyWatchWrite(state, 'b', { watchId: 'pull-1', version: 1, config: CONFIG, state: 'active' }, 300, publish, () => {});
  const pack = watchContextPack(state, 'bot-0', ctx);
  expect(pack.sources).toEqual([
    expect.objectContaining({ id: 'fx', tz: 'UTC', channel: expect.objectContaining({ mode: 'do_alarm_pull', cadence: '1m' }) }),
    expect.objectContaining({ id: 'push-fx', tz: 'Asia/Hong_Kong', channel: { mode: 'signed_vendor_push', vendor: 'acme-feed' }, secrets: [{ name: 'FX_WEBHOOK_SECRET', state: 'in_worker' }] }),
  ]);
  expect(pack.watches[0]).not.toHaveProperty('every');
  expect(pack.watches[0]).not.toHaveProperty('window');
  expect(watchContextPack(state, 'b', ctx).watches[0]).toMatchObject({ every: '1m', window: 'source' });
});

it('an executor pull create waits for its dry run before opening a card', () => {
  const state = rows();
  const thread = addThread(state, { id: ownerThreadId('b', 'pull'), botId: 'b', title: 'Watch setup', origin: 'owner', createdAt: 0 });
  const turn: Turn = { id: 't1', root: 't1', source: 'user', request: 'watch', botId: 'b', threadId: thread.id, ordinal: 1, status: 'processing', authority: 'owner' };
  state.turns[turn.id] = turn;
  const ctx: WatchContext = { connection: 'connected', bots: ['b'], catalog: CATALOG, secrets: {}, hostBranches: [] };

  expect(proposeWatch(state, turn, 'task-1', 0, { action: 'watch_create', summary: 'Pull watch', draft: json({ config: CONFIG }) }, ctx, 100, publish)).toBeUndefined();
  expect(Object.values(watchesOf(state).checks)).toEqual([expect.objectContaining({ turnId: turn.id, config: CONFIG })]);
  expect(state.cards).toEqual({});
});
