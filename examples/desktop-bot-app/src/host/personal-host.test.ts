import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Place, type ThreadId, type TurnView, botId, personId, threadId, turnId } from '@byok-sdk/bot-collaboration';
import { DEFAULT_LIMITS, toTitle } from '@byok-sdk/bot-collaboration/rules';
import { Schedule } from '@byok-sdk/host';
import type { Action, Call } from '@byok-sdk/host/extensions';
import { installationId } from '@byok-sdk/kernel';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { DesktopResultRuntime } from '../test/result-runtime.test-support.ts';
import { type PersonalHost, type PersonalHostOptions, PersonalHostPairingError, openPersonalHost, personalHostPaths } from './personal-host.ts';

const OWNER = personId('owner');
const BOT = botId('bot');
const MAIN = threadId('main');
const SEND = 'mail.send';
/** The timer of the Host looks every five seconds, and the first turn of a Bot needs it three times. */
const SLOW = { timeout: 30_000, interval: 50 };

const policy: AgentEgressPolicy = {
  policyRevision: 'test', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 16_384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};

const roots: string[] = [];
const hosts = new Set<PersonalHost>();
afterEach(async () => {
  for (const host of hosts) await host.close();
  hosts.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function newRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-'));
  roots.push(root);
  return root;
}

/** One start of the Host on a root, with a runtime that starts no agent and answers what the test says. */
class Started {
  #messages = 0;

  private constructor(readonly own: PersonalHost, readonly errors: readonly unknown[], private readonly adapter: DesktopResultRuntime) {}

  static async open(storageRoot: string, options: Partial<PersonalHostOptions> = {}): Promise<Started> {
    const adapter = new DesktopResultRuntime();
    const errors: unknown[] = [];
    const own = await openPersonalHost({
      productId: 'personal-host-test', productName: 'Personal Host', releaseVersion: '0.0.0-test', storageRoot, runtimes: [adapter],
      agentEgress: { policy }, daemonRuntime: { longPoll: { retryDelayMs: 20, idleDelayMs: 10 } }, host: { longPollHoldMs: 100 },
      owner: OWNER, keepMs: 7n * 86_400_000n, onError: error => { errors.push(error); },
      product: device => ({
        place: async () => ({ kind: 'at', place: placeOn(device().deviceId, options.actions?.length ? [SEND] : []) }),
        choice: async () => ({ models: [{ id: 'stub', note: null }], withheld: [], replaces: null, accounts: [], limits: null, basis: [] }),
      }),
      ...options,
    });
    hosts.add(own);
    return new Started(own, errors, adapter);
  }

  async close(): Promise<void> {
    await this.own.close();
    hosts.delete(this.own);
  }

  createBot(): Promise<void> {
    return this.own.turns.create(this.own.host.tenant, { bot: BOT, owner: OWNER, name: 'Ada', instructions: 'Be short.' }, MAIN, 'Main', now());
  }

  async openThread(id: string): Promise<ThreadId> {
    const thread = threadId(id);
    await this.own.turns.command(this.own.host.tenant, OWNER, {
      intent: { kind: 'open_thread', bot: BOT, id: thread, forRoutine: false, title: toTitle('Work'), provider: 'stub', availability: 'available' },
    }, now());
    return thread;
  }

  /** The owner writes, and the agent answers with this text and this result. */
  async turn(thread: ThreadId, id: string, text: string, result: unknown = {}): Promise<TurnView> {
    const { own: { host: { tenant }, turns, views }, adapter } = this;
    this.#messages += 1;
    const turn = await turns.say(tenant, OWNER, {
      thread, new: turnId(id), request: { key: id, digest: id }, coalesce: null,
      message: { id, text: `message ${this.#messages}`, quoted: [], images: [], receivedAt: Date.now() },
    }, now());
    const session = await vi.waitFor(async () => {
      const attempt = await views.attempt(tenant, OWNER, thread);
      const running = attempt === null ? undefined : adapter.sessions.get(attempt);
      if (running === undefined) throw new Error(`The turn does not run: ${JSON.stringify((await views.thread(tenant, OWNER, thread)).status)}`);
      return running;
    }, SLOW);
    await session.finish(result, true, text);
    return vi.waitFor(async () => {
      const view = (await this.turnsOf(thread)).find(known => known.turn.id === turn);
      if (!view?.end) throw new Error('The turn has not ended');
      return view;
    }, SLOW);
  }

  async turnsOf(thread: ThreadId): Promise<readonly TurnView[]> {
    const { own: { host: { tenant }, views } } = this;
    return (await views.turns(tenant, OWNER, thread, 'newest')).items;
  }
}

const now = (): bigint => BigInt(Date.now());

function placeOn(deviceId: string, actions: readonly string[]): Place {
  return {
    device: installationId(deviceId), deviceLimit: 4, provider: 'stub', runtime: 'pi', account: { kind: 'default' }, canResume: true,
    target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, toolsets: null, skills: null, toolsVersion: '1',
    actions, egress: policy, limits: DEFAULT_LIMITS, waitMs: 60_000, basis: [],
  };
}

/** Child processes of this test worker. Windows has no such list here. */
function children(): readonly string[] {
  if (process.platform === 'win32') return [];
  try {
    return execFileSync('pgrep', ['-l', '-P', String(process.pid)], { encoding: 'utf8' }).split('\n').map(line => line.trim()).filter(line => line !== '');
  } catch {
    return [];
  }
}

describe('the headless Personal Host', () => {
  it('pairs its device, runs a turn and a confirmed action, and leaves no process', async () => {
    const before = children();
    const sent: Call[] = [];
    const mail: Action = {
      definition: {
        about: { name: SEND, description: 'Sends a mail', inputSchema: '{"type":"object","additionalProperties":false,"required":["text"],"properties":{"text":{"type":"string"}}}' },
        connector: null, repeatable: false, limitMs: 10_000,
      },
      check: () => null,
      run: async call => { sent.push(call); return { kind: 'done', receipt: 'mail 1' }; },
      find: async () => ({ kind: 'unknown', why: 'the test cannot look' }),
    };
    const root = await newRoot();
    const started = await Started.open(root, { deviceCredentials: new InMemoryDeviceCredentialBackend(), actions: [mail] });
    const { own: { host: { tenant }, paths, serverUrl, turns } } = started;
    expect(new URL(serverUrl).hostname).toBe('127.0.0.1');
    if (process.platform !== 'win32') expect((await stat(paths.hostDir)).mode & 0o777).toBe(0o700);

    await started.createBot();
    expect(await started.turn(MAIN, 'hello', 'Hello!')).toMatchObject({ end: { ending: { kind: 'succeeded' } }, answer: { text: 'Hello!' } });

    const work = await started.openThread('work');
    const asked = await started.turn(work, 'draft', 'May I?', { confirmable_action: [{ action: SEND, summary: 'Greet', draft: { text: 'Hi' } }] });
    const [card] = asked.cards;
    if (!card) throw new Error('The turn asked for nothing');
    expect(sent).toEqual([]);
    await turns.command(tenant, OWNER, {
      intent: { kind: 'decide_card', card: card.card.id, new: turnId('after'), by: OWNER, shown: card.card.digest, verdict: 'approve' },
    }, now());
    await vi.waitFor(async () => {
      const [view] = await started.turnsOf(work);
      expect(view?.cards[0]?.end?.ending).toMatchObject({ kind: 'approved', outcome: { kind: 'done', result: 'mail 1' } });
    }, SLOW);
    expect(sent.map(({ input }) => JSON.parse(input) as unknown)).toEqual([{ text: 'Hi' }]);

    await started.close();
    expect((await readdir(paths.hostDir)).filter(name => name.endsWith('.sqlite'))).toEqual(['host.sqlite']);
    await vi.waitFor(() => expect(children()).toEqual(before), { timeout: 5_000 });
    expect(started.errors).toEqual([]);
  }, 150_000);

  it('goes on after a restart, and tells each end once, also one that nobody heard', async () => {
    const root = await newRoot();
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const deaf = await Started.open(root, { deviceCredentials });
    const { own: { host: { tenant }, installation: deviceId, serverUrl } } = deaf;
    await deaf.createBot();
    await deaf.turn(MAIN, 'first', 'One');
    const hour = (new Date().getUTCHours() + 12) % 24;
    await deaf.own.routines.create(tenant, OWNER, { id: threadId('daily'), bot: BOT, schedule: Schedule.of({ minute: 0, hour, tz: 'UTC' }), prompt: 'Report' }, now());
    const routines = async ({ own: { views } }: Started) => (await views.routines(tenant, OWNER, BOT)).items.map(({ routine: { id, next } }) => ({ id, next }));
    const planned = await routines(deaf);
    expect(planned).toEqual([{ id: 'daily', next: expect.any(Number) }]);
    await deaf.close();

    const told: string[] = [];
    const onEnded: PersonalHostOptions['onEnded'] = ({ bot, view }) => { told.push(`${bot} ${view.turn.id}: ${view.answer?.text}`); };
    const hearing = await Started.open(root, { deviceCredentials, onEnded });
    expect(hearing.own).toMatchObject({ installation: deviceId, serverUrl });
    expect(await routines(hearing)).toEqual(planned);
    await vi.waitFor(() => expect(told).toEqual(['bot first: One']), SLOW);
    await hearing.turn(MAIN, 'second', 'Two');
    await vi.waitFor(() => expect(told).toEqual(['bot first: One', 'bot second: Two']), SLOW);
    await hearing.close();

    const again = await Started.open(root, { deviceCredentials, onEnded });
    await again.turn(MAIN, 'third', 'Three');
    await vi.waitFor(() => expect(told).toEqual(['bot first: One', 'bot second: Two', 'bot third: Three']), SLOW);
  }, 150_000);

  it('waits for who hears of an end before it closes, with the Host still open', async () => {
    const hears = Promise.withResolvers<void>();
    const goesOn = Promise.withResolvers<void>();
    const steps: string[] = [];
    const root = await newRoot();
    const started: Started = await Started.open(root, {
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      onEnded: async () => {
        hears.resolve();
        await goesOn.promise;
        const { own: { host: { tenant }, device: daemon, views } } = started;
        const { thread } = await views.thread(tenant, OWNER, MAIN);
        steps.push(`read ${thread.id} while the device is ${daemon.status().lifecycle.phase}`);
      },
    });
    await started.createBot();
    await started.turn(MAIN, 'hello', 'Hello!');
    await hears.promise;
    const closed = started.close().then(() => { steps.push('closed'); });
    goesOn.resolve();
    await closed;
    expect(steps).toEqual(['read main while the device is running', 'closed']);
  }, 60_000);

  it('closes when who hears of an end asks for it, after he is done', async () => {
    const goesOn = Promise.withResolvers<void>();
    const steps: string[] = [];
    const root = await newRoot();
    const started: Started = await Started.open(root, {
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      onEnded: async () => {
        await goesOn.promise;
        const { own } = started;
        await own.close();
        const { thread } = await own.views.thread(own.host.tenant, OWNER, MAIN);
        steps.push(`read ${thread.id} while the device is ${own.device.status().lifecycle.phase}`);
      },
    });
    await started.createBot();
    await started.turn(MAIN, 'hello', 'Hello!');
    goesOn.resolve();
    await vi.waitFor(() => expect(steps).toHaveLength(1), SLOW);
    await started.close();
    expect(steps).toEqual(['read main while the device is running']);
    await vi.waitFor(async () => { await expect(fetch(started.own.serverUrl)).rejects.toThrow(); }, SLOW);
    expect(started.errors).toEqual([]);
  }, 60_000);

  it('serves the routes of the product before those of the Host, until it is closed', async () => {
    const { own } = await Started.open(await newRoot(), {
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      routes: () => request => new URL(request.url).pathname === '/hello' ? Response.json({ ok: true }) : undefined,
      host: { longPollHoldMs: 100, healthz: true },
    });
    expect(await (await fetch(`${own.serverUrl}/hello`)).json()).toEqual({ ok: true });
    expect(await (await fetch(`${own.serverUrl}/healthz`)).json()).toMatchObject({ ok: true });
    expect((await fetch(`${own.serverUrl}/nothing`)).status).toBe(404);
    await own.close();
    await own.close();
    await expect(fetch(`${own.serverUrl}/hello`)).rejects.toThrow();
  }, 60_000);

  it('refuses a device whose credential is gone, and leaves the port free', async () => {
    const root = await newRoot();
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const first = await Started.open(root, { deviceCredentials });
    await first.close();
    const lost = Started.open(root, { deviceCredentials: new InMemoryDeviceCredentialBackend() });
    await expect(lost).rejects.toBeInstanceOf(PersonalHostPairingError);
    await expect(lost).rejects.toMatchObject({ reason: 're_pair_required' });
    const { own: { installation: deviceId, serverUrl } } = await Started.open(root, { deviceCredentials });
    expect({ deviceId, serverUrl }).toEqual({ deviceId: first.own.installation, serverUrl: first.own.serverUrl });
  }, 60_000);

  it.runIf(process.platform === 'linux')('keeps the credential in a private file on Linux when the product says nothing', async () => {
    const root = await newRoot();
    const first = await Started.open(root);
    const { deviceCredentials } = first.own.paths;
    expect(deviceCredentials).toBe(path.join(root, 'host', 'device-credentials.json'));
    expect((await stat(deviceCredentials)).mode & 0o777).toBe(0o600);
    await first.close();
    expect((await Started.open(root)).own.installation).toBe(first.own.installation);
  }, 60_000);

  it('opens a copy of its files on another root, but only with the credential', async () => {
    const [from, to] = [personalHostPaths(await newRoot()), personalHostPaths(await newRoot())];
    const open = ({ agentHomes, deviceCredentials: filePath }: typeof from) => Started.open(agentHomes, { daemon: { deviceCredentials: { filePath } } });
    const source = await open(from);
    await source.createBot();
    await source.turn(MAIN, 'before', 'Before');
    await source.close();

    await mkdir(to.hostDir, { recursive: true, mode: 0o700 });
    await mkdir(to.storeDir, { recursive: true, mode: 0o700 });
    snapshot(from.hostDb, to.hostDb);
    snapshot(path.join(from.storeDir, 'daemon.db'), path.join(to.storeDir, 'daemon.db'));
    await cp(from.loopbackPort, to.loopbackPort);
    await cp(path.join(from.storeDir, 'device.json'), path.join(to.storeDir, 'device.json'));
    await cp(path.join(from.agentHomes, 'agents'), path.join(to.agentHomes, 'agents'), { recursive: true });
    await expect(open(to)).rejects.toMatchObject({ reason: 're_pair_required' });

    await cp(from.deviceCredentials, to.deviceCredentials);
    await chmod(to.deviceCredentials, 0o600);
    const restored = await open(to);
    expect(restored.own).toMatchObject({ installation: source.own.installation, serverUrl: source.own.serverUrl });
    expect(await restored.turnsOf(MAIN)).toMatchObject([{ turn: { id: 'before' }, answer: { text: 'Before' } }]);
    // The session of the main thread belongs to the folder of the first root, so the new turn has a thread of its own.
    expect(await restored.turn(await restored.openThread('fresh'), 'after', 'After')).toMatchObject({ answer: { text: 'After' } });
  }, 150_000);
});

/** As the guide for operators says. */
function snapshot(from: string, to: string): void {
  const db = new DatabaseSync(from);
  try {
    db.exec(`VACUUM INTO '${to.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}
