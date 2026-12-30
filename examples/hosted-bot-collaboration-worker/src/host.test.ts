/**
 * The handlers of the Worker in this process, over a real Postgres, with a device that a test plays by HTTP. Cloudflare is
 * played too: `waitUntil` is a list, and the alarm rings when the test says so. `worker.test.ts` has the real ones.
 */
import { randomUUID } from 'node:crypto';
import { type TenantId, tenantId } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import { type AgentHomeProjectionPayload, type Envelope, type MessageType, type TaskOfferPayload, createEnvelope } from '@byok-sdk/wire';
import { type TurnView, turnId } from '@byok-sdk/bot-collaboration';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DeviceSimulator, createDeviceSimulator } from '../../../packages/testkit/src/index';
import { HostClock, type Seams } from './clock';
import type { Env } from './env';
import { mainThread } from './host-scopes';
import { PRODUCT_ID } from './product';
import { ADMIN_TOKEN, HARNESS, POSTGRES_URL, REQUIRE_ENV, type Substrate, botOf, configOf, openSubstrate, varsOf } from './substrate.test-support';
import worker from './worker';

if (process.env[REQUIRE_ENV] === '1' && POSTGRES_URL === undefined) throw new Error('BYOK_TEST_POSTGRES_URL is not set');

const BASE = 'https://host.test';
const MAIN = mainThread('main');
const EXECUTOR = { id: HARNESS };
const CAPABILITIES = [
  'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'agent-home-readers', 'agent-memory-selection',
  'agent-home-projection',
];

/** The deployment. {@link seams} holds for whatever begins after it was set. */
class Deployment {
  readonly env: Env;
  seams: Seams = {};
  /** The next alarm in milliseconds since 1970. */
  alarmAt: number | null = null;
  #waiting: Promise<unknown>[] = [];

  constructor(readonly substrate: Substrate) {
    this.env = {
      ...varsOf(substrate),
      BYOK_PG: { connectionString: substrate.connectionString },
      HOST_CLOCK: { idFromName: name => name, get: () => ({ fetch: url => this.#clock.fetch(url) }) },
    };
  }

  get #clock(): HostClock {
    const storage = { getAlarm: async () => this.alarmAt, setAlarm: async (at: number) => { this.alarmAt = at; } };
    return new HostClock({ storage }, this.env, this.seams);
  }

  readonly fetch = (request: Request, seams: Seams = this.seams): Promise<Response> =>
    worker.fetch(request, this.env, { waitUntil: promise => { this.#waiting.push(promise); } }, seams);

  /** Everything after the responses so far. */
  async settled(): Promise<void> {
    while (this.#waiting.length > 0) await Promise.all(this.#waiting.splice(0));
  }

  /** The alarm of the clock, now. */
  async ring(): Promise<void> {
    this.alarmAt = null;
    await this.#clock.alarm();
  }

  async post(route: string, token: string, body: unknown): Promise<{ readonly status: number; readonly body: unknown }> {
    const response = await this.fetch(new Request(`${BASE}${route}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  }

  /** What the operator or an owner gets when nothing is wrong. */
  async ok<T>(route: string, token: string, body: unknown): Promise<T> {
    const answer = await this.post(route, token, body);
    expect(answer).toMatchObject({ status: 200 });
    return answer.body as T;
  }
}

interface Offered {
  readonly attempt: string;
  readonly offer: TaskOfferPayload;
}

const about = <T extends MessageType>(type: T, attempt: string, payload: Parameters<typeof createEnvelope<T>>[1]): Envelope =>
  createEnvelope(type, payload, { taskId: attempt } as never) as Envelope;

/** A device that has the runtime `pi`, and answers what the test says. */
class PlayedDevice {
  readonly #introductions = new Map<string, AgentHomeProjectionPayload>();
  #cursor = 0;

  private constructor(private readonly deployment: Deployment, private readonly simulator: DeviceSimulator, readonly id: string) {}

  static async pair(deployment: Deployment, scope: TenantId): Promise<PlayedDevice> {
    const simulator = await createDeviceSimulator({ baseUrl: BASE, fetch: input => deployment.fetch(input as Request) });
    const { code } = await deployment.ok<{ code: string }>('/host/pairing-code', ADMIN_TOKEN, { scope });
    const { deviceId } = await simulator.pair(code);
    return new PlayedDevice(deployment, simulator, deviceId);
  }

  connect(): Promise<void> {
    return this.#tell(createEnvelope('conn.hello', {
      protocolVersions: [9], capabilities: CAPABILITIES, deviceId: this.id, productId: PRODUCT_ID,
      harnesses: [{ ...EXECUTOR, readerResourceFolders: true, capabilities: { selectionModes: ['device-default'], effort: false } }],
    }));
  }

  /** The new offers, after it has stored who the Bots are. */
  async offers(): Promise<readonly Offered[]> {
    const offers: Offered[] = [];
    for (;;) {
      await this.deployment.settled();
      const events = await this.#poll();
      if (events.length === 0) return offers;
      for (const event of events) {
        if (event.type === 'task.offer') offers.push({ attempt: event.task_id, offer: event.payload });
        if (event.type === 'agent.home.projection') await this.#store(event.payload);
      }
    }
  }

  async offer(): Promise<Offered> {
    const offers = await this.offers();
    expect(offers).toHaveLength(1);
    return offers[0]!;
  }

  claim({ attempt, offer: { agentRef } }: Offered): Promise<void> {
    return this.#tell(about('task.claim', attempt, { deviceId: this.id, executor: EXECUTOR, agentRef, capabilities: { steer: false } }));
  }

  async complete({ attempt, offer: { agentRef } }: Offered, finalMessage: string, document?: unknown): Promise<void> {
    const { agentRef: { profileRevision }, projectionHash } = this.#introductions.get(agentRef.agentId)!;
    await this.#tell(about('task.complete', attempt, {
      executor: EXECUTOR, summary: finalMessage, finalMessage, sessionRef: 'session', agentRef, agentHomeProjection: { profileRevision, projectionHash },
      ...(document === undefined ? {} : { document }),
    }));
  }

  async cancelled({ attempt, offer: { agentRef } }: Offered): Promise<void> {
    await this.#tell(about('task.cancelled', attempt, { executor: EXECUTOR, agentRef }));
  }

  async #tell(...messages: readonly Envelope[]): Promise<void> {
    const { status, body } = await this.simulator.request({ method: 'POST', path: '/byok/messages', body: { messages } });
    expect({ status, body }).toMatchObject({ status: 200, body: { outcomes: messages.map(() => ({ outcome: 'accepted' })) } });
  }

  async #store({ requestId, agentRef, projectionHash, ...rest }: AgentHomeProjectionPayload): Promise<void> {
    this.#introductions.set(agentRef.agentId, { requestId, agentRef, projectionHash, ...rest });
    const { status } = await this.simulator.request({
      method: 'PUT', path: `/byok/agent-home-projections/${requestId}/completion`, body: { requestId, agentRef, projectionHash, outcome: 'applied' },
    });
    expect(status).toBe(200);
  }

  /** What is there now. The Host holds a poll without news, so the device hangs up when the Host has read and found nothing. */
  async #poll(): Promise<readonly Envelope[]> {
    const abort = new AbortController();
    const store = (inner: RunStore) => new Proxy(inner, {
      get(target, name) {
        if (name === 'deliveries') {
          return async (...args: Parameters<RunStore['deliveries']>) => {
            const page = await target.deliveries(...args);
            if (page.length === 0) abort.abort();
            return page;
          };
        }
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === 'function' ? value.bind(target) as unknown : value;
      },
    });
    const response = await this.deployment.fetch(new Request(`${BASE}/byok/events?cursor=${this.#cursor}`, {
      headers: { authorization: `Bearer ${this.simulator.session!.accessToken}` }, signal: abort.signal,
    }), { ...this.deployment.seams, store });
    const { events, cursor } = await response.json() as { events: readonly Envelope[]; cursor: number };
    this.#cursor = cursor;
    return events;
  }
}

describe.skipIf(POSTGRES_URL === undefined)('the Host over Postgres', () => {
  let substrate: Substrate, deployment: Deployment;
  beforeAll(async () => {
    substrate = await openSubstrate();
    deployment = new Deployment(substrate);
  });
  afterAll(async () => { await substrate?.dispose(); });

  /** A scope with the Bot `main` and a device that is connected. */
  async function open() {
    const scope = tenantId(`scope-${randomUUID()}`);
    const owner = await substrate.provision(scope, configOf(botOf('main')));
    await deployment.ok('/host/bots', ADMIN_TOKEN, { scope });
    const device = await PlayedDevice.pair(deployment, scope);
    await device.connect();
    await deployment.settled();
    const say = async (request: string, key: string = randomUUID()) => {
      const { turnId: id } = await deployment.ok<{ turnId: string }>('/host/input', owner, { threadId: MAIN, key, request });
      await deployment.settled();
      return turnId(id);
    };
    const turns = async (thread: string = MAIN) => (await deployment.ok<{ turns: readonly TurnView[] }>('/host/turns', owner, { threadId: thread })).turns;
    return { scope, owner, device, say, turns };
  }

  it('answers a message of the owner without the clock, and shows the answer', async () => {
    const { device, owner, say, turns } = await open();
    const first = await say('Hello', 'key');
    // A repetition is the same message.
    expect(await say('Hello', 'key')).toBe(first);
    const offered = await device.offer();
    expect(offered.offer).toMatchObject({ coordinator: true, agentRef: { agentId: 'main' } });
    await device.claim(offered);
    await device.complete(offered, 'Hello, owner');
    expect(await turns()).toMatchObject([{ turn: { id: first }, end: { ending: { kind: 'succeeded' } }, answer: { text: 'Hello, owner' } }]);
    const { bots } = await deployment.ok<{ bots: readonly unknown[] }>('/host/threads', owner, {});
    expect(bots).toMatchObject([{ profile: { name: 'Bot main' }, main: { words: 'Hello, owner' }, threads: [] }]);
  });

  it('gives a thread to work, and tells the main thread what came out at the alarm', async () => {
    const { device, say, owner, turns } = await open();
    await say('Check the totals');
    const main = await device.offer();
    await device.claim(main);
    await device.complete(main, 'A thread does it', {
      open_thread: [{ localId: 'totals', title: 'Totals', request: 'Add them up', provider: 'default', reason: 'It takes a while' }],
    });
    const work = await device.offer();
    expect(work.offer.instruction).toContain('Add them up');
    await device.claim(work);
    await device.complete(work, 'The total is 7');
    await deployment.settled();
    const { bots: [bot] } = await deployment.ok<{ bots: readonly { threads: readonly { words: string }[] }[] }>('/host/threads', owner, {});
    expect(bot).toMatchObject({ threads: [{ thread: { title: 'Totals' }, words: 'The total is 7' }] });
    await vi.waitFor(async () => {
      await deployment.ring();
      expect(await turns()).toHaveLength(2);
    }, { timeout: 30_000, interval: 1_000 });
    expect((await device.offer()).offer.instruction).toContain('The total is 7');
  }, 60_000);

  it.each([
    ['as soon as one connects', false],
    ['at the next alarm when the work after its connection is lost', true],
  ])('starts a turn that waited for a device %s', async (_, isLost) => {
    const scope = tenantId(`scope-${randomUUID()}`);
    const owner = await substrate.provision(scope, configOf(botOf('main')));
    await deployment.ok('/host/bots', ADMIN_TOKEN, { scope });
    await deployment.ok('/host/input', owner, { threadId: MAIN, key: 'k', request: 'Hello' });
    await deployment.settled();
    const { bots } = await deployment.ok<{ bots: readonly unknown[] }>('/host/threads', owner, {});
    expect(bots).toMatchObject([{ main: { status: { kind: 'needs_you', need: { kind: 'blocked', block: { reason: 'Pair a device first.' } } } } }]);
    const device = await PlayedDevice.pair(deployment, scope);
    if (isLost) deployment.seams = { pass: async (cause, pass) => { if (cause === 'alarm') await pass(); } };
    try {
      await device.connect();
      if (isLost) {
        expect(await device.offers()).toEqual([]);
        await deployment.ring();
      }
    } finally {
      deployment.seams = {};
    }
    await device.offer();
  });

  describe('an action', () => {
    /** The Bot works in a thread and proposes a note. */
    async function proposed(title: string) {
      const home = await open();
      const { device, say, owner, turns } = home;
      await say('Put it on the board');
      const main = await device.offer();
      await device.claim(main);
      await device.complete(main, 'A thread does it', {
        open_thread: [{ localId: 'note', title: 'Note', request: 'Put it on the board', provider: 'default', reason: 'It can propose it' }],
      });
      const work = await device.offer();
      await device.claim(work);
      await device.complete(work, 'Shall I?', { confirmable_action: [{ action: 'board.note', summary: 'A note', draft: { title } }] });
      await deployment.settled();
      const { bots: [bot] } = await deployment.ok<{ bots: readonly { threads: readonly { thread: { id: string } }[] }[] }>('/host/threads', owner, {});
      const thread = bot!.threads[0]!.thread.id;
      const card = async () => (await turns(thread)).flatMap(({ cards }) => cards)[0]!;
      const decide = async (verdict: 'approve' | 'reject') => {
        const { card: { id, digest } } = await card();
        await deployment.ok('/host/decide', owner, { cardId: id, digest, verdict });
        await deployment.settled();
      };
      const notes = async () => (await substrate.core.board.list(home.scope, {})).items.map(item => item.title);
      return { card, decide, notes };
    }

    it('happens at the alarm that the word of the owner asks for', async () => {
      const { card, decide, notes } = await proposed('Bring milk');
      deployment.alarmAt = Date.now() + 10_000;
      await decide('approve');
      expect(deployment.alarmAt).toBeLessThanOrEqual(Date.now());
      expect(await notes()).toEqual([]);
      await deployment.ring();
      expect(await notes()).toEqual(['Bring milk']);
      expect((await card()).end?.ending).toMatchObject({ kind: 'approved', outcome: { kind: 'done', result: 'The note is on the board.' } });
    });

    it('does not happen after a no', async () => {
      const { card, decide, notes } = await proposed('Never');
      await decide('reject');
      await deployment.ring();
      expect(await notes()).toEqual([]);
      expect((await card()).end?.ending).toEqual({ kind: 'rejected' });
    });

    it('happens once when the alarm is cut off right after it, and a later alarm finds it', async () => {
      const { card, decide, notes } = await proposed('Once');
      await decide('approve');
      // From here on this alarm writes nothing any more, as if its instance was gone.
      let isGone = false;
      deployment.seams = {
        store: store => new Proxy(store, {
          get(target, name) {
            const value: unknown = Reflect.get(target, name, target);
            if (typeof value !== 'function') return value;
            return async (...args: unknown[]): Promise<unknown> => {
              isGone ||= (await notes()).length > 0;
              if (isGone && (name === 'commit' || name === 'writeRows')) throw new Error('the instance is gone');
              return Reflect.apply(value, target, args) as unknown;
            };
          },
        }),
      };
      await deployment.ring();
      expect(isGone).toBe(true);
      expect(await notes()).toEqual(['Once']);
      expect((await card()).end).toBeNull();
      deployment.seams = {};
      await vi.waitFor(async () => {
        await deployment.ring();
        expect((await card()).end?.ending).toMatchObject({ outcome: { kind: 'done' } });
      }, { timeout: 60_000, interval: 2_000 });
      expect(await notes()).toEqual(['Once']);
    }, 90_000);
  });

  it('stops a turn that runs, which ends when the device says so', async () => {
    const { device, say, owner, turns } = await open();
    const turn = await say('Keep running');
    const offered = await device.offer();
    await device.claim(offered);
    const cancel = () => deployment.ok('/host/cancel', owner, { turnId: turn });
    expect(await cancel()).toEqual({ turnId: turn, result: 'cancelled' });
    expect(await cancel()).toEqual({ turnId: turn, result: 'cancel_pending' });
    await device.cancelled(offered);
    expect(await turns()).toMatchObject([{ end: { ending: { kind: 'cancelled' } } }]);
  });

  it('sets the clock going from the cron when it has no alarm, and only then', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      deployment.alarmAt = null;
      await worker.scheduled({ cron: '* * * * *' }, deployment.env);
      expect(deployment.alarmAt).not.toBeNull();
      const set = deployment.alarmAt;
      await worker.scheduled({ cron: '* * * * *' }, deployment.env);
      expect(deployment.alarmAt).toBe(set);
    } finally { logged.mockRestore(); }
  });

  it('has no hot alarm: one with nothing to do sets the next one at its usual distance', async () => {
    await vi.waitFor(async () => {
      const before = Date.now();
      await deployment.ring();
      expect(deployment.alarmAt).toBeGreaterThanOrEqual(before + 10_000);
    }, { timeout: 60_000, interval: 2_000 });
  }, 90_000);

  it('goes on with the other scopes when the product fails for one, and pauses', async () => {
    const [broken, healthy] = [await open(), await open()];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      deployment.seams = { pass: async () => {} };
      await broken.say('private words');
      await healthy.say('Hello');
      deployment.seams = {};
      // The settings of the first scope cannot be read any more.
      await substrate.pool.query(`UPDATE "${substrate.hostSchema}".host_scope SET config = '{"bots": 1}' WHERE scope = $1`, [broken.scope]);
      const before = Date.now();
      await deployment.ring();
      expect(deployment.alarmAt).toBeGreaterThanOrEqual(before + 5_000);
      await healthy.device.offer();
      expect(logged.mock.calls.length).toBeGreaterThan(0);
      expect(JSON.stringify(logged.mock.calls)).not.toContain('private words');
    } finally {
      logged.mockRestore();
      await substrate.pool.query(`DELETE FROM "${substrate.hostSchema}".host_scope WHERE scope = $1`, [broken.scope]);
    }
  }, 60_000);

  it('refuses whoever has no session, and what does not fit, and writes nothing', async () => {
    const { owner, turns } = await open();
    const other = await open();
    const said = { threadId: MAIN, key: 'k', request: 'Hello' };
    expect(await deployment.post('/host/input', 'no-session', said)).toEqual({ status: 401, body: { error: 'unauthenticated' } });
    expect(await deployment.post('/host/passes', owner, {})).toEqual({ status: 401, body: { error: 'unauthenticated' } });
    expect(await deployment.post('/host/input', owner, { ...said, request: 7 })).toEqual({ status: 400, body: { error: 'invalid_input' } });
    expect(await deployment.post('/host/input', owner, { ...said, threadId: 'nobody' })).toEqual({ status: 404, body: { error: 'not_found' } });
    const theirs = await other.say('Hello');
    expect(await deployment.post('/host/cancel', owner, { turnId: theirs })).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(await turns()).toEqual([]);
  });

  it('cleans up without a failure', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await worker.scheduled({ cron: '17 * * * *' }, deployment.env);
      expect(logged.mock.calls).toEqual([]);
    } finally { logged.mockRestore(); }
  });
});
