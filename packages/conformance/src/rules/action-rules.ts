/** Actions that write elsewhere, over a real store. Answers get lost, and the Host stops at every write. */
import { type TenantId, tenantId } from '@byok-sdk/kernel';
import { type Action, Actions, type Asker, Credential, type Ending, GIVE_UP_MS, type Outcome, Registry, type Request } from '@byok-sdk/host/extensions';
import { type RowChange, type RunStore, StoreConflictError } from '@byok-sdk/store';
import { expect, it, vi } from 'vitest';
import type { Stage } from './app-device.js';

const CARDS = 'test.cards';
const INPUT = '{"text":"The quote is ready."}';

/** Another system that gets messages. */
class Mailer {
  readonly sent: string[] = [];
  /** It sends, and its answer comes too late. */
  isMute = false;
  /** It never answers. */
  isHanging = false;
  /** Called by every look before it answers. */
  looking: () => void = () => {};
  /** The call that it had last. */
  signal: AbortSignal | undefined;
  /** So many looks cannot reach the system. */
  blind = 0;

  constructor(readonly clock: Stage['clock']) {}

  registry(description = 'Sends a message.'): Registry {
    const registry = new Registry();
    const action: Action = {
      definition: {
        about: { name: 'crm/send', description, inputSchema: '{"type":"object"}' }, connector: null, repeatable: true, limitMs: 1_000,
      },
      check: (input) => (input.includes('text') ? null : 'no text'),
      run: async ({ id, signal }) => {
        this.sent.push(id);
        this.signal = signal;
        if (this.isHanging) {
          this.clock.advance(999);
          return new Promise<never>(() => {});
        }
        if (this.isMute) this.clock.advance(1_000);
        return { kind: 'done', receipt: id };
      },
      find: async ({ id }): Promise<Outcome> => {
        this.looking();
        if (this.blind > 0) {
          this.blind -= 1;
          return { kind: 'unknown', why: 'no connection' };
        }
        return this.sent.includes(id) ? { kind: 'done', receipt: id } : { kind: 'not_done', why: 'it was not sent' };
      },
    };
    registry.addAction(action);
    return registry;
  }
}

/** A card that shows how its action stands. */
class Card implements Asker {
  /** So many ends cannot be written. */
  failing = 0;

  constructor(readonly store: () => RunStore, readonly tenant: TenantId) {}

  readonly acting: RowChange = { area: CARDS, key: 'card', expected: null, body: '"acting"' };

  async shown(): Promise<Ending | 'acting' | null> {
    const row = await this.store().loadRow(this.tenant, CARDS, 'card');
    return row === null ? null : JSON.parse(row.value) as Ending | 'acting';
  }

  async ended(tenant: TenantId, request: Request, ending: Ending): Promise<readonly RowChange[]> {
    expect([tenant, request.key]).toEqual([this.tenant, 'card']);
    if (this.failing > 0) {
      this.failing -= 1;
      throw new Error('no card');
    }
    const row = (await this.store().loadRow(tenant, CARDS, 'card'))!;
    expect(row.value).toBe('"acting"');
    return [{ area: CARDS, key: 'card', expected: row.revision, body: JSON.stringify(ending) }];
  }
}

const requestOf = (registry: Registry, more: Partial<Request> = {}): Request => ({
  key: 'card', action: 'crm/send', contract: registry.action('crm/send').contract, input: INPUT, connection: null, ...more,
});

export function actionCases(stage: Stage): void {
  function setUp(name: string) {
    const tenant = tenantId(name);
    const mailer = new Mailer(stage.clock);
    const card = new Card(() => stage.host.store, tenant);
    const actionsOf = (registry: Registry, store: RunStore = stage.host.store) => new Actions({ registry, store, clock: stage.clock, asker: card });
    const start = (actions: Actions, request: Request) => actions.start(tenant, request, { rows: [card.acting] });
    /** Lets the time come at which there is something to do. */
    const advance = async (actions: Actions, lateMs = 0): Promise<boolean> => {
      const wake = await actions.nextWake();
      if (wake === null) return false;
      stage.clock.set(new Date(Math.max(stage.clock.now().getTime(), Number(wake) + lateMs)));
      expect(await actions.advance()).toEqual([]);
      return true;
    };
    return { tenant, mailer, card, actionsOf, start, advance };
  }

  it('finds an action whose answer was lost, and does not repeat it', async () => {
    const { tenant, mailer, card, actionsOf, start, advance } = setUp('action-lost');
    mailer.isMute = true;
    const registry = mailer.registry();
    const actions = actionsOf(registry);
    const ending = { kind: 'done', receipt: expect.any(String) };
    const first = await start(actions, requestOf(registry));
    expect(first).toEqual({ kind: 'ended', ending });
    expect(await start(actions, requestOf(registry))).toEqual(first);
    expect(mailer.sent).toHaveLength(1);
    expect(await card.shown()).toEqual({ kind: 'done', receipt: mailer.sent[0] });
    expect(await advance(actions)).toBe(false);
    await expect(actions.start(tenant, requestOf(registry, { input: '{"text":"Something else."}' }))).rejects.toMatchObject({ code: 'key_reused' });
  });

  it('waits no longer than its limit for an action, and tells it to stop', async () => {
    const { mailer, card, actionsOf, start } = setUp('action-hanging');
    mailer.isHanging = true;
    const registry = mailer.registry();
    // The clock of the Host stands still, so somebody else has to move it.
    const stopped = start(actionsOf(registry), requestOf(registry));
    const tick = setInterval(() => stage.clock.advance(1), 5);
    try {
      expect(await stopped).toEqual({ kind: 'ended', ending: { kind: 'done', receipt: mailer.sent[0] } });
    } finally {
      clearInterval(tick);
    }
    expect(mailer.signal?.aborted).toBe(true);
    expect(mailer.sent).toHaveLength(1);
    expect(await card.shown()).toMatchObject({ kind: 'done' });
  });

  it('waits for nothing when the Host stops, and finds out after the next start', async () => {
    const { tenant, mailer, card, actionsOf, advance } = setUp('action-stopping');
    mailer.isHanging = true;
    const registry = mailer.registry();
    const stop = new AbortController();
    const actions = new Actions({ registry, store: stage.host.store, clock: stage.clock, asker: card, signal: stop.signal });
    const underWay = actions.start(tenant, requestOf(registry), { rows: [card.acting] });
    await vi.waitFor(() => expect(mailer.sent).toHaveLength(1));
    stop.abort();
    expect(await underWay).toEqual({ kind: 'open' });
    expect(mailer.signal?.aborted).toBe(true);
    await expect(actions.start(tenant, requestOf(registry, { key: 'other' }))).rejects.toMatchObject({ code: 'unavailable' });
    expect(await card.shown()).toBe('acting');

    expect(await advance(actionsOf(registry))).toBe(true);
    expect(await card.shown()).toEqual({ kind: 'done', receipt: mailer.sent[0] });
    expect(mailer.sent).toHaveLength(1);
  });

  it('counts no look that the end of the Host cut short', async () => {
    const { mailer, card, actionsOf, start, advance } = setUp('action-last-look');
    mailer.isMute = true;
    mailer.blind = 11;
    const registry = mailer.registry();
    await start(actionsOf(registry), requestOf(registry));
    stage.clock.advance(GIVE_UP_MS);
    // A Host that was away looks ten times before it gives up. This leaves the last one.
    for (let look = 0; look < 9; look += 1) expect(await advance(actionsOf(registry))).toBe(true);
    const stop = new AbortController();
    mailer.looking = () => stop.abort();
    const actions = new Actions({ registry, store: stage.host.store, clock: stage.clock, asker: card, signal: stop.signal });
    expect(await advance(actions)).toBe(true);
    expect(stop.signal.aborted).toBe(true);
    expect(await card.shown()).toBe('acting');

    mailer.looking = () => {};
    expect(await advance(actionsOf(registry))).toBe(true);
    expect(await card.shown()).toEqual({ kind: 'done', receipt: mailer.sent[0] });
  });

  it('stops one action when its caller wants it, and finds out later what became of it', async () => {
    const tenant = tenantId('action-stopped');
    const registry = new Registry();
    const { definition } = new Mailer(stage.clock).registry().action('crm/send');
    const ran: { readonly input: string; readonly signal: AbortSignal }[] = [];
    let answer = (_: Outcome): void => undefined;
    const answered = new Promise<Outcome>((resolve) => { answer = resolve; });
    let looks = 0;
    registry.addAction({
      definition, check: () => null,
      run: ({ input, signal }) => {
        ran.push({ input, signal });
        return input === '"stopped"' ? new Promise<never>(() => {}) : answered;
      },
      find: async () => {
        looks += 1;
        return { kind: 'done', receipt: 'found' };
      },
    });
    const actions = new Actions({ registry, store: stage.host.store, clock: stage.clock });
    const [stopped, other] = ['stopped', 'other'].map((key) => requestOf(registry, { key, input: JSON.stringify(key) })) as [Request, Request];
    const stop = new AbortController();
    const first = actions.start(tenant, stopped, { signal: stop.signal });
    const second = actions.start(tenant, other, { signal: new AbortController().signal });
    await vi.waitFor(() => expect(ran).toHaveLength(2));
    stop.abort();
    expect(await first).toEqual({ kind: 'open' });
    expect(ran.map(({ input, signal }) => [input, signal.aborted]).sort()).toEqual([['"other"', false], ['"stopped"', true]]);
    answer({ kind: 'done', receipt: 'sent' });
    expect(await second).toEqual({ kind: 'ended', ending: { kind: 'done', receipt: 'sent' } });

    expect(await actions.start(tenant, stopped)).toEqual({ kind: 'open' });
    expect(looks).toBe(0);
    stage.clock.set(new Date(Number(await actions.nextWake())));
    expect(await actions.advance()).toEqual([]);
    expect(await actions.start(tenant, stopped)).toEqual({ kind: 'ended', ending: { kind: 'done', receipt: 'found' } });
    expect([ran.length, looks]).toEqual([2, 1]);

    // Nothing of it starts after its caller stopped it.
    await expect(actions.start(tenant, requestOf(registry, { key: 'never' }), { signal: stop.signal })).rejects.toMatchObject({ code: 'unavailable' });
    expect(await stage.host.store.loadRow(tenant, 'actions', 'never')).toBeNull();
    expect(ran).toHaveLength(2);
  });

  it('ends an action whose error nobody can log, and stores no text of the error', async () => {
    const { tenant, mailer, card } = setUp('action-broken-log');
    const registry = new Registry();
    const action = mailer.registry().action('crm/send');
    let told = '';
    registry.addAction({
      definition: action.definition, check: () => null,
      run: async () => { throw new Error('connect db://user:pass@host'); },
      find: async () => ({ kind: 'not_done', why: 'it was not sent' }),
    });
    const actions = new Actions({ registry, store: stage.host.store, clock: stage.clock, asker: card, unclear: (_action, why) => {
      told = why;
      throw new Error('no log');
    } });
    const ending = { kind: 'not_done', why: 'it was not sent' };
    expect(await actions.start(tenant, requestOf(registry), { rows: [card.acting] })).toEqual({ kind: 'ended', ending });
    expect(told).toBe('connect db://user:pass@host');
    const row = await stage.host.store.loadRow(tenant, 'actions', 'card');
    expect(row?.value).toContain('it was not sent');
    expect(row?.value).not.toContain('pass@host');
  });

  it('keeps an action open until somebody finds out, and gives up after a day of looks', async () => {
    const found = setUp('action-found');
    found.mailer.isMute = true;
    found.mailer.blind = 3;
    const foundActions = found.actionsOf(found.mailer.registry());
    for (let start = 0; start < 2; start += 1) {
      expect(await found.start(foundActions, requestOf(found.mailer.registry()))).toEqual({ kind: 'open' });
    }
    expect(await found.card.shown()).toBe('acting');
    // One look came with the start.
    for (let look = 0; look < 3; look += 1) expect(await found.advance(foundActions)).toBe(true);
    expect(await found.card.shown()).toMatchObject({ kind: 'done' });
    expect(await found.advance(foundActions)).toBe(false);

    // A Host that was away for days still looks ten times, and one that is late for every look does not look for ever.
    for (const [name, away, late, least, most] of [
      ['action-never', 0, 0, 20, 50], ['action-away', 3 * GIVE_UP_MS, 0, 10, 10], ['action-late', 0, 11 * 60_000, 100, 150],
    ] as const) {
      const { mailer, card, actionsOf, start, advance } = setUp(name);
      mailer.isMute = true;
      mailer.blind = Number.POSITIVE_INFINITY;
      const registry = mailer.registry();
      const actions = actionsOf(registry);
      const begun = stage.clock.now().getTime();
      await start(actions, requestOf(registry));
      stage.clock.advance(away);
      let looks = 0;
      while (await advance(actions, late)) looks += 1;
      expect(looks, name).toBeGreaterThanOrEqual(least);
      expect(looks, name).toBeLessThanOrEqual(most);
      expect(stage.clock.now().getTime() - begun).toBeGreaterThanOrEqual(GIVE_UP_MS);
      expect(await card.shown()).toEqual({ kind: 'unknown' });
      expect(await start(actions, requestOf(registry))).toEqual({ kind: 'ended', ending: { kind: 'unknown' } });
      expect(mailer.sent).toHaveLength(1);
    }
  });

  it('keeps the receipt while its asker fails', async () => {
    const { mailer, card, actionsOf, start } = setUp('action-asker');
    card.failing = 2;
    const registry = mailer.registry();
    await expect(start(actionsOf(registry), requestOf(registry))).rejects.toThrow('no card');
    expect(await start(actionsOf(registry), requestOf(registry))).toMatchObject({ kind: 'ended', ending: { kind: 'done' } });
    // Nobody could look any more, and nobody has to.
    const actions = actionsOf(new Registry());
    stage.clock.set(new Date(Number(await actions.nextWake())));
    expect(await actions.advance()).toMatchObject([{ error: { message: 'no card' } }]);
    expect(await card.shown()).toBe('acting');
    stage.clock.set(new Date(Number(await actions.nextWake())));
    expect(await actions.advance()).toEqual([]);
    expect(await card.shown()).toMatchObject({ kind: 'done' });
    expect(await actions.nextWake()).toBeNull();
    expect(mailer.sent).toHaveLength(1);
  });

  it('starts only what was approved, and only while the rows of its asker stand', async () => {
    const { tenant, mailer, card, actionsOf, start } = setUp('action-approved');
    const approved = requestOf(mailer.registry());
    const changed = mailer.registry('Sends a message to everybody.');
    await expect(start(actionsOf(changed), approved)).rejects.toMatchObject({ code: 'contract_changed' });
    await expect(start(actionsOf(new Registry()), approved)).rejects.toMatchObject({ code: 'not_offered' });

    const actions = actionsOf(mailer.registry());
    const gone = actions.start(tenant, approved, { rows: [{ ...card.acting, expected: 1 }] });
    await expect(gone).rejects.toBeInstanceOf(StoreConflictError);
    const { store } = stage.host;
    await store.writeRows(tenant, { rows: [{ area: CARDS, key: 'rule', expected: null, body: '"allowed"' }] });
    await store.writeRows(tenant, { rows: [{ area: CARDS, key: 'rule', expected: 1, body: '"taken back"' }] });
    const startWith = (revision: number) => actions.start(tenant, approved, { rows: [card.acting], checks: [{ area: CARDS, key: 'rule', revision }] });
    await expect(startWith(1)).rejects.toBeInstanceOf(StoreConflictError);
    expect([mailer.sent, await card.shown()]).toEqual([[], null]);
    expect(await startWith(2)).toMatchObject({ kind: 'ended', ending: { kind: 'done' } });
  });

  it('sends once for requests at the same time', async () => {
    const { tenant, mailer } = setUp('action-together');
    const registry = mailer.registry();
    const actions = new Actions({ registry, store: stage.host.store, clock: stage.clock });
    await Promise.all(Array.from({ length: 8 }, () => actions.start(tenant, requestOf(registry))));
    expect(mailer.sent).toHaveLength(1);
    expect(await actions.start(tenant, requestOf(registry))).toMatchObject({ kind: 'ended', ending: { kind: 'done' } });
  });

  it('works with the account that was confirmed, and stores no credential', async () => {
    const tenant = tenantId('action-account');
    const registry = new Registry();
    registry.addConnector('crm', {
      credential: async (_tenant, connection) => {
        if (connection === 'locked') throw new Error('token-of-acme');
        return connection === 'acme' ? new Credential({ access: 'token-of-acme' }) : null;
      },
    });
    let sent = 0;
    registry.addAction({
      definition: { about: { name: 'crm/send', description: '', inputSchema: '{"type":"object"}' }, connector: 'crm', repeatable: false, limitMs: 1_000 },
      check: () => null,
      run: async ({ credential }) => {
        sent += 1;
        throw new Error(`lost with ${credential!.expose('access')}`);
      },
      find: async ({ credential }) => ({ kind: 'done', receipt: `found with ${credential!.expose('access')}` }),
    });
    const reasons: string[] = [];
    const actions = new Actions({ registry, store: stage.host.store, clock: stage.clock, unclear: (_action, why) => void reasons.push(why) });
    await expect(actions.start(tenant, requestOf(registry))).rejects.toMatchObject({ code: 'not_connected' });
    await expect(actions.start(tenant, requestOf(registry, { connection: 'other' }))).rejects.toMatchObject({ code: 'not_connected' });
    await expect(actions.start(tenant, requestOf(registry, { connection: 'locked' }))).rejects.toMatchObject({ code: 'unavailable' });
    expect(sent).toBe(0);
    expect(await actions.start(tenant, requestOf(registry, { connection: 'acme' })))
      .toEqual({ kind: 'ended', ending: { kind: 'done', receipt: 'found with [redacted]' } });
    expect(reasons).toEqual(['lost with [redacted]']);
    expect(await stage.dump()).not.toContain('token-of-acme');
  });

  it('sends once and keeps the receipt when the Host stops at any write', async () => {
    const points = ['commit 1 before', 'commit 1 after', 'send', 'commit 2 before', 'commit 2 after'];
    for (const [index, point] of points.entries()) {
      const { mailer, card, actionsOf, start, advance } = setUp(`action-stop-${index}`);
      const stopAt = (reached: string) => {
        if (reached === point) throw new Error('The process stopped.');
      };
      let commits = 0;
      const { store } = stage.host;
      const stopping = Object.assign(Object.create(store) as RunStore, {
        commit: async (...args: Parameters<RunStore['commit']>) => {
          // Nothing follows on a process that stopped.
          if (mailer.sent.length > 0 && point === 'send') throw new Error('The process stopped.');
          commits += 1;
          stopAt(`commit ${commits} before`);
          await store.commit(...args);
          stopAt(`commit ${commits} after`);
        },
      });
      const registry = mailer.registry();
      await expect(start(actionsOf(registry, stopping), requestOf(registry)), point).rejects.toThrow('The process stopped.');

      await stage.restart();
      const actions = actionsOf(registry);
      await start(actions, requestOf(registry));
      while (await advance(actions));
      const expected = point === 'commit 1 after' ? { kind: 'not_done', why: 'it was not sent' } : { kind: 'done', receipt: mailer.sent[0] };
      expect(await card.shown(), point).toEqual(expected);
      expect(mailer.sent, point).toHaveLength(point === 'commit 1 after' ? 0 : 1);
    }
  });
}
