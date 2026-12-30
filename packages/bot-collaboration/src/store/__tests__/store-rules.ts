/**
 * What the store of the Bots promises, on any database.
 *
 * `sqlite.test.ts` runs it here, where a change of the package runs it without a service. `packages/store` runs it on
 * Postgres, because its tests have one: see `bots.test.ts` there.
 */
import { Home } from '@byok-sdk/host';
import { agentId, installationId } from '@byok-sdk/kernel';
import { NEWEST_FIRST, type RowChange } from '@byok-sdk/store';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { botId, cardId, personId, questionId, threadId, turnId } from '../../ids.js';
import {
  ACTIVE_THREADS_MAX, CARD_MS, DEFAULT_ANSWER_MIN_MS, DEFAULT_LIMITS, DIRECT_OWNER, REPORT_MS, REVIEW_AFTER_MS, WORKERS_PER_BOT,
  type Thread, nextTurn, threadStatus, toPrompt, toTitle,
} from '../../rules/index.js';
import type { Intent } from '../index.js';
import { CARDS, QUESTIONS, ROUTINES, RULES, TURNS } from '../rows.js';
import { type Table, allDue, newest } from '../table.js';
import {
  BOT, type Host, IMPOSSIBLE, MAIL, OFFERED, OWNER, type StoreDatabase, action, acts, answered, cancels, creates, decides, forwards, goesOn,
  handsOut, imageOf, opens, passesOn, question, reacts, refusedWith, send, stage, stands, tells, tellsMain,
} from './stage.js';

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;

export function runBotStoreRules(name: string, open: () => Promise<StoreDatabase>): void {
  describe(`store of the Bots [${name}]`, () => {
    let database: StoreDatabase;
    beforeAll(async () => {
      database = await open();
    });
    afterAll(() => database?.dispose());

    const tenants = new Set<string>();
    /** Two processes of a Host. `work` is an open thread in which the turn `t1` waits. */
    async function begin(tenant: string, ...intents: readonly Intent[]): Promise<readonly [Host, Host]> {
      if (tenants.has(tenant)) throw new Error(`Two tests use the tenant ${tenant}`);
      tenants.add(tenant);
      const hosts = await stage(database, tenant);
      await hosts[0].all(intents);
      return hosts;
    }
    const working = (tenant: string) => begin(tenant, opens('work'), send('work', 't1'));

    describe('a turn and its run', () => {
      it('writes the start of a turn and its run in one commit, or nothing', async () => {
        const [host] = await working('start');
        const rows = [['bot.thread', 'work'], ['bot.root', 't1'], ['bot.run', 't1'], ['bot.slots', 'bot/bot'], host.deviceSlots] as const;
        const before = await host.versions(...rows);
        expect(before).toEqual([2, 1, null, null, null, 0]);
        await expect(host.start('work', 't1', 1, { beside: [IMPOSSIBLE] })).rejects.toMatchObject({ code: 'object_not_here' });
        expect(await host.versions(...rows)).toEqual(before);
        expect(await host.run('t1')).toBeNull();

        const product: RowChange = { area: 'product', key: 'told', expected: null, body: '1' };
        expect(await host.start('work', 't1', 1, { beside: [product] })).toEqual({ kind: 'run' });
        // Among them the message to the device. The limits of the root count from the claim.
        expect(await host.versions(...rows, ['product', 'told'])).toEqual([3, 1, 1, 1, 1, 1, 1]);
        const submission = { agent: 'bot', home: { access: 'reader', lane: 'work' }, retry: { delays: [], failures: false } };
        expect((await host.run('t1'))?.submission).toMatchObject(submission);
        expect((await host.thread('work'))?.running).toMatchObject({ turn: 't1', run: 't1', device: host.device, claimedAt: null });
        expect(await host.body(...host.deviceSlots)).toMatchObject({ holders: [{ kind: 'thread', thread: 'work' }] });

        await host.claimed('t1', 5);
        expect((await host.thread('work'))?.running?.claimedAt).toBe(5);
        expect((await host.bots.root(host.tenant, turnId('t1')))?.running).toEqual([{ run: 't1', since: 5 }]);
      });

      it('writes the end of a run and all that follows from it in one commit, or nothing', async () => {
        const [host] = await working('end');
        await host.start('work', 't1');
        await host.claimed('t1');
        const rows = [
          ['bot.thread', 'work'], ['bot.turn_end', 't1'], ['bot.root', 't1'], ['bot.turn', 't2'], ['bot.card', 'c1'],
          ['bot.slots', 'bot/bot'], host.deviceSlots,
        ] as const;
        const before = await host.versions(...rows);
        expect(before).toEqual([4, null, 2, null, null, 1, 1, 1]);
        const says = answered({ asks: [action('c1')], deeds: [goesOn('t2')] });
        host.adds = [IMPOSSIBLE];
        await expect(host.ended('t1', says, 2)).rejects.toMatchObject({ code: 'object_not_here' });
        expect(await host.versions(...rows)).toEqual(before);
        expect((await host.run('t1'))?.phase.phase).toBe('working');

        // The device repeats its report until somebody takes it.
        host.adds = [{ area: 'product', key: 'answer', expected: null, body: '1' }];
        expect(await host.ended('t1', says, 2)).toBe('committed');
        expect(await host.ended('t1', says, 3)).toBe('replayed');
        expect(await host.versions(...rows, ['product', 'answer'])).toEqual([5, 1, 3, 1, 1, 2, 2, 1, 1]);
        expect(await host.turnEnd('t1')).toMatchObject({ at: 2, ending: { kind: 'succeeded' }, claimed: true, refused: [] });
        expect(await queueIn(host, 'work')).toEqual(['t2']);
        expect(await host.body(...host.deviceSlots)).toMatchObject({ holders: [] });
        expect(await host.found({ kind: 'needs_you', bot: BOT })).toEqual(['work']);
      });

      it('keeps the session after a failure, and gives a run that the device did not start one more try', async () => {
        const [host] = await working('failure');
        await host.works('work', 't1');
        await host.call(send('work', 't2'), 2);
        await host.start('work', 't2', 2);
        await host.claimed('t2', 2);
        const failure = { kind: 'run', class: 'tool', reason: null } as const;
        await host.ended('t2', answered({}, { kind: 'failed', failure }), 3, { kind: 'failed', reason: 'x', retryable: false });
        expect((await host.turnEnd('t2'))?.ending).toEqual({ kind: 'failed', failure });

        await host.call(send('work', 't3'), 3);
        const plans: unknown[] = [];
        const start = (run: string) => host.start('work', 't3', 3, { run: run as never }, plan => plans.push(plan));
        await start('try-1');
        await host.ended('try-1', { kind: 'not_started', sessionLost: true }, 4, { kind: 'declined', reason: 'x', retryable: false });
        expect((await host.thread('work'))?.state).toMatchObject({ queue: [{ turn: 't3', tries: 1 }] });
        await start('try-2');
        expect(plans).toEqual([{ kind: 'resume', session: 'session' }, { kind: 'fresh', reset: 'resume_failed' }]);
        // Without a word of the Host about the reason, it is refused.
        await host.ended('try-2', null, 5, { kind: 'declined', reason: 'x', retryable: false });
        expect((await host.turnEnd('t3'))?.ending).toEqual({ kind: 'failed', failure: { kind: 'declined' } });
      });

      it('tells the main thread about work that no device took', async () => {
        const [host] = await begin('expired');
        expect(await host.directs('m1', [handsOut('side', 's1')])).toEqual([]);
        await host.start('side', 's1', 1);
        await host.runs.advance(1_001n);
        expect(await host.turnEnd('s1')).toMatchObject({ ending: { kind: 'failed', failure: { kind: 'expired' } }, claimed: false });
        expect(await host.due('reportsDue')).toEqual([['m1', 1_001 + REPORT_MS]]);
        expect(await host.body(...host.deviceSlots)).toMatchObject({ holders: [] });
      });

      it('ends the turn as failed when its result asks under a name that is in use', async () => {
        const [host] = await working('taken');
        await host.works('work', 't1', { asks: [action('c1')] });
        const card = await host.bots.card(host.tenant, cardId('c1'));
        await host.call(send('work', 't2'));
        await host.start('work', 't2');
        await host.claimed('t2');
        // An error would make the device repeat its report for ever.
        expect(await host.ended('t2', answered({ asks: [action('c1')], deeds: [goesOn('t3')] }), 2)).toBe('committed');
        const failure = { kind: 'run', class: 'output_schema', reason: 'the new id is already used for something else' };
        expect((await host.turnEnd('t2'))?.ending).toEqual({ kind: 'failed', failure });
        expect(host.taken).toMatchObject({ outcome: { kind: 'failed', failure }, text: 'answer', session: 'session' });
        expect(await host.bots.card(host.tenant, cardId('c1'))).toEqual(card);
        expect(await host.turn('t3')).toBeNull();
      });
    });

    describe('races of two Hosts', () => {
      it('starts nothing from an offer that a later message is not in', async () => {
        const [host, other] = await begin('joined');
        await host.directs('m1', [handsOut('a', 'a1'), handsOut('b', 'b1')]);
        await host.works('a', 'a1');
        await host.call(tellsMain('m1', 'n1'), 1 + REPORT_MS);
        await host.works('b', 'b1', {}, 5_000);
        const turnRevision = await host.turnRevision('n1');
        host.between.before = () => other.call(tellsMain('m1', 'n2'), 5_000 + REPORT_MS);
        const start = host.start('main', 'n1', 9_000, { turnRevision });
        await expect(start).rejects.toMatchObject({ code: 'outdated' });
        expect(await host.run('n1')).toBeNull();
        expect((await host.turn('n1'))?.source).toEqual({ kind: 'reports', of: ['a1', 'b1'] });
        expect(await host.start('main', 'n1', 9_000)).toEqual({ kind: 'run' });
      });

      it('writes what a caller has for a turn without a budget with the block of that turn, once, and nothing else', async () => {
        const [host, other] = await working('exhausted');
        const row = (key: string, expected: number | null = null): RowChange => ({ area: 'product', key, expected, body: '{}' });
        const seen: unknown[] = [];
        const exhausted = async (thread: Thread) => {
          seen.push(nextTurn(thread)?.block);
          return [row('blocked', (await host.store.loadRow(host.tenant, 'product', 'blocked'))?.revision ?? null)];
        };
        const more = { limits: { ms: 0, tokens: null }, beside: [row('started')], exhausted };
        const written = [['product', 'started'], ['product', 'blocked'], ['bot.run', 't1']] as const;
        // It has no slot, and is not blocked.
        expect(await host.start('work', 't1', 1, { ...more, deviceLimit: 0 })).toMatchObject({ kind: 'waits' });
        expect((await host.versions(...written)).slice(0, 3)).toEqual([null, null, null]);
        // Somebody else changes the thread before the commit.
        host.between.before = () => other.call({ kind: 'rename_thread', thread: threadId('work'), title: toTitle('Other') });
        expect(await host.start('work', 't1', 2, more)).toEqual({ kind: 'nothing' });
        expect(nextTurn((await host.thread('work'))!)?.block).toEqual({ kind: 'budget_exhausted' });
        expect(seen).toEqual([null, null]);
        expect(await host.start('work', 't1', 3, more)).toEqual({ kind: 'nothing' });
        expect((await host.versions(...written)).slice(0, 3)).toEqual([null, 1, null]);

        // The owner raises the budget, and there is no slot now. Then the turn waits again.
        expect(await host.start('work', 't1', 4, { ...more, limits: DEFAULT_LIMITS, deviceLimit: 0 })).toEqual({ kind: 'nothing' });
        expect(nextTurn((await host.thread('work'))!)?.block).toBeNull();
        await host.call(stands('suspended'), 5);
        expect(await host.start('work', 't1', 6, more)).toEqual({ kind: 'nothing' });
        expect(await queueIn(host, 'work')).toEqual([]);
        expect((await host.versions(...written)).slice(0, 3)).toEqual([null, 1, null]);
      });

      it('never lets the run of a main thread wait for another one', async () => {
        for (const moment of ['queueRead', 'before'] as const) {
          const [host, other] = await begin(`outrun-${moment}`, send('main', 't1'));
          host.between[moment] = () => other.submits('other');
          expect(await host.start('main', 't1')).toEqual({ kind: 'waits', full: 'home' });
          expect(await host.run('t1')).toBeNull();
          expect(await queueIn(host, 'main')).toEqual(['t1']);
        }
      });

      it('gives the run of one start to both Hosts, also after a lost answer', async () => {
        const [host, other] = await working('same-start');
        host.between.before = async () => expect(await other.start('work', 't1')).toEqual({ kind: 'run' });
        expect(await host.start('work', 't1')).toEqual({ kind: 'run' });
        await expect(host.start('work', 't1', 2, { run: 'another' as never })).rejects.toMatchObject(refusedWith('thread_busy'));

        await host.all([opens('side'), send('side', 's1')]);
        host.between.after = () => Promise.reject(new Error('the answer is lost'));
        await expect(host.start('side', 's1')).rejects.toThrow('the answer is lost');
        const before = await host.versions(['bot.thread', 'side'], host.deviceSlots);
        expect(await other.start('side', 's1')).toEqual({ kind: 'run' });
        expect(await host.versions(['bot.thread', 'side'], host.deviceSlots)).toEqual(before);
      });

      it('takes no run id that something else has', async () => {
        const [host] = await working('run-id');
        await host.submits('product');
        await expect(host.start('work', 't1', 1, { run: 'product' as never })).rejects.toMatchObject({ code: 'id_taken' });
        // Nobody but the thread has its lane.
        await host.submits('in-lane', 1, { access: 'reader', lane: threadId('work') });
        await expect(host.start('work', 't1')).rejects.toMatchObject(refusedWith('thread_busy'));
        expect((await host.thread('work'))?.running).toBeNull();
      });

      it('starts nothing for a Bot that stops during the start', async () => {
        const [host, other] = await working('stopped');
        host.between.before = () => other.call(stands('suspended'));
        expect(await host.start('work', 't1')).toEqual({ kind: 'nothing' });
        expect(await host.run('t1')).toBeNull();
        expect((await host.turnEnd('t1'))?.ending).toEqual({ kind: 'cancelled' });
      });

      it('shares the slots of a device', async () => {
        const [host, other] = await begin('slots');
        const ids = Array.from({ length: 8 }, (_, index) => `w${index}`);
        for (const id of ids) await host.all([opens(id), send(id, id)]);
        const started = await Promise.all(ids.map((id, index) => (index % 2 ? host : other).start(id, id, 1, { deviceLimit: 4 })));
        // One slot stays for main threads.
        expect(started.filter(({ kind }) => kind === 'run')).toHaveLength(3);
        expect(started.filter(({ kind }) => kind === 'waits')).toHaveLength(5);
        expect(await host.found({ kind: 'ready', bot: BOT, lane: 'foreground' })).toHaveLength(5);
      });

      it('gives one request one effect and one answer', async () => {
        const [host, other] = await begin('requests');
        // Every repetition brings a new id.
        const replies = await Promise.all(Array.from({ length: 8 }, (_, index) => (index % 2 ? host : other).asks('m', send('main', `t${index}`))));
        const [queued, ...more] = await queueIn(host, 'main');
        expect(more).toEqual([]);
        expect(replies).toEqual(replies.map(() => ({ kind: 'turn', turn: queued })));

        await expect(host.call(send('main', 't9'), 2, { request: { key: 'm', digest: 'other' } })).rejects.toMatchObject(refusedWith('request_reused'));
        await expect(host.call(send('main', queued!), 2)).rejects.toMatchObject({ code: 'id_taken' });
      });

      it('changes nothing when a request comes again after a lost answer', async () => {
        const [host, other] = await begin('lost-answer');
        host.between.after = () => Promise.reject(new Error('the answer is lost'));
        await expect(host.asks('m', send('main', 't1'))).rejects.toThrow('the answer is lost');
        const rows = [['bot.thread', 'main'], ['bot.receipt', 'm'], ['bot.turn', 't1']] as const;
        const before = await host.versions(...rows);
        expect(await other.asks('m', send('main', 't2'), 2)).toEqual({ kind: 'turn', turn: 't1' });
        expect(await host.versions(...rows)).toEqual(before);
        expect(await host.turn('t2')).toBeNull();
      });

      it('lets a stop win over the work that a result begins', async () => {
        const [host, other] = await working('stop-beside-result');
        await host.start('work', 't1');
        await host.claimed('t1');
        host.between.before = () => other.call(cancels('work', 't1'), 2);
        await host.ended('t1', answered({ deeds: [goesOn('t2')] }), 2);
        expect(await host.turnEnd('t1')).toMatchObject({ ending: { kind: 'succeeded' }, refused: [{ why: 'turn_stopped' }] });
        expect(await host.turn('t2')).toBeNull();
        // The device ended the run before it heard of the stop.
        expect((await host.effects()).map(pending => pending.kind === 'effect' && pending.effect)).toEqual([{ kind: 'cancel_run', run: 't1' }]);
      });

      it('approves nothing for a Bot that stops at the same time', async () => {
        const [host, other] = await working('approval');
        await host.works('work', 't1', { asks: [action('c1')] });
        host.between.before = () => other.call(stands('suspended'), 2);
        await expect(host.call(decides('c1', 'a1', 'approve'), 2)).rejects.toMatchObject(refusedWith('bot_suspended'));
        expect(await host.found({ kind: 'approved' })).toEqual([]);
      });
    });

    describe('threads that wait', () => {
      it('lets the main thread wait while another run writes in the home', async () => {
        const [host] = await begin('home-taken', send('main', 't1'));
        await host.submits('other');
        const slots = await host.body(...host.deviceSlots);
        expect(await host.start('main', 't1', 2)).toEqual({ kind: 'waits', full: 'home' });
        // It takes no slot. Nobody tries again before something changes.
        expect(await host.body(...host.deviceSlots)).toEqual(slots);
        expect([await host.due(), await host.rooms()]).toEqual([[], []]);
        expect(threadStatus((await host.thread('main'))!)).toMatchObject({ kind: 'waiting' });

        await host.cancelsRun('other', 3);
        const [room, ...more] = await host.rooms();
        expect(more).toEqual([]);
        expect(room).toMatchObject({ row: { key: `home/${host.device}/bot`, at: 3n }, full: 'home', unblocks: null });
        expect(await host.bots.waiting(room!, 'all')).toEqual([{ at: 0n, thread: 'main' }]);
        expect(await host.bots.waiting(room!, 'main')).toEqual([]);
        await host.bots.used(room!);
        expect(await host.rooms()).toEqual([]);
        expect(await host.start('main', 't1', 4)).toEqual({ kind: 'run' });
      });

      it('counts a run of the product until it ends', async () => {
        const [host] = await working('product-run');
        await host.all([send('main', 'm1')], 1);
        await host.submits('first');
        // This one waits behind the first and needs no room yet.
        await host.submits('second');
        expect(await host.body(...host.deviceSlots)).toMatchObject({ holders: [{ kind: 'run', run: 'first' }] });
        for (const ends of ['first', 'second']) {
          expect(await host.start('work', 't1', 2, { deviceLimit: 2 })).toEqual({ kind: 'waits', full: 'device' });
          expect(await host.start('main', 'm1', 2, { deviceLimit: 1 })).toMatchObject({ kind: 'waits' });
          await host.cancelsRun(ends, 3);
        }
        const room = (await host.rooms()).find(({ full }) => full === 'device');
        expect((await host.bots.waiting(room!, 'all')).map(({ thread }) => thread)).toEqual(['work']);
        // It takes the slot in the commit in which the run of the main thread ends.
        await host.start('main', 'm1', 4);
        await host.claimed('m1', 4);
        await host.submits('third', 4);
        await host.ended('m1', answered(), 4);
        expect(await host.body(...host.deviceSlots)).toMatchObject({ holders: [{ kind: 'run', run: 'third' }] });
      });

      it('misses no slot that comes free while a thread begins to wait, whoever is faster', async () => {
        const [host, other] = await working('begins-to-wait');
        const start = () => host.start('work', 't1', 2, { deviceLimit: 2 });
        await host.submits('first');
        other.between.before = async () => expect(await start()).toEqual({ kind: 'waits', full: 'device' });
        await other.cancelsRun('first', 2);
        expect((await host.rooms()).map(({ full }) => full)).toEqual(['device']);
        await host.submits('second', 3);
        host.between.before = () => other.cancelsRun('second', 3);
        expect(await start()).toEqual({ kind: 'run' });
      });

      it('misses no home that comes free with a run that was never offered', async () => {
        const [host, other] = await begin('home-of-a-run-that-expired', send('main', 't1'));
        await host.submits('first');
        await host.submits('second');
        // The next one is late already when it gets the home.
        const late = 2_000;
        await host.cancelsRun('first', late);
        host.between.queueRead = () => other.runs.advance(BigInt(late));
        expect(await host.start('main', 't1', late)).toEqual({ kind: 'run' });
        expect((await host.run('second'))?.attempts).toBe(0);
      });

      it('lets main threads use the last slot of a device, and a Bot have a number of workers', async () => {
        const [host, other] = await begin('rooms', send('main', 'm1'));
        const device = installationId('second-device');
        await host.pairs(device);
        const ids = Array.from({ length: WORKERS_PER_BOT + 1 }, (_, index) => `w${index}`);
        for (const id of ids) await host.all([opens(id), send(id, id)]);
        const last = ids.pop()!;
        for (const id of ids) expect(await host.start(id, id, 1, id === 'w0' ? { device } : {})).toEqual({ kind: 'run' });
        // The worker that ends had its slot on another device.
        other.between.before = async () => expect(await host.start(last, last)).toEqual({ kind: 'waits', full: 'bot' });
        await other.cancelsRun('w0', 2);
        const [bot] = await host.rooms();
        expect(bot).toMatchObject({ row: { key: 'bot/bot' }, full: 'bot' });
        expect((await host.bots.waiting(bot!, 'all')).map(({ thread }) => thread)).toEqual([last]);

        const deviceLimit = ids.length - 1;
        expect(await host.start('main', 'm1', 3, { deviceLimit })).toEqual({ kind: 'waits', full: 'device' });
        expect(await host.start(last, last, 3, { deviceLimit })).toEqual({ kind: 'waits', full: 'device' });
        await host.cancelsRun('w1', 4);
        const room = (await host.rooms()).find(({ full }) => full === 'device');
        expect((await host.bots.waiting(room!, 'all')).map(({ thread }) => thread).sort()).toEqual(['main', last]);
        expect((await host.bots.waiting(room!, 'main')).map(({ thread }) => thread)).toEqual(['main']);
        expect(await host.start(last, last, 5, { deviceLimit })).toEqual({ kind: 'waits', full: 'device' });
        expect(await host.start('main', 'm1', 5, { deviceLimit })).toEqual({ kind: 'run' });
      });

      it('does not look at a waiting thread all the time because of something else that is due', async () => {
        const [host] = await working('pause');
        await host.works('work', 't1', { asks: [action('c1')] });
        await host.call(send('work', 't2'), 2);
        await host.call(decides('c1', 'a1', 'approve'), 2);
        expect(await host.start('work', 't2', 10, { deviceLimit: 1 })).toEqual({ kind: 'waits', full: 'device' });
        expect(await host.due()).toEqual([['work', 10 + 60_000]]);
        // Whoever looks at the card has no say about the place of the turn that waits.
        await host.bots.postpone(host.tenant, threadId('work'), 10n, 99_000_000n);
        expect(await host.due()).toEqual([['work', 10 + 60_000]]);
        const [, room] = host.deviceSlots;
        expect(await host.store.places(host.tenant, 'bot.thread', 'waits', room, { limit: 9 })).toMatchObject([{ key: 'work' }]);
      });

      it('wakes a thread when the device has the introduction of its Bot, or when it took too long', async () => {
        const [host] = await working('introduction');
        const agent = agentId(BOT);
        const given = await host.runs.giveHome(host.tenant, host.device, agent, 'who the Bot is', 1n);
        // The turn is tried again after something blocked it.
        await host.call({ kind: 'block', thread: threadId('work'), turn: turnId('t1'), reason: 'no model' });
        await host.bots.waitFor(host.tenant, threadId('work'), given, 100n, 1n);
        expect(await host.due()).toEqual([['work', 100]]);
        expect(await host.found({ kind: 'ready', bot: BOT, lane: 'foreground' })).toEqual(['work']);

        const [delivery] = await host.store.deliveries(host.tenant, host.device, 0, 9);
        expect(delivery?.mail).toMatchObject({ kind: 'row', area: 'agent-homes' });
        const { requestId, agentRef, projectionHash } = homeRequest(await host.body('agent-homes', JSON.stringify([host.device, BOT])));
        await host.runs.completeHomeProjection(host.tenant, host.device, { requestId, agentRef, projectionHash, outcome: 'applied' }, 7n);
        const [room] = await host.rooms();
        expect(room).toMatchObject({ row: { key: `introduction/${host.device}/bot`, at: 7n }, full: null, unblocks: BOT });
        expect((await host.bots.waiting(room!, 'all')).map(({ thread }) => thread)).toEqual(['work']);
        // The device has answered, so there is nothing to wait for.
        await expect(host.bots.waitFor(host.tenant, threadId('work'), given, 100n, 8n)).rejects.toMatchObject({ code: 'outdated' });
        const home = await Home.load(host.store, host.tenant, host.device, agent);
        expect(home?.home.isThere).toBe(true);
      });
    });

    describe('what the owner decides', () => {
      it('lets one caller carry an action out, and a rule hold until it is taken back', async () => {
        const [host, other] = await working('actions');
        await host.works('work', 't1', { asks: [action('c1')] });
        await host.call(decides('c1', 'a1', 'approve_always'), 2);
        expect(await host.bots.find(host.tenant, { kind: 'approved' })).toEqual([{ at: 2n, thread: 'work' }]);

        const claims = Array.from({ length: 8 }, (_, index) => acts('c1', 'a1', `claim-${index}`));
        const calls = await Promise.allSettled(claims.map((claim, index) => (index % 2 ? host : other).acts(claim, 3)));
        expect(calls.filter(call => call.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: true }]);
        for (const call of calls) if (call.status === 'rejected') expect(call.reason).toMatchObject(refusedWith('card_not_ready'));
        expect(await host.bots.find(host.tenant, { kind: 'acting' })).toEqual([{ at: 60_003n, thread: 'work' }]);

        // The rule approves the next action by itself, but not after the owner took it back.
        await host.call(send('work', 't2'), 4);
        await host.works('work', 't2', { asks: [action('c2')] }, 4);
        expect(await host.found({ kind: 'approved' })).toEqual(['work']);
        const revoke: Intent = { kind: 'revoke', by: OWNER, scope: { kind: 'bot', bot: BOT }, action: MAIL.name, connection: 'mailbox' };
        host.between.before = () => other.call(revoke, 5);
        expect(await host.acts(acts('c2', 'a2', 'late'), 6)).toBe(false);
        expect((await host.cardEnd('c2'))?.ending).toMatchObject({ kind: 'approved', outcome: { kind: 'not_run', why: 'rule_revoked' } });
        const rule = await host.bots.rule(host.tenant, OWNER, { kind: 'bot', bot: BOT }, MAIL.name, 'mailbox');
        expect(rule).toMatchObject({ allowed: null, changedAt: 5 });
      });

      it('takes the first report about an action that ended as unknown, and tells the Bot later', async () => {
        const [host] = await working('unknown');
        await host.works('work', 't1', { asks: [action('c1')] });
        await host.call(decides('c1', 'a1', 'approve'), 2);
        expect(await host.acts(acts('c1', 'a1', 'claim'), 3)).toBe(true);
        await host.call({ kind: 'expire_card', card: cardId('c1'), new: turnId('a1') }, 60_003);
        const thread = await host.thread('work');
        const unclear = (group: string) => host.store.places(host.tenant, 'bot.card_end', 'unclear', group);
        expect(await unclear(BOT)).toEqual([{ at: NEWEST_FIRST - 60_003n, key: 'c1' }]);

        const done = { kind: 'done', result: null } as const;
        expect(await host.actionEnded('c1', 'a2', done, 70_000)).toBe(2);
        expect(await host.actionEnded('c1', 'a3', { kind: 'not_found_out' }, 80_000)).toBe(0);
        const later = { kind: 'learned', at: 70_000, report: done };
        expect((await host.cardEnd('c1'))?.ending).toMatchObject({ outcome: { kind: 'unknown', why: 'deadline', later } });
        expect(await unclear(BOT)).toEqual([]);
        expect(await host.thread('work')).toEqual(thread);
        expect(await host.body('bot.news', 'work')).toEqual({ thread: 'work', items: [{ kind: 'card', card: 'c1' }] });
      });

      it('keeps an action unclear when nobody can find out any more how it ended', async () => {
        const [host] = await working('never-found-out');
        await host.works('work', 't1', { asks: [action('c1'), action('c2')] });
        const report = { kind: 'not_found_out' } as const;
        // Nobody waits for the first one any more when that is known, and for the second one somebody still does.
        for (const [card, turn] of [['c1', 'a1'], ['c2', 'a2']] as const) {
          await host.call(decides(card, turn, 'approve'), 2);
          expect(await host.acts(acts(card, turn, `claim ${card}`), 3)).toBe(true);
        }
        await host.call({ kind: 'expire_card', card: cardId('c1'), new: turnId('a1') }, 60_003);
        await host.actionEnded('c1', 'a3', report, 80_000);
        await host.actionEnded('c2', 'a2', report, 90_000);
        for (const card of ['c1', 'c2']) {
          expect((await host.cardEnd(card))?.ending).toMatchObject({ outcome: { kind: 'unknown', later: { kind: 'learned', report } } });
        }
        // The time in the list is that of the end, and not of the report.
        expect(await host.store.places(host.tenant, 'bot.card_end', 'unclear', BOT)).toEqual([
          { at: NEWEST_FIRST - 90_000n, key: 'c2' }, { at: NEWEST_FIRST - 60_003n, key: 'c1' },
        ]);
      });

      it('keeps for the next message what ended without a word to the Bot', async () => {
        const [host] = await working('news');
        await host.works('work', 't1', { asks: [action('c1'), action('c2')] });
        await host.call(decides('c1', 'a1', 'approve'), 2);
        await host.all([stands('suspended'), stands('active')], 3);
        expect(await host.acts(acts('c1', 'a1', 'claim'), 4)).toBe(false);
        expect((await host.cardEnd('c1'))?.ending).toMatchObject({ outcome: { kind: 'not_run', why: 'bot_stopped' } });
        await host.call({ kind: 'expire_card', card: cardId('c2'), new: turnId('a2') }, 1 + CARD_MS);
        expect((await host.cardEnd('c2'))?.ending).toEqual({ kind: 'expired' });
        expect([await host.turn('a1'), await host.turn('a2')]).toEqual([null, null]);
        expect(await host.body('bot.news', 'work')).toEqual({ thread: 'work', items: [{ kind: 'card', card: 'c1' }, { kind: 'card', card: 'c2' }] });
      });

      it('puts a question off without a delay for anything else, and keeps it after a stop', async () => {
        const [host] = await working('question');
        await host.works('work', 't1', { asks: [question('q1'), action('c1')] });
        const now = 1 + DEFAULT_ANSWER_MIN_MS;
        const later = async (until: number) => {
          await host.bots.postpone(host.tenant, threadId('work'), BigInt(now), BigInt(until));
          return host.due();
        };
        expect(await host.due()).toEqual([['work', now]]);
        expect(await later(now + 5)).toEqual([['work', now + 5]]);
        // The card ends at its own time.
        expect(await later(now + 2 * CARD_MS)).toEqual([['work', 1 + CARD_MS]]);

        await host.all([stands('suspended'), stands('active')], now);
        expect(await host.call({ kind: 'expire_question', question: questionId('q1'), new: turnId('a1') }, now)).toEqual({ kind: 'done' });
        // It has no time any more, and the owner can still answer it.
        expect(await host.due()).toEqual([['work', 1 + CARD_MS]]);
        const answer: Intent = { kind: 'answer', question: questionId('q1'), new: turnId('a1'), by: OWNER, answer: 'no' };
        expect(await host.call(answer, now + 1)).toEqual({ kind: 'turn', turn: 'a1' });
        expect(await host.bots.questionEnd(host.tenant, questionId('q1'))).toMatchObject({ ending: { kind: 'answered', answer: 'no', by: 'owner' } });
        // The same answer again is no second one.
        expect(await host.call({ ...answer, new: turnId('a2') }, now + 2)).toEqual({ kind: 'done' });
        expect(await host.turn('a2')).toBeNull();
      });

      it('closes the thread of a routine only after the routine ended', async () => {
        const [host] = await begin('routine');
        const now = Date.UTC(2027, 0, 1);
        const schedule = { minute: 0, hour: 9, tz: 'Etc/UTC' };
        expect(await host.directs('m1', [{ kind: 'plan', thread: threadId('daily'), schedule, prompt: toPrompt('Report') }], now)).toEqual([]);
        const next = now + 9 * 60 * 60 * 1000;
        const mine = async (until: number) => (await allDue(host.store, ROUTINES, BigInt(until))).filter(({ tenantId }) => tenantId === host.tenant);
        expect([await mine(next - 1), await mine(next)]).toMatchObject([[], [{ key: 'daily', at: BigInt(next) }]]);
        expect(await newest(host.store, host.tenant, ROUTINES, 'bot', BOT, 9)).toMatchObject([{ id: 'daily', lifecycle: 'active' }]);
        const close: Intent = { kind: 'close_thread', thread: threadId('daily') };
        await expect(host.call(close, now)).rejects.toMatchObject(refusedWith('routine_active'));

        expect(await host.directs('m2', [{ kind: 'edit_routine', thread: threadId('daily'), edit: { kind: 'end' } }], now)).toEqual([]);
        await host.call(close, now);
        expect((await host.thread('daily'))?.state.kind).toBe('closed');
        expect(await mine(next)).toEqual([]);
      });

      it('fails when something changed that the caller had read', async () => {
        const [host] = await begin('basis', send('main', 't1'));
        const settings = (expected: number | null): RowChange => ({ area: 'settings', key: 'bot', expected, body: '{}' });
        await host.store.writeRows(host.tenant, { rows: [settings(null)] });
        await host.store.writeRows(host.tenant, { rows: [settings(1)] });
        const basis = [{ area: 'settings', key: 'bot', revision: 1 }];
        const block: Intent = { kind: 'block', thread: threadId('main'), turn: turnId('t1'), reason: 'no model' };
        await expect(host.call(block, 1, { basis })).rejects.toMatchObject({ code: 'outdated' });
        await expect(host.start('main', 't1', 1, { basis })).rejects.toMatchObject({ code: 'outdated' });
        expect((await host.thread('main'))?.state).toMatchObject({ queue: [{ block: null }] });

        const now = [{ area: 'settings', key: 'bot', revision: 2 }];
        host.between.before = () => host.store.writeRows(host.tenant, { rows: [settings(2)] });
        await expect(host.call(block, 1, { basis: now })).rejects.toMatchObject({ code: 'outdated' });

        // The end of a run depends on such rows only when the Bot does something by itself.
        await host.start('main', 't1');
        await host.claimed('t1');
        const offered = { ...OFFERED, basis };
        await expect(host.ended('t1', answered({ deeds: [handsOut('side', 'b1')], offered }), 2)).rejects.toMatchObject({ code: 'store_conflict' });
        host.between.before = () => host.store.writeRows(host.tenant, { rows: [settings(3)] });
        const current = { ...OFFERED, basis: [{ area: 'settings', key: 'bot', revision: 3 }] };
        await expect(host.ended('t1', answered({ deeds: [handsOut('side', 'b1')], offered: current }), 2)).rejects.toMatchObject({ code: 'store_conflict' });
        expect(await host.turnEnd('t1')).toBeNull();
        expect(await host.ended('t1', answered({ offered }), 2)).toBe('committed');
      });
    });

    describe('indexes', () => {
      it('finds threads by what they need', async () => {
        const [host] = await begin('find', opens('old'), opens('blocked'), send('blocked', 't1'), opens('closed'));
        const bot = BOT;
        await host.call({ kind: 'block', thread: threadId('blocked'), turn: turnId('t1'), reason: 'no model' }, 1);
        await host.call({ kind: 'close_thread', thread: threadId('closed') }, 2);
        await host.call(send('old', 't2'), 3);
        expect(await host.found({ kind: 'ready_main', bot })).toEqual([]);
        expect(await host.found({ kind: 'ready', bot, lane: 'foreground' })).toEqual(['old']);
        expect(await host.found({ kind: 'ready', bot, lane: 'background' })).toEqual([]);
        for (const kind of ['blocked', 'with_work', 'active'] as const) {
          expect([kind, [...await host.found({ kind, bot })].sort()]).toEqual([kind, kind === 'blocked' ? ['blocked'] : ['blocked', 'old']]);
        }
        expect(await host.found({ kind: 'blocked_by', root: turnId('t1') })).toEqual(['blocked']);
        expect(await host.found({ kind: 'blocked_by', root: turnId('t2') })).toEqual([]);

        await host.works('old', 't2', {}, 4);
        expect(await host.found({ kind: 'open', bot })).toEqual(['old', 'blocked']);
        expect([...await host.found({ kind: 'all', bot })].sort()).toEqual(['blocked', 'closed', 'old']);
        expect((await host.found({ kind: 'all', bot }))[0]).toBe('old');
        expect(await host.found({ kind: 'unseen', bot })).toEqual(['old']);
        expect(await host.bots.find(host.tenant, { kind: 'review' })).toEqual([{ at: BigInt(4 + REVIEW_AFTER_MS), thread: 'old' }]);
        // The page after the first one.
        const [first] = await host.bots.find(host.tenant, { kind: 'open', bot }, null, 1);
        expect(await host.bots.find(host.tenant, { kind: 'open', bot }, first, 1)).toMatchObject([{ thread: 'blocked' }]);
        await host.call({ kind: 'view_thread', thread: threadId('old'), result: turnId('t2') }, 5);
        expect(await host.found({ kind: 'unseen', bot })).toEqual([]);
      });

      it('asks the database for no more after ten times the past', async () => {
        const costs = async (past: number) => {
          const [host] = await begin(`past-${past}`, opens('old'), opens('new'));
          for (let index = 0; index < past; index += 1) {
            await host.call(opens(`w${index}`));
            await host.asks(`r${index}`, send('old', `o${index}`));
            await host.call(cancels('old', `o${index}`));
          }
          const says = answered({ asks: [action('c')], deeds: [goesOn('n2')] });
          return [
            await host.costOf(() => host.asks('r', send('new', 'n1'))),
            await host.costOf(() => host.start('new', 'n1')),
            await host.costOf(() => host.claimed('n1')),
            await host.costOf(() => host.ended('n1', says)),
            await host.costOf(() => host.call(decides('c', 'a', 'approve_always'))),
            await host.costOf(() => host.acts(acts('c', 'a', 'claim'))),
            await host.costOf(() => host.actionEnded('c', 'a', { kind: 'done', result: null })),
            await host.costOf(() => host.call({ kind: 'withdraw', thread: threadId('new') })),
          ];
        };
        expect(await costs(10)).toEqual(await costs(1));
      });

      it('finds the turns of a thread, what a turn asked for and what a person allows', async () => {
        const [host] = await working('lists');
        await host.works('work', 't1', { asks: [action('c1'), question('q1')] });
        await host.call(decides('c1', 'a1', 'approve_always'), 2);
        await host.call(send('work', 't2'), 3);
        const first = async <T extends object>(table: Table<T>, index: string, group: string) =>
          (await newest(host.store, host.tenant, table, index, group, 9)).map(row => table.key(row));
        expect(await first(TURNS, 'thread', 'work')).toEqual(['t1', 't2']);
        expect(await first(CARDS, 'turn', 't1')).toEqual(['c1']);
        expect(await first(QUESTIONS, 'turn', 't1')).toEqual(['q1']);
        expect(await first(RULES, 'owner', OWNER)).toHaveLength(1);
        await host.call({ kind: 'revoke', by: OWNER, scope: { kind: 'bot', bot: BOT }, action: MAIL.name, connection: 'mailbox' }, 4);
        expect(await first(RULES, 'owner', OWNER)).toEqual([]);
      });
    });

    describe('what the Bot does by itself', () => {
      it('hands out work while few threads are active', async () => {
        // Those without work do not count.
        const [host] = await begin('active', opens('idle'));
        for (let index = 1; index < ACTIVE_THREADS_MAX; index += 1) await host.all([opens(`w${index}`), send(`w${index}`, `w${index}`)]);
        expect(await host.directs('m1', [handsOut('side', 'b1'), handsOut('late', 'b2')])).toEqual(['too_many_threads']);
        expect((await host.thread('side'))?.state).toMatchObject({ queue: [{ turn: 'b1' }] });
        expect(await host.turn('b2')).toBeNull();

        // A thread that ends its work makes room.
        await host.call(cancels('w1', 'w1'));
        const rename = { kind: 'rename', thread: threadId('idle'), title: toTitle('Later') } as const;
        const refused = await host.directs('m2', [handsOut('late', 'b2'), tells('late', 'b3'), tells('nobody', 'b4'), tells('main', 'b5'), rename]);
        expect(refused).toEqual(['no_thread', 'main_thread']);
        expect(await queueIn(host, 'late')).toEqual(['b2', 'b3']);
        expect((await host.thread('idle'))?.title).toBe('Later');
      });

      it('lists what a Bot that only observes wanted to do', async () => {
        const [host] = await begin('observes', { kind: 'set_mode', bot: BOT, mode: 'observe' });
        const event = { request: 'new mail', authority: 'bot', audience: DIRECT_OWNER } as const;
        await host.call({ kind: 'trigger', thread: threadId('main'), new: turnId('m1'), ...event }, 5);
        await host.works('main', 'm1', { deeds: [handsOut('side', 'b1')] }, 5);
        expect((await host.turnEnd('m1'))?.refused).toMatchObject([{ why: 'only_observes' }]);
        expect(await host.directs('m2', [], 6)).toEqual([]);
        expect(await host.thread('side')).toBeNull();
        expect(await host.store.places(host.tenant, 'bot.turn_end', 'observed', BOT)).toEqual([{ at: NEWEST_FIRST - 5n, key: 'm1' }]);
      });

      it('passes words on, and reacts to messages', async () => {
        const [host] = await begin('words', opens('work'));
        const deeds = [forwards('work', 'b1', 'm1'), forwards('work', 'b2', 'other'), reacts('m1', '1'), reacts('nobody', '1')];
        expect(await host.directs('m1', deeds)).toEqual(['no_message', 'no_message']);
        expect(await host.directs('m2', [reacts('m1', '2'), reacts('m2', '1')])).toEqual([]);
        expect((await host.bots.reactions(host.tenant, turnId('m1')))?.to).toEqual([{ message: 'm1', emojis: ['1', '2'] }]);

        await host.call(passesOn('main', 'f1', { kind: 'reply', turn: turnId('m1'), text: 'Done' }));
        expect(await host.turn('b1')).toMatchObject({ root: 'm1' });
        expect(await host.turn('f1')).toMatchObject({ root: 'f1', authority: 'bot' });
        // It has not ended.
        await expect(host.call(passesOn('main', 'f2', { kind: 'reply', turn: turnId('f1'), text: 'Done' }))).rejects.toMatchObject({ code: 'not_found' });
      });

      it('tells the main thread with one turn about threads that end together', async () => {
        const [host] = await begin('reports');
        await host.directs('m1', [handsOut('a', 'a1'), tells('a', 'a2'), handsOut('b', 'b1')]);
        await host.works('a', 'a1');
        // The thread still works for the same root.
        expect(await host.due('reportsDue')).toEqual([]);
        await host.call(cancels('a', 'a2'));
        const at = 1 + REPORT_MS;
        expect([await host.due('reportsDue', BigInt(at - 1)), await host.due('reportsDue', BigInt(at))]).toEqual([[], [['m1', at]]]);
        expect(await host.call(tellsMain('m1', 'n1'), at)).toEqual({ kind: 'turn', turn: 'n1' });
        expect(await host.due('reportsDue')).toEqual([]);

        // The turn has not started, so it takes what comes later.
        await host.works('b', 'b1');
        await host.bots.postponeReports(host.tenant, turnId('m1'), BigInt(at + 5));
        expect(await host.due('reportsDue')).toEqual([['m1', at + 5]]);
        expect(await host.call(tellsMain('m1', 'n2'), at + 5)).toEqual({ kind: 'turn', turn: 'n1' });
        expect((await host.turn('n1'))?.source).toEqual({ kind: 'reports', of: ['a1', 'b1'] });
        expect(await queueIn(host, 'main')).toEqual(['n1']);
      });
    });

    describe('effects', () => {
      it('lists what is to do until it is done, also when it is done twice', async () => {
        const [host, other] = await working('effects');
        await host.start('work', 't1');
        await host.call(send('work', 't2'), 1);
        await host.call(stands('suspended'), 2);
        // Two of the same kind at the same time, for the same root.
        const limits: Intent = { kind: 'set_limits', root: turnId('t1'), limits: DEFAULT_LIMITS };
        await host.all([limits, limits], 3);
        const pending = await host.effects();
        const effects = pending.map(one => one.kind === 'effect' && one.effect);
        expect(effects).toEqual([{ kind: 'withdraw_work', bot: BOT }, { kind: 'retry_blocked', root: 't1' }, { kind: 'retry_blocked', root: 't1' }]);

        const withdraw: Intent = { kind: 'withdraw', thread: threadId('work') };
        await host.call(withdraw, 4);
        const rows = [['bot.thread', 'work'], ['bot.turn_end', 't2']] as const;
        const after = await host.versions(...rows);
        await other.call(withdraw, 4);
        expect(await host.versions(...rows)).toEqual(after);
        expect((await host.turnEnd('t2'))?.ending).toEqual({ kind: 'cancelled' });

        for (const one of pending) await Promise.all([host.bots.done(one), other.bots.done(one)]);
        expect((await host.effects()).map(one => one.kind === 'effect' && one.effect)).toEqual([{ kind: 'cancel_run', run: 't1' }]);
        // Nothing but its name stays.
        const { key } = pending[0]!.row;
        expect(await host.body('bot.effect', key)).toEqual({ key, waiting: null });
      });

      it('gives every effect of one decision a row', async () => {
        const [host] = await begin('two-effects', send('main', 't1'));
        await host.works('main', 't1');
        await host.call(send('main', 't2'), 2);
        await host.start('main', 't2', 2);
        await host.claimed('t2', 2);
        await host.call({ kind: 'clear_context', thread: threadId('main') }, 2);
        // Nobody goes on with the session that the turn had, and with the one that it left.
        await host.ended('t2', answered({ session: 'later' }), 3);
        const effects = (await host.effects()).map(one => one.kind === 'effect' && one.effect);
        expect(effects).toHaveLength(2);
        for (const session of ['session', 'later']) expect(effects).toContainEqual({ kind: 'release', device: host.device, session });
      });

      it('does not hide the others behind one that nobody can read', async () => {
        const [host] = await begin('unreadable');
        await host.store.writeRows(host.tenant, { rows: [{ area: 'bot.effect', key: 'broken', expected: null, body: '?', wake: 0n }] });
        await host.call(stands('suspended'));
        const [broken, stop] = await host.effects();
        expect([broken?.kind, stop?.kind]).toEqual(['unreadable', 'effect']);
        await host.bots.done(broken!);
        expect(await host.effects()).toHaveLength(2);
      });
    });

    describe('tenants and Bots', () => {
      it('finds nothing of another tenant', async () => {
        const [host] = await working('tenant-a');
        await host.works('work', 't1', { asks: [action('c1'), question('q1')] });
        const [stranger] = await begin('tenant-b');
        const intents: readonly Intent[] = [
          send('work', 'x1'), cancels('work', 't1'), decides('c1', 'x1', 'approve'),
          { kind: 'rename_thread', thread: threadId('work'), title: toTitle('Mine') },
          { kind: 'answer', question: questionId('q1'), new: turnId('x1'), by: OWNER, answer: 'yes' }, tellsMain('t1', 'x1'),
          { kind: 'set_limits', root: turnId('t1'), limits: DEFAULT_LIMITS },
          passesOn('main', 'x1', { kind: 'message', turn: turnId('t1'), id: 't1' }),
        ];
        for (const intent of intents) await expect(stranger.call(intent)).rejects.toMatchObject({ code: 'not_found' });
        await expect(stranger.acts(acts('c1', 'x1', 'claim'))).rejects.toMatchObject({ code: 'not_found' });
        await expect(stranger.start('work', 't1')).rejects.toMatchObject({ code: 'not_found' });
        expect([await stranger.thread('work'), await stranger.found({ kind: 'all', bot: BOT }), await stranger.due()]).toEqual([null, [], []]);

        // The same ids are other rows.
        await stranger.all([opens('work'), send('work', 't1')], 1);
        expect((await stranger.thread('work'))?.last).toBeNull();
        expect((await host.thread('work'))?.last?.turn).toBe('t1');
      });

      it('reaches nothing of another Bot', async () => {
        const [host] = await begin('two-bots', opens('mine'), creates(botId('other'), 'other-main'), opens('theirs', botId('other')), send('theirs', 'o1'));
        await expect(host.call(cancels('mine', 'o1'))).rejects.toMatchObject({ code: 'not_found' });
        const rename = { kind: 'rename', thread: threadId('theirs'), title: toTitle('Mine') } as const;
        expect(await host.directs('m1', [tells('theirs', 'b1'), rename, reacts('o1', '1')])).toEqual(['no_thread', 'no_thread', 'no_message']);
        expect((await host.thread('theirs'))?.title).toBe('Work');
        expect(await host.bots.reactions(host.tenant, turnId('o1'))).toBeNull();
        expect(await host.bots.rule(host.tenant, personId('somebody'), { kind: 'all' }, MAIL.name, null)).toBeNull();

        // The owner can tell one Bot what another one said. It weighs no more than the word of a Bot.
        await host.works('theirs', 'o1');
        await host.call(passesOn('mine', 'f1', { kind: 'reply', turn: turnId('o1'), text: 'Done' }), 2);
        const quote = { turn: 'o1', authority: 'bot', said: { kind: 'reply', bot: 'other', text: 'Done' } };
        expect(await host.turn('f1')).toMatchObject({ thread: 'mine', authority: 'bot', source: { quote } });
      });
    });

    describe('what stays and what goes', () => {
      it('keeps the images of a message with it', async () => {
        const [host] = await begin('images');
        await host.keeps('1', '2');
        const holders = () => Promise.all([host.holders('1'), host.holders('2')]);
        await expect(host.call(send('main', 'bad', [imageOf('3')]))).rejects.toMatchObject({ code: 'object_not_here' });
        expect(await host.turn('bad')).toBeNull();
        await host.call(send('main', 't1', [imageOf('1'), imageOf('1')]));
        expect(await holders()).toEqual([1, 0]);
        await host.start('main', 't1');
        // The second of these joins the turn of the first.
        await host.call(send('main', 't2', [imageOf('1')]), 2);
        expect(await host.call(send('main', 't3', [imageOf('2')]), 2)).toEqual({ kind: 'turn', turn: 't2' });
        expect(await holders()).toEqual([2, 1]);

        await host.claimed('t1');
        await host.ended('t1', answered({ deeds: [handsOut('side', 's1'), forwards('side', 's2', 't1')] }), 3);
        expect(await holders()).toEqual([3, 1]);
        await host.call(passesOn('side', 'f1', { kind: 'message', turn: turnId('t2'), id: 't3' }), 3);
        expect(await holders()).toEqual([3, 2]);
        // The owner can still read them after the turn ended.
        await host.call(cancels('main', 't2'), 4);
        expect(await holders()).toEqual([3, 2]);
      });

      it('answers a late repetition for a week, and never acts again', async () => {
        const [host] = await begin('receipts');
        const clean = async (keepMs: number, now: number) => {
          for (let after = null; ;) {
            const page = await host.bots.clean(BigInt(keepMs), BigInt(now), after, 2);
            expect(page.failed.filter(({ row }) => row.tenantId === host.tenant)).toEqual([]);
            if (page.next === null) return;
            after = page.next as never;
          }
        };
        // The second message joins the turn of the first one, which waits behind the turn that runs.
        await host.all([send('main', 'busy')], 1);
        await host.start('main', 'busy', 1, { wait: BigInt(100 * WEEK) });
        const messages = ['m1', 'm2'] as const;
        for (const key of messages) expect(await host.asks(key, send('main', key), 1)).toEqual({ kind: 'turn', turn: 'm1' });

        // The turn waits for two weeks, so both requests still need their answer.
        await clean(WEEK, 1 + WEEK);
        await clean(WEEK, 2 * WEEK);
        for (const key of messages) expect(await host.asks(key, send('main', 'other'), 2 * WEEK)).toEqual({ kind: 'turn', turn: 'm1' });
        const end = 2 * WEEK + DAY;
        const cancelled = { kind: 'cancel', result: { turnId: 'm1', result: 'cancelled' } };
        for (const at of [end, end + 1]) expect(await host.asks('cancel', cancels('main', 'm1'), at)).toEqual(cancelled);
        await host.asks('stop', stands('suspended'), end);
        await host.asks('go', stands('active'), end);

        // A product that keeps answers for longer.
        await expect(host.bots.clean(BigInt(WEEK - 1), 1n)).rejects.toThrow(RangeError);
        for (const [keepMs, now] of [[WEEK, end + WEEK - 1], [WEEK + DAY, end + WEEK], [WEEK + DAY, end + WEEK + DAY - 1]] as const) {
          await clean(keepMs, now);
          for (const key of messages) expect(await host.asks(key, send('main', 'other'), now)).toEqual({ kind: 'turn', turn: 'm1' });
        }
        const late = end + WEEK + DAY;
        for (const now of [late, 100 * late]) {
          await clean(WEEK + DAY, now);
          for (const key of messages) await expect(host.asks(key, send('main', 'other'), now)).rejects.toMatchObject(refusedWith('request_expired'));
          // Without its receipt, this one would stop the Bot again.
          await expect(host.asks('stop', stands('suspended'), now)).rejects.toMatchObject(refusedWith('request_expired'));
        }
        expect((await host.bots.bot(host.tenant, BOT))?.standing).toBe('active');
        expect(await host.body('bot.receipt', 'm1')).toEqual({ key: 'm1', answer: null });
        // What the owner wrote stays, and how it ended.
        expect((await host.turn('m1'))?.source).toMatchObject({ messages: [{ id: 'm1' }, { id: 'm2' }] });
        expect((await host.turnEnd('m1'))?.ending).toEqual({ kind: 'cancelled' });
      });

      it('goes on behind a receipt that nobody can read', async () => {
        const [host] = await begin('broken-receipt');
        await host.store.writeRows(host.tenant, { rows: [{ area: 'bot.receipt', key: 'broken', expected: null, body: '?', wake: 0n }] });
        const failed: string[] = [];
        for (let after = null; ;) {
          const page = await host.bots.clean(BigInt(WEEK), BigInt(WEEK), after, 1);
          failed.push(...page.failed.filter(({ row }) => row.tenantId === host.tenant).map(({ row }) => row.key));
          if (page.next === null) break;
          after = page.next as never;
        }
        expect(failed).toEqual(['broken']);
        await expect(host.asks('create', creates(), WEEK)).rejects.toMatchObject(refusedWith('request_expired'));
      });
    });
  });
}

async function queueIn(host: Host, thread: string): Promise<readonly string[]> {
  const state = (await host.thread(thread))?.state;
  return state?.kind === 'open' ? state.queue.map(({ turn }) => turn) : [];
}

function homeRequest(row: unknown) {
  return (row as { readonly request: { readonly requestId: string; readonly agentRef: never; readonly projectionHash: string } }).request;
}
