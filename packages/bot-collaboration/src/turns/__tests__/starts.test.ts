/** What a turn needs before it runs: a place, the introduction of its Bot, a session and a free slot. */
import { agentId, installationId, runId } from '@byok-sdk/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { botId, threadId, turnId } from '../../index.js';
import { REPORT_MS, nextTurn, queueOf, toTitle } from '../../rules/index.js';
import { BOT, MAIN, OTHER, OWNER, PROFILE, Stage, TENANT, WAIT_MS, breaking, opens } from './stage.js';

let stage: Stage;
afterEach(() => stage.dispose());

const blockOf = async (thread?: string) => nextTurn(await stage.thread(thread))?.block ?? null;
const retry = () => stage.turns.retry(TENANT, BOT, stage.now);
/** More than what a device has to refuse an introduction again. */
const PAUSE_MS = 60_000;

describe('a place', () => {
  it('that is not there blocks the turn, and the turn runs after the owner changed that', async () => {
    stage = await Stage.open();
    stage.settings.nowhere = 'tool_authorization_unsupported';
    await stage.commands({
      kind: 'open_thread', bot: BOT, id: threadId('work'), forRoutine: false, title: toTitle('Work'), provider: null, availability: 'available',
    });
    await stage.says('do it', { thread: 'work' });
    const turn = await stage.says('one');
    expect(await stage.offers()).toEqual([]);
    expect(await blockOf('work')).toEqual({ kind: 'no_offer', reason: 'tool_authorization_unsupported' });
    // A new process does not try it by itself.
    await stage.restart();
    expect(await stage.offers()).toEqual([]);

    stage.settings.nowhere = null;
    await retry();
    const offers = await stage.offers();
    expect(offers).toHaveLength(2);
    const main = offers.find(({ isCoordinator }) => isCoordinator);
    if (!main) throw new Error('The main thread does not run');
    await stage.completes(main, 'answer');
    expect(await stage.ending(turn)).toEqual({ kind: 'succeeded', note: null });
  });

  it('with an action that the Host does not have blocks the turn', async () => {
    stage = await Stage.open();
    stage.settings.actions = ['ghost'];
    await stage.says('one');
    expect(await stage.offers()).toEqual([]);
    expect(await blockOf()).toMatchObject({ kind: 'no_offer', reason: expect.stringContaining('ghost') });
  });

  it('with actions that make too large a contract for the wire blocks the turn, and says that this is why', async () => {
    stage = await Stage.open();
    const { definition } = stage.mails;
    const properties = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`a rather long name of a field ${index}`, { type: 'boolean' }]));
    stage.mails.definition = {
      ...definition, about: { ...definition.about, inputSchema: JSON.stringify({ type: 'object', additionalProperties: false, properties }) },
    };
    await stage.restart();
    await stage.says('do it');
    await stage.completes(await stage.offer(), 'ok', { document: opens('Work') });
    expect(await stage.offers()).toEqual([]);
    const [work] = (await stage.open()).filter(({ id }) => id !== MAIN);
    expect(await blockOf(work?.id)).toMatchObject({ kind: 'no_offer', reason: expect.stringContaining('the cap is 32768') });
  });

  it('on a device that cannot do what the turn needs blocks it until the device can', async () => {
    stage = await Stage.open({ without: ['skill-selection'] });
    stage.settings.skills = ['alpha'];
    await stage.says('one');
    expect(await stage.offers()).toEqual([]);
    expect(await blockOf()).toMatchObject({ kind: 'no_offer', reason: expect.stringContaining('skill-selection') });
    await stage.connects();
    await retry();
    expect((await stage.offer()).offer.requiredSkills).toEqual(['alpha']);
  });
});

it('a run of the product in the lane of a thread is told as the reason why its turn does not start', async () => {
  stage = await Stage.open();
  const work = await stage.worker();
  await stage.completes(work, 'done');
  const [thread] = await stage.open();
  if (!thread) throw new Error('No thread is open');
  await stage.host.runs.submit(TENANT, {
    run: runId('foreign'), installation: stage.device, offer: work.offer, home: { access: 'reader', lane: thread.id }, wait: 1_000n,
    retry: { delays: [], failures: false },
  }, stage.now);
  await stage.says('more', { thread: thread.id });
  expect((await stage.turns.advance(stage.now)).failed).toMatchObject([{ what: `thread ${thread.id}`, error: { refusal: 'thread_busy' } }]);
  stage.clock.advance(1_000);
  await stage.host.runs.advance(stage.now);
  expect((await stage.workerOffer()).text).toContain('more');
});

it.each(['revoked', 'unknown'] as const)('a device that is %s blocks the turn, and the owner sees why', async state => {
  stage = await Stage.open();
  if (state === 'revoked') {
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one');
    await stage.host.app.revokeDevice(TENANT, stage.device);
  } else stage.settings.device = installationId('never-paired');
  await stage.says('two');
  expect(await stage.advance()).toEqual([]);
  const block = { kind: 'no_offer', reason: 'the device of this Bot is not paired with the Host any more' };
  expect(await blockOf()).toEqual(block);
  expect(await stage.turns.nextWake()).toBeGreaterThan(stage.now);

  if (state === 'revoked') {
    await retry();
    expect(await blockOf()).toEqual(block);
  } else {
    stage.settings.device = null;
    await retry();
    expect((await stage.offer()).text).toContain('two');
  }
});

describe('what the product read for its answer', () => {
  const SETTINGS = { area: 'product', key: 'settings' };
  const read = async () => (await stage.host.stores.runs.loadRow(TENANT, SETTINGS.area, SETTINGS.key))?.revision ?? null;
  const saves = async () => stage.host.stores.runs.writeRows(TENANT, { rows: [{ ...SETTINGS, expected: await read(), body: '{}' }] });
  const opensWork = (provider: string | null) => stage.commands({
    kind: 'open_thread', bot: BOT, id: threadId('work'), forRoutine: false, title: toTitle('Work'), provider, availability: 'available',
  });

  /** The product changes its settings once, right after it read them. It gives how often a place was looked for since then. */
  async function changes(asked: 'place' | 'choice'): Promise<() => number> {
    stage = await Stage.open();
    // The device has the introduction then, so nothing else makes the Host ask twice.
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one');
    await saves();
    let tries = 0;
    const settings = async () => [{ ...SETTINGS, revision: await read() ?? 0 }];
    stage.settings.basis.choice = settings;
    stage.settings.basis.place = async () => {
      tries += 1;
      return asked === 'place' ? settings() : [];
    };
    stage.settings.meanwhile[asked] = saves;
    return () => tries;
  }

  it.each(['place', 'choice'] as const)('for a %s is asked for again when it changed before the start', async asked => {
    const tries = await changes(asked);
    // Only a thread without a model needs a choice.
    await opensWork(null);
    await stage.says('do it', { thread: 'work' });
    expect((await stage.offer()).text).toContain('do it');
    expect(tries()).toBe(2);
  });

  it('about the model of a new thread is asked for again by the next call of the owner', async () => {
    await changes('choice');
    await expect(opensWork('fast')).rejects.toMatchObject({ name: 'BotError', code: 'outdated' });
    expect(await stage.turns.bots.thread(TENANT, threadId('work'))).toBeNull();
    expect(await opensWork('fast')).toEqual({ kind: 'thread', thread: 'work' });
  });
});

describe('a free slot', () => {
  it('wakes the thread that waits for it, also after the product failed', async () => {
    stage = await Stage.open();
    // Three threads for the two slots that are not for a main thread.
    stage.settings.deviceLimit = 3;
    await stage.says('one');
    await stage.completes(await stage.offer(), 'ok', { document: opens('a', 'b', 'c') });
    const offers = await stage.offers();
    expect(offers).toHaveLength(2);
    const [first, second] = offers;
    if (!first || !second) return;
    await stage.completes(first, 'done', { session: 's1' });
    stage.settings.isDown = true;
    expect((await stage.turns.advance(stage.now)).failed).toHaveLength(1);
    stage.settings.isDown = false;
    await stage.restart();
    await stage.completes(await stage.offer(), 'done', { session: 's2' });
    await stage.completes(second, 'done', { session: 's3' });
    expect(await stage.offers()).toEqual([]);
  });

  it('that only the product knows of is used after `retry`', async () => {
    stage = await Stage.open();
    stage.settings.deviceLimit = 2;
    await stage.says('one');
    await stage.completes(await stage.offer(), 'ok', { document: opens('a', 'b') });
    expect(await stage.offers()).toHaveLength(1);
    stage.settings.deviceLimit = 16;
    await retry();
    expect(await stage.offers()).toHaveLength(1);
  });

  it('is for a main thread first, and one slot is only for them', async () => {
    stage = await Stage.open();
    stage.settings.deviceLimit = 2;
    await stage.says('one');
    await stage.completes(await stage.offer(), 'ok', { session: 's', document: opens('a', 'b') });
    const worker = await stage.offer();
    // Another Bot of another owner. Its request has the same key as the first one here.
    const main = threadId('main-2');
    await stage.turns.create(TENANT, { bot: botId('other'), owner: OTHER, name: 'Bob', instructions: '' }, main, 'Main', stage.now);
    const id = turnId('two');
    expect(await stage.turns.say(TENANT, OTHER, {
      thread: main, new: id, message: { id: 'x', text: 'two', quoted: [], images: [], receivedAt: 1 }, request: { key: 'm1', digest: 'm1' }, coalesce: null,
    }, stage.now)).toBe(id);
    const busy = await stage.offer();
    await stage.says('three');
    expect(await stage.offers()).toEqual([]);

    // A main thread that waits has priority over the older worker.
    await stage.completes(worker, 'done', { session: 's1' });
    const next = await stage.offer();
    expect(next.text.endsWith('three')).toBe(true);
    await stage.completes(next, 'good', { session: 's' });
    // The main thread that still runs has the slot that is for them, so the worker can run now.
    expect((await stage.offer()).isCoordinator).toBe(false);
    await stage.completes(busy, 'good', { session: 's3' });
    expect(await stage.offers()).toEqual([]);
  });
});

describe('a session', () => {
  it.each([
    ['it is gone', { code: 'reader_session_unavailable' }],
    ['its agent is not there', { code: 'runtime_unavailable', runtimeUnavailable: { cause: 'probe_failed' } }],
    ['the device does not say why', {}],
  ] as const)('that a device refuses since %s starts again with what it knew', async (_, said) => {
    stage = await Stage.open();
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one', { session: 's1' });
    const turn = await stage.says('two');
    const resumed = await stage.offer();
    expect(resumed.session).toBe('s1');
    await stage.declines(resumed, said);
    await stage.restart();
    const again = await stage.offer();
    expect(again.session).toBeNull();
    // The state of the Host too, which the lost session had from its first turn.
    for (const part of ['answer one', '# State of the Host', '# Message of the owner\ntwo']) expect(again.text).toContain(part);
    await stage.completes(again, 'answer two', { session: 's2' });
    expect(await stage.ending(turn)).toEqual({ kind: 'succeeded', note: null });
    expect(await stage.texts()).toEqual(['answer two', 'answer one']);
  });

  it('that replaces a lost one was told what it was told', async () => {
    stage = await Stage.open();
    const note = (text: string | null) => { stage.settings.models = [{ id: 'fast', note: text }]; };
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one', { session: 's1' });
    await stage.says('two');
    const resumed = await stage.offer();
    note('slow today');
    await stage.declines(resumed, { code: 'reader_session_unavailable' });
    const again = await stage.offer();
    expect(again.text).toContain('slow today');
    await stage.completes(again, 'answer two', { session: 's2' });
    note(null);
    await stage.says('three');
    expect((await stage.offer()).text).toContain('# State of the Host');
  });

  it.each(['place', 'outcome'] as const)('knows nothing from before a context that the owner clears while the product looks for its %s', async moment => {
    stage = await Stage.open();
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one', { session: 's1' });
    await stage.says('two');
    stage.settings.meanwhile[moment] = () => stage.commands({ kind: 'clear_context', thread: MAIN });
    const next = await stage.offer();
    expect(next.session).toBeNull();
    expect(next.text).not.toContain('answer one');
  });

  it('that is new and that a device refuses is not lost, so the turn ends', async () => {
    stage = await Stage.open();
    const turn = await stage.says('one');
    await stage.declines(await stage.offer());
    expect(await stage.offers()).toEqual([]);
    expect(await stage.ending(turn)).toMatchObject({ kind: 'failed', failure: { kind: 'declined' } });
  });

  it('does not go on after a failure that nobody can explain', async () => {
    stage = await Stage.open();
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one', { session: 's1' });
    await stage.says('two');
    const second = await stage.offer();
    expect(second.session).toBe('s1');
    await stage.fails(second, 'there is no session s1', { class: 'unknown' });
    await stage.says('three');
    const third = await stage.offer();
    expect(third.session).toBeNull();
    expect(third.text).toContain('answer one');
  });
});

describe('the introduction of a Bot', () => {
  it('is on the device before the first run, and a silent device blocks the turn in the end', async () => {
    stage = await Stage.open();
    stage.takes = null;
    const turn = await stage.says('one');
    expect(await stage.offers()).toEqual([]);
    const { agentRef, text } = stage.introduction();
    expect(text).toContain('Be short.');
    // Nobody waits for it in the memory of a process.
    await stage.restart();
    expect(await stage.offers()).toEqual([]);
    expect(await blockOf()).toBeNull();
    stage.clock.advance(WAIT_MS);
    expect(await stage.offers()).toEqual([]);
    expect(await blockOf()).toMatchObject({ kind: 'no_offer' });
    // An answer that comes late still starts the turn.
    await stage.answers('applied');
    const first = await stage.offer();
    expect(first.revision).toBe(agentRef.profileRevision);
    await stage.completes(first, 'answer one');
    expect(await stage.ending(turn)).toEqual({ kind: 'succeeded', note: null });
  });

  it('is the newest one, also when the owner changes it while a turn starts', async () => {
    stage = await Stage.open();
    await stage.says('one');
    const first = await stage.offer();
    await stage.completes(first, 'answer one', { session: 's1' });

    stage.settings.meanwhile.outcome = () => stage.turns.describe(TENANT, OWNER, { ...PROFILE, instructions: 'Be long.' });
    stage.takes = 'stale';
    await stage.says('two');
    expect(await stage.offers()).toEqual([]);
    expect(await blockOf()).toMatchObject({ kind: 'no_offer' });
    // After a pause the owner can try again.
    stage.takes = 'idempotent';
    stage.clock.advance(PAUSE_MS);
    await retry();
    const second = await stage.offer();
    expect(stage.introduction().text).toContain('Be long.');
    expect(second.revision).toBe(stage.introduction().agentRef.profileRevision);
    expect(Number(second.revision)).toBeGreaterThan(Number(first.revision));
    // The old session read the old instructions.
    expect(second.session).toBeNull();
    expect(second.text).toContain('answer one');
  });

  it('has to be the one of the Bot when the run starts', async () => {
    stage = await Stage.open();
    stage.settings.meanwhile.outcome = () => stage.host.runs.giveHome(TENANT, stage.device, agentId(BOT), 'words of somebody else', stage.now);
    await stage.says('one');
    const offer = await stage.offer();
    expect(stage.introduction().text).toContain('Be short.');
    expect(offer.revision).toBe(stage.introduction().agentRef.profileRevision);
  });

  it('that a device refuses twice blocks the turn again, and the owner sees why', async () => {
    stage = await Stage.open();
    stage.takes = 'stale';
    await stage.says('one');
    expect(await stage.offers()).toEqual([]);
    const refusal = await blockOf();
    expect(refusal).toMatchObject({ kind: 'no_offer' });
    await stage.turns.describe(TENANT, OWNER, { ...PROFILE, instructions: 'Be long.' });
    stage.takes = null;
    await retry();
    // It is tried again, so nothing blocks it now.
    expect(await blockOf()).toBeNull();
    await stage.offers();
    await stage.answers('stale');
    expect(await stage.offers()).toEqual([]);
    expect(await blockOf()).toEqual(refusal);
  });

  it('comes again when the device lost it, but not after every turn', async () => {
    stage = await Stage.open();
    await stage.says('one');
    const first = await stage.offer();
    let before = stage.introduction();
    stage.hasLost = true;
    await stage.completes(first, 'answer one', { session: 's1' });
    // A device that never says it gets it once more and not after every turn. When it said it, a new loss counts again.
    for (const [session, saysIt] of [[null, false], ['s2', false], ['s2', true], ['s2', false], [null, true], ['s2', true]] as const) {
      await stage.says('and?');
      const next = await stage.offer();
      expect(next.session).toBe(session);
      const now = stage.introduction();
      expect(now.text).toBe(before.text);
      expect(now.agentRef.profileRevision !== before.agentRef.profileRevision).toBe(session === null);
      before = now;
      stage.hasLost = !saysIt;
      await stage.completes(next, 'good', { session: 's2' });
    }
  });

  it('is new in an offer that the device refused for the old one, once for each change', async () => {
    stage = await Stage.open();
    let old = await stage.worker();
    for (const [instructions, comesAgain] of [['Be long.', true], ['Be kind.', false]] as const) {
      await stage.turns.describe(TENANT, OWNER, { ...PROFILE, instructions });
      await stage.says('and?');
      const other = await stage.offer();
      expect(other.revision).not.toBe(old.revision);
      await stage.completes(other, 'good', { session: 's2' });

      await stage.declines(old);
      const offers = await stage.offers();
      expect(offers).toHaveLength(comesAgain ? 1 : 0);
      const [again] = offers;
      if (!again) continue;
      expect([again.revision, again.text]).toEqual([other.revision, old.text]);
      old = again;
    }
  });
});

describe('a crash', () => {
  it('in the commit of a start leaves neither a run nor a turn that runs', async () => {
    stage = await Stage.open();
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one', { session: 's1' });
    const turn = await stage.says('two');
    let isBroken = true;
    await stage.restart(breaking(() => isBroken, ['commit']));
    stage.clock.advance(1);
    expect((await stage.turns.advance(stage.now)).failed).toMatchObject([{ tenant: TENANT, what: `thread ${MAIN}` }]);
    const thread = await stage.thread();
    expect([thread.running, queueOf(thread).map(queued => queued.turn)]).toEqual([null, [turn]]);
    expect(await stage.host.stores.runs.openRun(TENANT, stage.device)).toBeNull();
    expect(await stage.polls()).toEqual([]);

    isBroken = false;
    await stage.restart();
    const offer = await stage.offer();
    expect(await stage.host.stores.runs.loadRun(TENANT, runId(offer.attempt.replace(/\.1$/, '')))).not.toBeNull();
    // Nothing of the lost start was told, and nothing is told twice.
    expect(offer.text).toBe('# Message of the owner\ntwo');
  });

  it('in the commit that ends a run loses no answer, since the device says it again', async () => {
    stage = await Stage.open();
    const turn = await stage.says('one');
    const offer = await stage.offer();
    await stage.claims(offer);
    let isBroken = false;
    await stage.restart(breaking(() => isBroken));
    isBroken = true;
    await expect(stage.reports(offer, 'answer one', { document: opens('Work') })).rejects.toThrow();
    expect(await stage.ending(turn)).toBeNull();
    await stage.restart();
    await stage.reports(offer, 'answer one', { document: opens('Work') });
    expect(await stage.texts()).toEqual(['answer one']);
    // Between the end of the run and the next turn.
    await stage.restart();
    expect((await stage.offer()).text).toContain('work of Work');
  });
});

describe('a night', () => {
  const sleeps = () => stage.turns.bots.execute(TENANT, {
    intent: { kind: 'dream', thread: MAIN, new: turnId('night'), request: 'Remember the day.' },
  }, stage.now);

  it('runs in a home that it can write, without the tools of the memory, and leaves no answer that a later turn reads', async () => {
    stage = await Stage.open();
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer one', { session: 's1' });
    await sleeps();
    const night = await stage.offer();
    expect(night.session).toBeNull();
    expect([night.offer.homeAccess, night.offer.agentMemory]).toEqual([undefined, 'none']);
    // It ends in 15 minutes, and knows that. The state of the Host is for who can act on it.
    expect(night.offer.limits).toEqual({ maxDurationMs: 15 * 60_000 });
    expect(night.text).toContain('Time limit: 900000 ms');
    expect(night.text).not.toContain('# State of the Host');
    await stage.completes(night, 'I dreamt', { session: 'night' });
    expect(await stage.ending('night')).toEqual({ kind: 'succeeded', note: null });
    // The conversation goes on where it was.
    await stage.says('two');
    const next = await stage.offer();
    expect(next.text).not.toContain('I dreamt');
    expect(next.text).toContain('two');
  });

  it('ends for a message of the owner, also when the device takes it at that moment', async () => {
    stage = await Stage.open();
    await sleeps();
    const night = await stage.offer();
    await stage.says('wake up');
    await stage.claims(night);
    expect(await stage.offers()).toEqual([]);
    await stage.stops(night);
    expect(await stage.ending('night')).toEqual({ kind: 'cancelled' });
    expect((await stage.offer()).text).toContain('wake up');
  });

  it('without a place ends and waits for nobody', async () => {
    stage = await Stage.open();
    stage.settings.nowhere = 'no model';
    await sleeps();
    expect(await stage.offers()).toEqual([]);
    expect(await stage.ending('night')).toEqual({ kind: 'cancelled' });
    expect(await blockOf()).toBeNull();
    stage.clock.advance(REPORT_MS);
    expect(await stage.offers()).toEqual([]);
  });
});

it('refuses a device limit without a place for a main thread', async () => {
  stage = await Stage.open();
  stage.settings.deviceLimit = 1;
  await stage.says('one');
  stage.clock.advance(1);
  expect((await stage.turns.advance(stage.now)).failed).toMatchObject([{ error: expect.any(RangeError) }]);
});
