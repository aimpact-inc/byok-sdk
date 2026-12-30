/** One Bot on one Host over a file, with a device that is played through the HTTP of the Host. The test sets the time. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Runs, createHmacTokenSigner, createWebCrypto } from '@byok-sdk/host';
import { type Action, type Call as ActionCall, Credential, type Outcome, Registry } from '@byok-sdk/host/extensions';
import { type InstallationId, type TenantId, contentHash, installationId } from '@byok-sdk/kernel';
import { type RowCheck, type RunStore } from '@byok-sdk/store';
import { createMutableClock } from '@byok-sdk/store/internal';
import { composeFacadeStores, serverTenantId } from '@byok-sdk/store/sqlite';
import {
  type AgentHomeProjectionCompletionRequest, type AgentHomeProjectionPayload, type AgentMessageServerContext, type Envelope, type InputImageBlobRef,
  type MessageType, type TaskOfferPayload, type TerminalInferenceUsage, createEnvelope,
} from '@byok-sdk/wire';
import { generateEd25519KeyPair } from '@byok-sdk/wire/crypto';
import { expect } from 'vitest';
import {
  type Answer, type Approved, type Call, type Choice, type DreamPlacement, Ear, type Intent, type Model, type OutcomeOffer, type Place,
  type Placed, type Product, type Profile, type ThreadId, type TurnId, Turns, botId, personId, threadId, turnId,
} from '../../index.js';
import { type Card, DEFAULT_LIMITS, type Replaced, type Reply, type Thread, asksOf } from '../../rules/index.js';

export const PRODUCT = 'product';
export const TENANT = serverTenantId(PRODUCT);
export const BOT = botId('bot');
export const OWNER = personId('owner');
export const OTHER = personId('other');
export const MAIN = threadId('main');
export const SEND = 'mail.send';
export const DRAFT = '{"text":"Hello","n":1.5}';
export const WAIT_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const PROFILE: Profile = { bot: BOT, owner: OWNER, name: 'Ada', instructions: 'Be short.' };

const EXECUTOR = { id: 'codex' };
const CAPABILITIES = [
  'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'agent-home-readers', 'agent-memory-selection',
  'agent-home-projection', 'agent-message-egress', 'input-images', 'skill-selection',
];
const EGRESS = {
  policyRevision: 'policy',
  activity: { delivery: 'latest-value' as const, maxCoalesceMs: 250, maxEventBytes: 262_144 },
  reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 8_192 },
  transfers: { workspace: 'disabled' as const, transcript: 'disabled' as const, artifact: 'disabled' as const },
};

/** What the product of the test decides. A test changes it between two steps. */
export interface Settings {
  nowhere: string | null;
  /** The device of the place. `null`: the one that is paired. */
  device: InstallationId | null;
  /** A thread whose turns the product now sends to another device. */
  moved: { readonly thread: ThreadId; readonly device: InstallationId } | null;
  /** The product cannot read its settings. */
  isDown: boolean;
  deviceLimit: number;
  models: readonly Model[];
  withheld: readonly string[];
  replaces: Replaced | null;
  /** The account that the actions can use. */
  account: string | null;
  skills: readonly string[] | null;
  toolsVersion: string;
  actions: readonly string[];
  mainTools: boolean;
  outcome: OutcomeOffer | null;
  message: AgentMessageServerContext | null;
  /** What the product says about a night, by the last turn that an earlier one covered. `null`: it has no opinion. */
  night: ((after: TurnId | null) => Omit<DreamPlacement, 'placed'>) | null;
  /** Rows that the product reads for a place or a choice, and that have to stay as they are. */
  readonly basis: Partial<Record<'place' | 'choice', () => Promise<readonly RowCheck[]>>>;
  /** Happens once, at this moment. */
  readonly meanwhile: Partial<Record<Moment, () => Promise<unknown>>>;
}

/**
 * The product looks for a place, for the models of a Bot, or for the shape of the result after that, or for the account of
 * an action. It has read its {@link Settings.basis} then.
 */
type Moment = 'place' | 'choice' | 'outcome' | 'account';

async function reach({ meanwhile }: Settings, moment: Moment): Promise<void> {
  const act = meanwhile[moment];
  delete meanwhile[moment];
  await act?.();
}

class TestProduct implements Product {
  constructor(private readonly settings: Settings, private readonly device: InstallationId) {}

  async place(_: TenantId, thread: Pick<Thread, 'id'>): Promise<Placed> {
    const { settings } = this;
    const basis = await settings.basis.place?.() ?? [];
    await reach(settings, 'place');
    if (settings.isDown) throw new Error('no settings');
    if (settings.nowhere !== null) return { kind: 'nowhere', reason: settings.nowhere, basis: [] };
    const { moved } = settings;
    const place: Place = {
      device: moved?.thread === thread.id ? moved.device : settings.device ?? this.device,
      deviceLimit: settings.deviceLimit,
      provider: 'fast',
      runtime: 'codex',
      account: { kind: 'default' },
      canResume: true,
      target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
      toolsets: [],
      skills: settings.skills,
      toolsVersion: settings.toolsVersion,
      actions: settings.actions,
      egress: EGRESS,
      limits: DEFAULT_LIMITS,
      waitMs: WAIT_MS,
      basis,
    };
    return { kind: 'at', place };
  }

  async choice(): Promise<Choice> {
    const basis = await this.settings.basis.choice?.() ?? [];
    await reach(this.settings, 'choice');
    const { models, withheld, replaces } = this.settings;
    return { models, withheld, replaces, accounts: [{ action: SEND, id: 'a', label: 'Ada\'s mail' }], limits: null, basis };
  }

  async outcomeOffer() {
    await reach(this.settings, 'outcome');
    return this.settings.outcome;
  }

  async messageEgress() {
    const { message: context } = this.settings;
    return context && { requirement: { mode: 'required' as const, contract: 'reply/v1', contentType: 'text/markdown' as const, maxBytes: 1024 }, context };
  }

  mainUsesTaskTools(): boolean {
    return this.settings.mainTools;
  }

  get dreamPlacement(): Product['dreamPlacement'] {
    const { night } = this.settings;
    return night ? async (tenant, thread, after) => ({ placed: await this.place(tenant, thread), ...night(after) }) : undefined;
  }
}

/** The mails that went out. They are outside of the Host, so they stay when it ends. */
export class Mails implements Action {
  readonly sent: string[] = [];
  /** Sends and never says so. */
  isMute = false;
  /** Happens once, right after a mail went out. */
  afterwards: (() => void) | null = null;

  definition = {
    about: { name: SEND, description: 'Sends a mail', inputSchema: '{"type":"object"}' }, connector: 'mail', repeatable: true, limitMs: 1_000,
  };

  check(input: string): string | null {
    if (input.includes('broken')) throw new Error('a bug of the product');
    return input.includes('text') ? null : 'a mail needs `text`';
  }

  async run(call: ActionCall): Promise<Outcome> {
    this.sent.push(call.input);
    this.afterwards?.();
    this.afterwards = null;
    return this.isMute ? new Promise<never>(() => {}) : this.find(call);
  }

  async find({ input }: ActionCall): Promise<Outcome> {
    return this.sent.includes(input) ? { kind: 'done', receipt: 'mail 1' } : { kind: 'not_done', why: 'it was not sent' };
  }
}

/** One offer, as the device reads it. */
export class Offered {
  constructor(readonly attempt: string, readonly offer: TaskOfferPayload) {}

  /** The instruction without the line that names the role. */
  get text(): string {
    const { instruction } = this.offer;
    if (typeof instruction !== 'string') throw new Error('The offer has no text');
    return instruction.slice(instruction.indexOf('\n\n') + 2);
  }

  /** The session that goes on, or `null` for a new one. */
  get session(): string | null {
    return this.offer.session.mode === 'resume' ? this.offer.session.sessionRef : null;
  }

  /** Whether its thread only hands out work and gets no tools of a task. */
  get isCoordinator(): boolean {
    return 'coordinator' in this.offer && this.offer.coordinator === true;
  }

  get revision(): string {
    return this.offer.agentRef.profileRevision;
  }
}

interface Device {
  readonly id: InstallationId;
  readonly token: string;
}

interface Host {
  readonly app: App;
  readonly runs: Runs;
  readonly turns: Turns;
  readonly stores: ReturnType<typeof composeFacadeStores>;
  readonly stop: AbortController;
}

export interface Result {
  readonly session?: string;
  readonly document?: unknown;
  readonly usage?: TerminalInferenceUsage;
  /** Files of the memory that it changed although it may only read them. */
  readonly memoryChanged?: readonly string[];
}

/** Changes a store so that its commits, or all of its writes, fail while `isBroken` says so, as if the process died before. */
export const breaking = (isBroken: () => boolean, writes: readonly (string | symbol)[] = ['commit', 'writeRows']) => (store: RunStore): RunStore =>
  new Proxy(store, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        if (writes.includes(name) && isBroken()) return Promise.reject(new Error('the store is gone'));
        return Reflect.apply(value, target, args);
      };
    },
  });

const about = <T extends MessageType>(type: T, attempt: string, payload: Parameters<typeof createEnvelope<T>>[1]): Envelope =>
  createEnvelope(type, payload, { taskId: attempt } as never) as Envelope;

const helloOf = (deviceId: InstallationId, without: readonly string[] = []) => createEnvelope('conn.hello', {
  protocolVersions: [9], capabilities: CAPABILITIES.filter(name => !without.includes(name)), deviceId, productId: PRODUCT,
  harnesses: [{ id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }],
});

export const usage = (of: Omit<TerminalInferenceUsage, 'clientVersion' | 'reportedAt'>): TerminalInferenceUsage =>
  ({ ...of, clientVersion: '1', reportedAt: '2026-01-01T00:00:00.000Z' });

/** An answer that opens threads with these names. */
export const opens = (...names: readonly string[]) => ({
  open_thread: names.map(name => ({ localId: name, title: name, request: `work of ${name}`, provider: 'fast', reason: 'x' })),
});

export const proposes = (account: string, draft: string) => ({
  confirmable_action: [{ action: SEND, account, summary: 'Greet', draft: JSON.parse(draft) as unknown }],
});

export class Stage {
  readonly clock: ReturnType<typeof createMutableClock> = createMutableClock(new Date());
  readonly mails = new Mails();
  readonly settings: Settings = {
    nowhere: null, device: null, moved: null, isDown: false, deviceLimit: 16, models: [{ id: 'fast', note: null }], withheld: [], replaces: null, account: 'a', skills: null,
    toolsVersion: '1', actions: [SEND], mainTools: false, outcome: null, message: null, night: null,
    basis: {}, meanwhile: {},
  };
  /** What the device does with an introduction. `null` when it never answers. */
  takes: AgentHomeProjectionCompletionRequest['outcome'] | null = 'applied';
  /** The device lost the introductions, and nobody knows. */
  hasLost = false;
  readonly #directory = mkdtempSync(join(tmpdir(), 'byok-turns-'));
  readonly #secret = crypto.getRandomValues(new Uint8Array(32));
  /** The introduction that the device got last, by its agent. */
  readonly #introductions = new Map<string, AgentHomeProjectionPayload>();
  #host: Host | null = null;
  #device: Device | null = null;
  #messages = 0;
  /** The last delivery that the device read. */
  #cursor = 0;

  /** The device cannot do what `without` names. It is `at` now. */
  static async open({ without = [], at }: { readonly without?: readonly string[]; readonly at?: Date } = {}): Promise<Stage> {
    const stage = new Stage();
    await stage.#pair();
    // The store of the pairing codes has the time of the machine.
    if (at) stage.clock.set(at);
    await stage.connects({ without });
    await stage.restart();
    // A repetition changes nothing.
    for (let times = 0; times < 2; times += 1) await stage.turns.create(TENANT, PROFILE, MAIN, 'Main', stage.now);
    return stage;
  }

  /** Ends the process of the Host and starts another one over the same file. `wrap` changes what it sees of its store. */
  async restart(wrap: (store: RunStore) => RunStore = store => store): Promise<void> {
    await this.#close();
    this.#start(wrap);
  }

  /** The next process has a version of the product without the action. */
  async restartWithoutAction(): Promise<void> {
    await this.#close();
    this.#start(store => store, []);
  }

  async dispose(): Promise<void> {
    await this.#close();
    rmSync(this.#directory, { recursive: true, force: true });
  }

  async #close(): Promise<void> {
    this.#host?.stop.abort();
    await this.#host?.stores.close();
    this.#host = null;
  }

  #start(wrap: (store: RunStore) => RunStore, offered: readonly Action[] = [this.mails]): void {
    const crypto = createWebCrypto();
    const { clock, settings } = this;
    const stores = composeFacadeStores({
      tenant: TENANT, maxBlobSizeBytes: 1_024, storage: { kind: 'sqlite', path: join(this.#directory, 'host.sqlite') }, crypto, presenceTtlMs: 1_000,
      onRateLimited: () => {},
    });
    const registry = new Registry();
    registry.addConnector('mail', {
      credential: async (_, connection) => {
        await reach(settings, 'account');
        return connection === settings.account ? new Credential({ token: 'secret' }) : null;
      },
    });
    for (const action of offered) registry.addAction(action);
    const ear = new Ear({ product: new TestProduct(settings, this.#device?.id ?? installationId('none')), registry });
    const runs = new Runs(wrap(stores.runs), {
      devices: stores.cloud.devices, drafts: stores.cloud.agentMessageDraft, board: stores.core.board, follower: ear,
    });
    const app = new App({
      runs, stores: stores.cloud, core: stores.core, proofReceiptRetention: { authority: stores.proofReceiptAuthority }, crypto, clock,
      tokenSigner: createHmacTokenSigner(this.#secret, clock), accessTokenTtlSeconds: 1_000 * 86_400, longPollHoldMs: 0,
    });
    const stop = new AbortController();
    this.#host = { app, runs, turns: new Turns({ runs, clock, keepMs: BigInt(7 * DAY_MS), signal: stop.signal }), stores, stop };
  }

  async #pair(): Promise<void> {
    this.#start(store => store);
    this.#device = await this.#enrolls();
  }

  async #enrolls(): Promise<Device> {
    const { code } = await this.host.app.createPairingCode(TENANT, { productId: PRODUCT });
    const { publicKeyBase64Url } = await generateEd25519KeyPair();
    const response = await this.request('POST', '/byok/pair', {
      pairingCode: code, deviceName: 'Device', devicePublicKey: publicKeyBase64Url, expectedDeviceDigest: null,
    });
    const { deviceId, accessToken } = await response.json() as { deviceId: string; accessToken: string };
    return { id: installationId(deviceId), token: accessToken };
  }

  get host(): Host {
    if (!this.#host) throw new Error('No process of the Host runs');
    return this.#host;
  }

  get turns(): Turns {
    return this.host.turns;
  }

  get device(): InstallationId {
    if (!this.#device) throw new Error('No device is paired');
    return this.#device.id;
  }

  get now(): bigint {
    return BigInt(this.clock.now().getTime());
  }

  // --- the device ---

  /** The device says what it can do. */
  connects({ without = [] }: { readonly without?: readonly string[] } = {}): Promise<void> {
    return this.tells(helloOf(this.device, without));
  }

  /** Pairs one more device, which takes the introduction of the Bot at once. */
  async pairsAnother(): Promise<InstallationId> {
    const other = await this.#enrolls();
    await this.request('POST', '/byok/messages', { messages: [helloOf(other.id)] }, other);
    await this.host.runs.giveHome(TENANT, other.id, BOT, this.introduction().text, this.now);
    const response = await this.request('GET', '/byok/events?cursor=0', undefined, other);
    const { events } = await response.json() as { events: readonly Envelope[] };
    for (const event of events) {
      if (event.type !== 'agent.home.projection') continue;
      const { requestId, agentRef, projectionHash } = event.payload;
      await this.request('PUT', `/byok/agent-home-projections/${requestId}/completion`, { requestId, agentRef, projectionHash, outcome: 'applied' }, other);
    }
    return other.id;
  }

  async request(method: string, path: string, body?: unknown, device = this.#device): Promise<Response> {
    const response = await this.host.app.fetch(new Request(`http://host.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(device ? { authorization: `Bearer ${device.token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    if (response.status !== 200) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return response;
  }

  /** What the Host says to messages of the device. Each of them has to be accepted. */
  async tells(...messages: readonly Envelope[]): Promise<void> {
    const response = await this.request('POST', '/byok/messages', { messages });
    const { outcomes } = await response.json() as { outcomes: readonly { outcome: string; reason?: string }[] };
    expect(outcomes).toEqual(messages.map(() => expect.objectContaining({ outcome: 'accepted' })));
  }

  /** What came for the device since it looked last. */
  async polls(): Promise<readonly Envelope[]> {
    const response = await this.request('GET', `/byok/events?cursor=${this.#cursor}`);
    const { events, cursor } = await response.json() as { events: readonly Envelope[]; cursor: number };
    this.#cursor = cursor;
    return events;
  }

  /** Lets the Host do everything that waits, and reads the new offers. */
  async offers(): Promise<readonly Offered[]> {
    const offers: Offered[] = [];
    for (;;) {
      expect(await this.advance()).toEqual([]);
      const { offers: found, hasAnswered } = await this.reads();
      offers.push(...found);
      if (!hasAnswered) return offers;
    }
  }

  async reads(): Promise<{ readonly offers: readonly Offered[]; readonly hasAnswered: boolean }> {
    const offers: Offered[] = [];
    let hasAnswered = false;
    for (const event of await this.polls()) {
      if (event.type === 'task.offer') offers.push(new Offered(event.task_id, event.payload));
      if (event.type !== 'agent.home.projection') continue;
      this.#introductions.set(event.payload.agentRef.agentId, event.payload);
      if (this.takes === null) continue;
      await this.answers(this.takes, event.payload.agentRef.agentId);
      hasAnswered = true;
    }
    return { offers, hasAnswered };
  }

  /** The one offer that comes now. */
  async offer(): Promise<Offered> {
    const [offer, ...others] = await this.offers();
    if (!offer || others.length > 0) throw new Error(offer ? 'More than one offer came' : 'No offer came');
    return offer;
  }

  /** The one offer for a thread beside the main one, which can have news at the same time. */
  async workerOffer(): Promise<Offered> {
    const [offer, ...others] = (await this.offers()).filter(({ isCoordinator }) => !isCoordinator);
    if (!offer || others.length > 0) throw new Error('Not one worker starts');
    return offer;
  }

  introduction(agent: string = BOT): AgentHomeProjectionPayload & { readonly text: string } {
    const payload = this.#introductions.get(agent);
    if (!payload) throw new Error(`The device has no introduction of ${agent}`);
    return { ...payload, text: (payload.projection as { readonly persona: string }).persona };
  }

  /** The device says what it did with the introduction that it got last. */
  async answers(outcome: AgentHomeProjectionCompletionRequest['outcome'], agent: string = BOT): Promise<void> {
    const { requestId, agentRef, projectionHash } = this.introduction(agent);
    await this.request('PUT', `/byok/agent-home-projections/${requestId}/completion`, { requestId, agentRef, projectionHash, outcome });
  }

  claims({ attempt, offer: { agentRef } }: Offered): Promise<void> {
    return this.tells(about('task.claim', attempt, { deviceId: this.device, executor: EXECUTOR, agentRef, capabilities: { steer: true } }));
  }

  /** The device claims the run and completes it with this answer. */
  async completes(of: Offered, text: string, result?: Result): Promise<void> {
    await this.claims(of);
    await this.reports(of, text, result);
  }

  /** The device completes a run that it has claimed. */
  async reports(of: Offered, text: string, { session = 'session', document, usage: used, memoryChanged }: Result = {}): Promise<void> {
    const { attempt, offer: { agentRef } } = of;
    const { agentRef: { profileRevision }, projectionHash } = this.introduction(agentRef.agentId);
    await this.tells(about('task.complete', attempt, {
      executor: EXECUTOR,
      summary: 'everything',
      finalMessage: text,
      sessionRef: session,
      agentRef,
      usage: used ?? usage({ runtime: 'codex', promptTokens: 5, completionTokens: 2, durationMs: 9 }),
      ...(document === undefined ? {} : { document }),
      ...(memoryChanged === undefined ? {} : { agentHomeMemoryChange: { outcome: 'reader-attributed', paths: [...memoryChanged] } }),
      ...(this.hasLost ? {} : { agentHomeProjection: { profileRevision, projectionHash } }),
    }));
  }

  async fails(of: Offered, reason: string, failure: { readonly class: string; readonly scope?: string }): Promise<void> {
    await this.claims(of);
    await this.tells(about('task.fail', of.attempt, {
      executor: EXECUTOR, reason, retryable: false, agentRef: of.offer.agentRef, failure: failure as never,
    }));
  }

  declines({ attempt, offer: { agentRef } }: Offered, more: Partial<Parameters<typeof createEnvelope<'task.decline'>>[1]> = {}): Promise<void> {
    return this.tells(about('task.decline', attempt, { reason: 'gone', retryable: false, agentRef, ...more } as never));
  }

  stops({ attempt, offer: { agentRef } }: Offered, used?: TerminalInferenceUsage): Promise<void> {
    return this.tells(about('task.cancelled', attempt, { executor: EXECUTOR, agentRef, ...(used ? { usage: used } : {}) }));
  }

  // --- the Host ---

  /** Lets the Host do everything that waits, and gives the cards whose actions can start. */
  async advance(): Promise<readonly Approved[]> {
    const approved: Approved[] = [];
    for (let times = 0; times < 9; times += 1) {
      this.clock.advance(1);
      const { runs, turns } = this.host;
      expect(await runs.advance(this.now)).toEqual([]);
      const round = await turns.advance(this.now);
      expect(round.failed).toEqual([]);
      approved.push(...round.approved);
      const wakes = [await runs.nextWake(), await turns.nextWake()];
      if (wakes.every(at => at === null || at > this.now)) return approved;
    }
    throw new Error('The Host never comes to rest');
  }

  /** The Host stores an image that a message can name. */
  async image(digit: string): Promise<InputImageBlobRef> {
    const hash = contentHash(`sha256:${digit.repeat(64)}`);
    const { objects } = this.host.stores.core;
    await objects.putManifest(TENANT, { hash, byteSize: 3n });
    await objects.commit(TENANT, { hash, observedByteSize: 3n });
    return { blob: { blobId: digit, contentHash: hash, size: 3, contentType: 'image/png' }, mediaType: 'image/png' };
  }

  // --- the owner ---

  /** The owner writes to a thread. The message has the id of its turn. */
  says(text: string, { thread = 'main', images = [], quoted = [], id, by = OWNER }: {
    readonly thread?: string; readonly images?: readonly InputImageBlobRef[]; readonly quoted?: readonly string[]; readonly id?: string;
    readonly by?: typeof OWNER;
  } = {}) {
    this.#messages += 1;
    const own = id ?? `m${this.#messages}`;
    return this.turns.say(TENANT, by, {
      thread: threadId(thread),
      new: turnId(own),
      message: { id: own, text, quoted, images, receivedAt: Number(this.now) },
      request: { key: own, digest: own },
      coalesce: { windowMs: 10_000, maxMessages: 8, maxBytes: 1024 },
    }, this.now);
  }

  commands(intent: Intent, by = OWNER, more: Omit<Call, 'intent'> = {}): Promise<Reply> {
    return this.turns.command(TENANT, by, { ...more, intent }, this.now);
  }

  cancels(turn: string, by = OWNER) {
    return this.turns.cancelTurn(TENANT, by, turnId(turn), this.now);
  }

  decides(card: Card, by = OWNER, verdict: 'approve' | 'reject' = 'approve'): Promise<Reply> {
    return this.commands({ kind: 'decide_card', card: card.id, new: turnId(`after-${card.id}`), by, shown: card.digest, verdict }, by);
  }

  /** The newest first. */
  async texts(thread: string = MAIN): Promise<readonly string[]> {
    return (await this.answersIn(thread)).map(({ text }) => text);
  }

  answersIn(thread: string = MAIN): Promise<readonly Answer[]> {
    return this.turns.answers(TENANT, OWNER, threadId(thread), 99);
  }

  async thread(id: string = MAIN): Promise<Thread> {
    const thread = await this.turns.bots.thread(TENANT, threadId(id));
    if (!thread) throw new Error(`There is no thread ${id}`);
    return thread;
  }

  /** Open threads beside the main one. */
  async open(): Promise<readonly Thread[]> {
    const found = await this.turns.bots.find(TENANT, { kind: 'open', bot: BOT });
    return Promise.all(found.map(({ thread }) => this.thread(thread)));
  }

  async ending(turn: string) {
    return (await this.turns.bots.turnEnd(TENANT, turnId(turn)))?.ending ?? null;
  }

  /** The main thread hands out work, whose thread is `Work`. */
  async worker(): Promise<Offered> {
    await this.says('do it');
    await this.completes(await this.offer(), 'ok', { session: 's1', document: opens('Work') });
    return this.offer();
  }

  /** The one card that waits in an open thread. */
  async card(): Promise<Card> {
    for (const thread of await this.open()) {
      for (const ask of asksOf(thread)) {
        const card = ask.kind === 'card' ? await this.turns.bots.card(TENANT, ask.card) : null;
        if (card) return card;
      }
    }
    throw new Error('There is no card');
  }

  /** How the action of a card ended. */
  async outcome({ id }: Card) {
    const ending = (await this.turns.bots.cardEnd(TENANT, id))?.ending;
    return ending?.kind === 'approved' ? ending.outcome : null;
  }
}
