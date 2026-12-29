/** What goes out: no message is sent twice blindly, and none is lost without a word to the owner. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DueDelivery, botId, threadId } from '../../index.js';
import { BOT, DAY_MS, OTHER, OWNER, TENANT, breaking } from '../../turns/__tests__/stage.js';
import { FakePlatform, HOUR_MS, Talk, around, held, isWrite, lost, refused, taken } from './talk.js';

let talk: Talk;
afterEach(async () => {
  vi.useRealTimers();
  await talk.stage.dispose();
});

/** How many calls the platform had after each of these times. */
async function callsAfter(platform: FakePlatform, ...times: readonly number[]): Promise<readonly number[]> {
  const calls: number[] = [];
  for (const ms of times) {
    await talk.pass(ms);
    calls.push(platform.calls.length);
  }
  return calls;
}

async function due(): Promise<DueDelivery> {
  const [first] = await talk.messaging.due();
  if (!first) throw new Error('Nothing is due');
  return first;
}

describe('an answer', () => {
  it('goes out once as the reply to its message, and the token is forgotten after that', async () => {
    const platform = new FakePlatform(taken('p1'));
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await talk.shown()).toEqual(['arrived p1']);
    await talk.pass(60_000);
    expect(platform.to).toEqual(['in1 secret-in1']);
    const { id } = await talk.only();
    expect(platform.calls[0]).toMatchObject({ tenant: TENANT, delivery: id, platform: 'chat', content: { kind: 'answer', text: 'Final answer' } });
    expect(await talk.hasToken()).toBe(false);
    expect(await talk.messaging.nextWake()).toBeNull();
  });

  const leak = 'POST https://chat/secret-in1?t=secret%2Din1';
  it.each([
    ['takes it', taken(leak)],
    ['refuses it', refused(leak, null, leak)],
    ['does not know', { kind: 'unknown', why: leak } as const],
    ['fails', async () => { throw new Error(leak); }],
  ])('leaves no token in the store when the adapter repeats it and %s', async (_, then) => {
    talk = await Talk.open(new FakePlatform(then));
    await talk.sends();
    const delivery = await talk.only();
    const action = await talk.stage.host.runs.store.loadRow(TENANT, 'actions', `send/${delivery.id}/1`);
    const stored = `${action?.value}${JSON.stringify(delivery)}`;
    expect(stored).toContain('[redacted]');
    expect(stored).not.toMatch(/secret-in1|secret%2Din1/);
  });

  it('goes out with an empty token when the platform needs none, and nothing is due after that', async () => {
    const platform = new FakePlatform(taken('p1'));
    talk = await Talk.open(platform);
    await talk.sends('in1', { reply: { token: '', expiresAt: talk.now + HOUR_MS } });
    expect(platform.to).toEqual(['in1 ']);
    expect(await talk.shown()).toEqual(['arrived p1']);
    expect(await talk.messaging.nextWake()).toBeNull();
  });

  it.each([
    ['a fraction', (now: number) => now + HOUR_MS + 0.5, ['arrived p1']],
    ['no end', () => Number.POSITIVE_INFINITY, ['arrived p1']],
    ['a time before 1970', () => -1, ['too_late']],
    ['no number', () => Number.NaN, ['too_late']],
  ])('can be a reply until then: %s', async (_, expiresAt, shown) => {
    talk = await Talk.open(new FakePlatform(taken('p1')));
    const reply = { token: 'secret-in1', expiresAt: expiresAt(talk.now) };
    await talk.sends('in1', { reply });
    // The platform can deliver the message again.
    await talk.hears('in1', { reply });
    expect(await talk.shown()).toEqual(shown);
    expect(await talk.messaging.nextWake()).toBeNull();
  });

  it('that comes too late for a reply goes where the owner allowed it', async () => {
    const platform = new FakePlatform(refused('503', 20_000), taken('pushed'));
    talk = await Talk.open(platform);
    await talk.allows();
    await talk.sends('in1', { reply: talk.token('in1', 10_000) });
    await talk.pass(20_000);
    expect(await talk.shown()).toEqual(['too_late', 'arrived pushed']);
    expect(platform.to).toEqual(['in1 secret-in1', 'direct']);
    const [first, second] = platform.calls;
    expect(second?.content).toEqual(first?.content);
    expect(second?.delivery).not.toBe(first?.delivery);
    // The owner has it, so there is nothing for him to do.
    const [late] = await talk.deliveries();
    const undelivered = await talk.stage.host.runs.store.places(TENANT, 'bot.delivery', 'undelivered', BOT, { limit: 9 });
    expect(undelivered).toEqual([]);
    await expect(talk.again(late?.id ?? '')).rejects.toMatchObject({ code: 'not_again' });
    expect(await callsAfter(platform, HOUR_MS)).toEqual([2]);
  });

  it('that went another way and did not arrive there either can be sent again from there', async () => {
    const platform = new FakePlatform(refused('503', 20_000), refused('403', null), taken('again'));
    talk = await Talk.open(platform);
    await talk.allows();
    await talk.sends('in1', { reply: talk.token('in1', 10_000) });
    await talk.pass(20_000);
    expect(await talk.shown()).toEqual(['too_late', 'refused 403']);
    const [, pushed] = await talk.deliveries();
    const again = await talk.again(pushed?.id ?? '');
    await talk.run();
    expect(platform.calls.at(-1)?.delivery).toBe(again);
    expect(platform.to).toEqual(['in1 secret-in1', 'direct', 'direct']);
  });

  it('that is ready too late waits for the owner, who allows a way and sends it again', async () => {
    const platform = new FakePlatform(taken('p1'));
    talk = await Talk.open(platform);
    await talk.hears('in1', { reply: talk.token('in1', 10_000) });
    const offer = await talk.stage.offer();
    await talk.pass(HOUR_MS);
    expect(await talk.hasToken()).toBe(false);
    await talk.stage.completes(offer, 'Final answer');
    await talk.pass(60_000);
    expect(await talk.shown()).toEqual(['too_late']);
    expect(platform.calls).toHaveLength(0);

    const { id } = await talk.only();
    await expect(talk.again(id)).rejects.toMatchObject({ code: 'no_route' });
    await talk.allows();
    await talk.again(id);
    await talk.run();
    expect(await talk.shown()).toEqual(['too_late', 'arrived p1']);
    expect(platform.to).toEqual(['direct']);
  });

  it('that is blank is not sent, and the token is forgotten then too', async () => {
    const platform = new FakePlatform(taken('p1'));
    talk = await Talk.open(platform);
    await talk.hears('in1');
    await talk.stage.completes(await talk.stage.offer(), ' ');
    await talk.run();
    expect(platform.calls).toHaveLength(0);
    expect(await talk.hasToken()).toBe(false);
  });

  it('stands only in the app when there never was a way to the owner', async () => {
    talk = await Talk.open(new FakePlatform(taken('p1')));
    await talk.sends('in1', { reply: null });
    expect(await talk.deliveries()).toEqual([]);
    expect(await talk.stage.texts()).toEqual(['Final answer']);
  });
});

describe('a refusal', () => {
  it('is tried again after its pause, and three times at most', async () => {
    const platform = new FakePlatform(refused('429', 5_000));
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await talk.hasToken()).toBe(true);
    expect(await callsAfter(platform, 4_999, 1, 4_999, 1, 60_000)).toEqual([1, 2, 2, 3, 3]);
    const { id, state } = await talk.only();
    expect(state).toEqual({ kind: 'refused', why: { kind: 'platform', code: '429', words: 'Try again later.' } });
    expect(platform.calls.map(({ delivery }) => delivery)).toEqual([id, id, id]);
    expect(await talk.hasToken()).toBe(false);
  });

  it('without a pause waits longer each time', async () => {
    const platform = new FakePlatform(refused('503', 0));
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await callsAfter(platform, 999, 1, 1_999, 1)).toEqual([1, 2, 2, 3]);
  });

  it.each([
    ['a fraction', 5_000.5, [5_000, 1], [1, 2]],
    ['a negative pause', -5, [999, 1], [1, 2]],
    ['no number', Number.NaN, [999, 1], [1, 2]],
    ['no end', Number.POSITIVE_INFINITY, [60_000, HOUR_MS], [1, 1]],
  ])('is certain also when its pause is %s', async (_, again, times, calls) => {
    const platform = new FakePlatform(refused('429', again));
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await callsAfter(platform, ...times)).toEqual(calls);
    expect(await talk.shown()).toEqual([calls.at(-1) === 1 ? 'refused 429' : 'on_its_way']);
  });

  it.each([['for ever', null, 1], ['for more than a minute', 60_001, 1], ['for a minute', 60_000, 2]])('%s', async (_, again, count) => {
    const platform = new FakePlatform(refused('403', again));
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await callsAfter(platform, 60_000)).toEqual([count]);
  });
});

describe('a message without an answer of the platform', () => {
  it('is never repeated, looked for during a day, and then left to the owner', async () => {
    const platform = new FakePlatform(lost);
    talk = await Talk.open(platform);
    await talk.sends('in1', { reply: talk.token('in1', 2 * DAY_MS) });
    expect(await talk.shown()).toEqual(['unknown']);
    const from = talk.now;
    const { actions } = talk.stage.turns;
    for (let at = await actions.nextWake(); at !== null; at = await actions.nextWake()) await talk.pass(Number(at) - talk.now);
    expect(talk.now - from).toBeGreaterThanOrEqual(DAY_MS);
    expect(talk.now - from).toBeLessThan(DAY_MS + 2 * HOUR_MS);
    expect(platform.looks).toBeGreaterThanOrEqual(10);
    expect(platform.looks).toBeLessThan(99);
    expect(await talk.shown()).toEqual(['unknown']);
    expect(platform.calls).toHaveLength(1);
  });

  it('has arrived when the platform finds it', async () => {
    const platform = new FakePlatform(lost);
    platform.finds = 'there';
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await talk.shown()).toEqual(['arrived ?']);
    expect(await callsAfter(platform, HOUR_MS)).toEqual([1]);
  });

  it('is sent again when the platform certainly does not have it, and three times at most', async () => {
    const platform = new FakePlatform(lost);
    platform.finds = 'not_there';
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await callsAfter(platform, 999, 1, 1_999, 1, 60_000)).toEqual([1, 2, 2, 3, 3]);
    expect(await talk.shown()).toEqual(['lost']);
  });

  it('has 15 seconds, and the adapter hears when they are over', async () => {
    const platform = new FakePlatform(() => new Promise(() => {}));
    talk = await Talk.open(platform);
    await talk.answered();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sending = talk.messaging.send(await due());
    while (platform.calls.length === 0) await new Promise(resolve => { setImmediate(resolve); });
    const pass = async (ms: number) => {
      talk.stage.clock.advance(ms);
      await vi.advanceTimersByTimeAsync(ms);
    };
    await pass(14_999);
    expect(await talk.shown()).toEqual(['on_its_way']);
    expect(platform.calls[0]?.signal.aborted).toBe(false);
    await pass(1);
    await sending;
    expect(platform.calls[0]?.signal.aborted).toBe(true);
    expect(await talk.shown()).toEqual(['unknown']);
    expect(platform.calls).toHaveLength(1);
  });
});

describe('a Host that ends while it sends', () => {
  /** The process ends right after the platform had the message, and before the Host can write that down. */
  async function crashed(finds: FakePlatform['finds']): Promise<FakePlatform> {
    let isGone = false;
    const platform = new FakePlatform(async () => {
      isGone = true;
      return taken('p1');
    }, taken('p2'));
    platform.finds = finds;
    talk = await Talk.open(platform);
    await talk.restart(breaking(() => isGone));
    await talk.answered();
    await expect(talk.messaging.send(await due())).rejects.toThrow('the store is gone');
    await talk.restart();
    expect(await talk.shown()).toEqual(['on_its_way']);
    // Until its time is over, another process could still send it.
    expect(await callsAfter(platform, 14_999)).toEqual([1]);
    expect(platform.looks).toBe(0);
    return platform;
  }

  it('does not send again what the platform has', async () => {
    const platform = await crashed('there');
    expect(await callsAfter(platform, 1, HOUR_MS)).toEqual([1, 1]);
    expect(await talk.shown()).toEqual(['arrived ?']);
  });

  it('sends once more what the platform does not have', async () => {
    const platform = await crashed('not_there');
    expect(await callsAfter(platform, 1, 999, 1, HOUR_MS)).toEqual([1, 1, 2, 2]);
    expect(await talk.shown()).toEqual(['arrived p2']);
  });

  it('sends nothing more when nobody knows, and the owner sees that', async () => {
    const platform = await crashed('unknown');
    expect(await callsAfter(platform, 1, HOUR_MS)).toEqual([1, 1]);
    expect(await talk.shown()).toEqual(['unknown']);
  });

  it('sends nothing more when it stops just before the platform gets the message, and sends it after its next start', async () => {
    const platform = new FakePlatform(taken('p1'));
    platform.finds = 'not_there';
    talk = await Talk.open(platform);
    let step: 'before' | 'sends' | 'begun' = 'before';
    await talk.restart(around(async (name, call) => {
      // The attempt reads its rows after the commit that begins it.
      if (step === 'begun' && name === 'loadRow') talk.stage.host.stop.abort();
      const result = await call();
      if (step === 'sends' && isWrite(name)) step = 'begun';
      return result;
    }));
    await talk.answered();
    const next = await due();
    step = 'sends';
    await talk.messaging.send(next);
    expect(talk.stage.host.stop.signal.aborted).toBe(true);
    expect(platform.calls).toHaveLength(0);
    await talk.restart();
    expect(await callsAfter(platform, 15_000, 1_000)).toEqual([0, 1]);
    expect(await talk.shown()).toEqual(['arrived p1']);
  });

  it('sends after its next start what it had not begun', async () => {
    const platform = new FakePlatform(taken('p1'));
    talk = await Talk.open(platform);
    await talk.answered();
    await talk.restart();
    await talk.run();
    expect(await talk.shown()).toEqual(['arrived p1']);
    expect(platform.calls).toHaveLength(1);
  });
});

describe('two Hosts', () => {
  it('send a message once, and it is on its way until the faster one knows more', async () => {
    const hold = held(taken('p1'));
    const platform = new FakePlatform(hold.then);
    talk = await Talk.open(platform);
    await talk.answered();
    const other = talk.another();
    const it = await due();
    let isDone = false;
    const sends = [talk.messaging.send(it), talk.messaging.send(it), other.messaging.send(it).then(() => { isDone = true; })];
    await hold.begun;
    // The other Host does not wait for the platform.
    await vi.waitFor(() => expect(isDone).toBe(true));
    await new Promise(resolve => { setTimeout(resolve, 20); });
    expect(await talk.shown()).toEqual(['on_its_way']);
    hold.release();
    await Promise.all(sends);
    expect(await talk.shown()).toEqual(['arrived p1']);
    expect(platform.calls).toHaveLength(1);
  });

  it('do not mix up attempts when the first one gets its answer too late', async () => {
    const hold = held(taken('late'));
    const platform = new FakePlatform(hold.then, taken('p2'));
    platform.finds = 'not_there';
    talk = await Talk.open(platform);
    await talk.answered();
    const sending = talk.messaging.send(await due());
    await hold.begun;
    // The time of the first Host is over, and another one looks.
    const other = talk.another();
    for (const ms of [15_000, 1_000]) {
      talk.stage.clock.advance(ms);
      await talk.run(other);
    }
    expect(await talk.shown()).toEqual(['arrived p2']);
    hold.release();
    await sending;
    expect(await callsAfter(platform, HOUR_MS)).toEqual([2]);
    expect(await talk.shown()).toEqual(['arrived p2']);
  });
});

describe('the address that the owner allowed', () => {
  it('takes messages until he switches it off, and what waited then does not come back with a new permission', async () => {
    const platform = new FakePlatform(refused('503', 20_000), taken('p2'));
    talk = await Talk.open(platform);
    await talk.allows();
    await talk.sends('in1', { reply: null });
    expect(platform.to).toEqual(['direct']);
    const before = await talk.allowed();
    // The same address again changes nothing, and what waits still goes there.
    await talk.allows();
    expect(await talk.allowed()).toEqual(before);
    expect(await talk.shown()).toEqual(['on_its_way']);

    await talk.messaging.disallow(TENANT, OWNER, BOT);
    expect(await talk.allowed()).toBeNull();
    expect(await talk.shown()).toEqual(['switched_off']);
    await talk.allows();
    expect((await talk.allowed())?.id).not.toBe(before?.id);
    expect(await callsAfter(platform, 60_000)).toEqual([1]);
  });

  it('gets nothing when he switches it off just before the commit of an attempt, also when that process dies then', async () => {
    const platform = new FakePlatform(taken('p1'));
    talk = await Talk.open(platform);
    let meanwhile: (() => Promise<unknown>) | null = null;
    let writes = Number.POSITIVE_INFINITY;
    await talk.restart(around(async (name, call) => {
      if (isWrite(name)) {
        const act = meanwhile;
        meanwhile = null;
        await act?.();
        writes -= 1;
        if (writes < 0) throw new Error('the store is gone');
      }
      return call();
    }));
    await talk.allows();
    await talk.answered('in1', { reply: null });
    meanwhile = async () => {
      // It takes the permission back, and comes no further.
      writes = 1;
      await expect(talk.messaging.disallow(TENANT, OWNER, BOT)).rejects.toThrow('the store is gone');
      writes = Number.POSITIVE_INFINITY;
    };
    await talk.run();
    expect(meanwhile).toBeNull();
    expect(await talk.shown()).toEqual(['switched_off']);
    expect(platform.calls).toHaveLength(0);
  });
});

it('the owner sends nothing again that he switches off in the same moment', async () => {
  const platform = new FakePlatform(refused('403', null), taken('p2'));
  talk = await Talk.open(platform);
  let meanwhile: (() => Promise<unknown>) | null = null;
  await talk.restart(around(async (name, call) => {
    const act = isWrite(name) ? meanwhile : null;
    if (act) meanwhile = null;
    await act?.();
    return call();
  }));
  await talk.allows();
  await talk.sends('in1', { reply: null });
  const { id } = await talk.only();
  meanwhile = () => talk.messaging.disallow(TENANT, OWNER, BOT);
  await expect(talk.again(id)).rejects.toMatchObject({ code: 'no_route' });
  expect(await talk.shown()).toEqual(['refused 403']);
});

describe('an echo of the platform', () => {
  it('proves that a message arrived of which nobody knew that', async () => {
    const platform = new FakePlatform(lost);
    talk = await Talk.open(platform);
    await talk.sends();
    const { id } = await talk.only();
    expect(await talk.echoes('other', 'echoed')).toBe(false);
    // It comes from another platform, or stands in the conversation of another Bot.
    const ourselves = { kind: 'ourselves', delivery: id } as const;
    const [second, main] = [botId('second'), threadId('second')];
    await talk.stage.turns.create(TENANT, { bot: second, owner: OWNER, name: 'Bob', instructions: '' }, main, 'Main', talk.stage.now);
    for (const more of [{ platform: 'mail' }, { thread: main }]) {
      expect(await talk.receives('echoed', { sender: ourselves, ...more })).toEqual({ kind: 'echo', isKnown: false });
    }
    expect([await talk.echoes(id, 'echoed'), await talk.echoes(id, 'echoed'), await talk.echoes(id, 'another')]).toEqual([true, true, false]);
    // Nobody needs the token any more.
    await talk.run();
    expect(await talk.hasToken()).toBe(false);
    const { looks } = platform;
    expect(await callsAfter(platform, HOUR_MS)).toEqual([1]);
    expect(await talk.shown()).toEqual(['arrived echoed']);
    // Nobody has to ask the platform any more.
    expect(platform.looks).toBe(looks);
  });

  it('can come before the answer of the platform', async () => {
    const hold = held(taken('sent'));
    talk = await Talk.open(new FakePlatform(hold.then));
    await talk.answered();
    const running = talk.run();
    await hold.begun;
    expect(await talk.echoes((await talk.only()).id, 'echoed')).toBe(true);
    hold.release();
    await running;
    expect(await talk.shown()).toEqual(['arrived echoed']);
  });

  it('stops the next attempt', async () => {
    const platform = new FakePlatform(lost);
    platform.finds = 'not_there';
    talk = await Talk.open(platform);
    await talk.sends();
    expect(await talk.echoes((await talk.only()).id, 'echoed')).toBe(true);
    expect(await callsAfter(platform, HOUR_MS)).toEqual([1]);
  });
});

it('the owner sends a message again as a new one, once, and nobody looks for the old one any more', async () => {
  const platform = new FakePlatform(lost, taken('again'));
  talk = await Talk.open(platform);
  await talk.sends('in1', { reply: talk.token('in1', 2 * HOUR_MS) });
  const old = await talk.only();
  await expect(talk.again(old.id, OTHER)).rejects.toMatchObject({ code: 'not_found' });
  await expect(talk.again('none')).rejects.toMatchObject({ code: 'not_found' });
  const [first, second] = await Promise.all([talk.again(old.id), talk.again(old.id)]);
  expect(second).toBe(first);

  const { looks } = platform;
  platform.finds = 'not_there';
  await talk.pass(HOUR_MS);
  expect(platform.looks).toBe(looks);
  const shown = new Map((await talk.deliveries()).map(({ id, again, state }) => [id, { again, state: state.kind }]));
  expect(shown).toEqual(new Map([[old.id, { again: null, state: 'sending' }], [first, { again: old.id, state: 'arrived' }]]));
  expect(platform.to).toEqual(['in1 secret-in1', 'in1 secret-in1']);
  await expect(talk.again(first)).rejects.toMatchObject({ code: 'not_again' });
});

describe('the timer of a Host', () => {
  it('lets nobody wait for a slow platform', async () => {
    const hold = held(taken('slow'));
    talk = await Talk.open(new FakePlatform(hold.then, taken('fast')));
    const waking = talk.messaging.waking();
    await talk.answered('in1');
    await talk.answered('in2');
    expect(await waking.advance(talk.stage.now)).toEqual([]);
    const shown = async () => [...await talk.shown()].sort();
    await vi.waitFor(async () => expect(await shown()).toEqual(['arrived fast', 'on_its_way']));
    hold.release();
    await vi.waitFor(async () => expect(await shown()).toEqual(['arrived fast', 'arrived slow']));
  });

  it('hears once of a message that could not be sent, so that it pauses, and then the message goes out', async () => {
    talk = await Talk.open(new FakePlatform(taken('p1')));
    let isBroken = false;
    await talk.restart(breaking(() => isBroken));
    await talk.answered();
    // It has looked whether the token is still needed.
    expect(await talk.messaging.advance()).toEqual([]);
    const waking = talk.messaging.waking();
    isBroken = true;
    expect(await waking.advance(talk.stage.now)).toEqual([]);
    await vi.waitFor(async () => expect(await waking.nextWake()).toBe(0n));
    isBroken = false;
    expect(await waking.advance(talk.stage.now)).toEqual([{ error: expect.objectContaining({ message: 'the store is gone' }) }]);
    await vi.waitFor(async () => expect(await talk.shown()).toEqual(['arrived p1']));
    expect(await waking.nextWake()).not.toBe(0n);
  });
});
