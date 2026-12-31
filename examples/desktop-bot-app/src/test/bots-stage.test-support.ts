/**
 * The Bots of the desktop over real files, with a device that the test plays and a clock that it moves.
 *
 * It opens no port and starts no process: the device talks to the Host by calls of a function.
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type BotId, type ThreadId, type TurnId, type TurnView, botId, threadId, turnId } from '@byok-sdk/bot-collaboration';
import { type Block, type Mode, type Thread, nextTurn, toTitle } from '@byok-sdk/bot-collaboration/rules';
import { createDaemonRuntimeAccess } from '@byok-sdk/cli';
import { App, Runs, createWebCrypto } from '@byok-sdk/host';
import type { Action, Call } from '@byok-sdk/host/extensions';
import type { EmbeddedHost } from '@byok-sdk/host/node';
import { hash, installationId } from '@byok-sdk/kernel';
import type { Clock, DeviceDirectory, RunStore } from '@byok-sdk/store';
import { composeFacadeStores, serverTenantId } from '@byok-sdk/store/sqlite';
import { type Descriptor, type Runtime, freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { stubRuntimeDescriptor } from '@byok-sdk/runtime/testing';
import {
  type AgentHomeProjectionPayload, type Envelope, type MessageType, type TaskDeclineCode, type TaskOfferPayload,
  type TerminalInferenceUsage, createEnvelope,
} from '@byok-sdk/wire';
import { generateEd25519KeyPair } from '@byok-sdk/wire/crypto';
import type { TodoProgress } from '../host/activity/cards.ts';
import { type OpenBots, type PreparedBots, type BotsOptions, prepareBots } from '../host/bots/open.ts';
import { type BoardOptions, ThreadBoard } from '../host/bots/board.ts';
import { type ActionGroupFactory, type Asker, type CardFace, type LiveTurns, OWNER, type ToolApprovalView, mainThread } from '../host/bots/contract.ts';
import { modelCatalog } from '../host/conversation/catalog.ts';
import { HostStore } from '../host/store/store.ts';
import type { BotProfile } from '../host/store/types.ts';

export const PRODUCT = 'desktop-test';
const TENANT = serverTenantId(PRODUCT);
export const URL_OF_HOST = 'http://127.0.0.1:1';
const TOKEN_SECONDS = 1_000 * 86_400;

const CAPABILITIES = [
  'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'agent-home-readers', 'agent-memory-selection',
  'agent-home-projection', 'agent-message-egress', 'input-images', 'skill-selection', 'toolset-selection', 'runtime-accounts', 'effort-target-selection',
];

/** A runtime that has every ability of a real one. `agy` never asks, so it needs the permission to run without asking. */
const runtime = (id: string, more: Partial<Descriptor> = {}): Pick<Runtime, 'descriptor'> => {
  const desc: Descriptor = Object.freeze({
    id,
    steer: Boolean(stubRuntimeDescriptor.capabilities.steer),
    resume: Boolean(stubRuntimeDescriptor.capabilities.resume),
    mcpServers: Boolean(stubRuntimeDescriptor.capabilities.mcpToolsets),
    toolGate: Boolean(stubRuntimeDescriptor.capabilities.approvalInteractive),
    providerKey: false,
    effort: true,
    instructions: true,
    fileScope: Boolean(stubRuntimeDescriptor.readerResourceFolders),
    readOnly: true,
    provider: false,
    usagePerRequest: false,
    subscription: true,
    images: Boolean(stubRuntimeDescriptor.capabilities.images),
    skills: true,
    search: false,
    prepareInput: Boolean(stubRuntimeDescriptor.capabilities.preparedLane),
    onlyWithoutAsking: false,
    ...more,
  });
  return { descriptor: () => desc };
};
const RUNTIMES = [
  runtime('claude', { accounts: { configDirEnv: 'CLAUDE_CONFIG_DIR' } }),
  runtime('codex'),
  runtime('agy', { onlyWithoutAsking: true, readOnly: false }),
];

/** A clock that stands still until the test moves it. */
class StageClock implements Clock {
  #now = Date.now();

  now(): Date {
    return new Date(this.#now);
  }

  advance(ms: number): void {
    this.#now += ms;
  }
}

/** What the computer and its owner say now. A test changes it, and then calls `stage.bots.roster.changed('all')` like the app. */
export interface StageSettings {
  /** Runtimes that are not installed. */
  missing: readonly string[];
  /** The accounts of Claude beside its own login. */
  accounts: readonly string[];
  usage: (runtime: string, account: string | null) => object;
  runsWithoutAsking: boolean;
  /** Tools and skills that the owner has switched off. */
  off: readonly string[];
  toolsVersion: string;
  nightModels: readonly string[];
  models: readonly Pick<Runtime, 'descriptor'>[];
  offersNext: boolean;
}

/** What only a running attempt knows. */
export interface StageLive {
  readonly todo?: TodoProgress;
  readonly approvals?: readonly ToolApprovalView[];
}

/** One offer, as the device reads it. */
export interface Offered {
  readonly attempt: string;
  readonly offer: TaskOfferPayload;
}

export interface Answer {
  readonly text?: string;
  /** The result document, for example `{ ask_user: … }`. */
  readonly result?: object;
  readonly tokens?: number;
  readonly session?: string;
}

interface Open extends OpenBots {
  readonly app: App;
  readonly runs: Runs;
  readonly close: () => Promise<void>;
}

const about = <T extends MessageType>(type: T, attempt: string, payload: object): Envelope =>
  createEnvelope(type, payload as never, { taskId: attempt } as never) as Envelope;

export class BotsStage {
  readonly clock = new StageClock();
  readonly settings: StageSettings = {
    missing: [], accounts: [], usage: () => ({ kind: 'unsupported' }), runsWithoutAsking: false, off: [], toolsVersion: '1', nightModels: [], models: RUNTIMES,
    offersNext: false,
  };
  /** What the running attempts say, by their id. */
  readonly live = new Map<string, StageLive>();
  /** What failed in the background. */
  readonly errors: unknown[] = [];
  /** How often something said that the board has to look again. */
  nudged = 0;
  /** Hears it too. */
  onNudge = (): void => {};
  /** `false` when a board of the test tells the turns that ended. */
  tellsEnds = true;
  store!: HostStore;
  bots!: PreparedBots;
  readonly #folder = mkdtempSync(path.join(tmpdir(), 'byok-desktop-bots-'));
  readonly #crypto = createWebCrypto();
  readonly #running = new Map<string, Offered>();
  readonly #introductions = new Map<string, AgentHomeProjectionPayload>();
  #open: Open | null = null;
  #devices: DeviceDirectory | null = null;
  #device: { readonly id: string; readonly token: string } | null = null;
  #cursor = 0;
  #messages = 0;

  private constructor(private readonly groups: BotsOptions['groups']) {}

  /**
   * `groups` are the actions that the Bots can propose. `from` has the two stores of an app that ran before, with the
   * device that is paired there. The stage works with a copy of them.
   */
  static async open(groups: BotsOptions['groups'] = () => [], from?: { readonly folder: string; readonly device: string }): Promise<BotsStage> {
    const stage = new BotsStage(groups);
    if (from !== undefined) for (const file of ['store.sqlite', 'host.sqlite']) copyFileSync(path.join(from.folder, file), path.join(stage.#folder, file));
    stage.#start(store => store);
    if (from === undefined) await stage.#pair();
    else await stage.#connect(from.device);
    await stage.greets();
    return stage;
  }

  /** The device tells the Host which runtimes take work. */
  greets(without: readonly string[] = []): Promise<void> {
    return this.#tells(createEnvelope('conn.hello', {
      protocolVersions: [9], capabilities: CAPABILITIES, deviceId: this.device, productId: PRODUCT,
      harnesses: RUNTIMES.map(r => r.descriptor()).filter(({ id }) => !without.includes(id)).map(({ id, subscription, provider, accounts }) => ({
        id,
        capabilities: {
          selectionModes: [
            'device-default' as const,
            ...(subscription ? (['subscription'] as const) : []),
            ...(provider ? (['byok-profile'] as const) : []),
          ],
          effort: true,
          accounts: accounts !== undefined,
        },
      })),
    }));
  }

  /** Ends the process of the app and starts it again over the same files. `wrap` changes what it sees of the store of the Host. */
  async restart(wrap: (store: RunStore) => RunStore = store => store): Promise<void> {
    await this.#close();
    this.#start(wrap);
    await this.bots.roster.repair();
  }

  async dispose(): Promise<void> {
    await this.#close();
    rmSync(this.#folder, { recursive: true, force: true });
  }

  /** The Host with the Bots, as the parts of the app get it. */
  get host(): OpenBots['host'] {
    return this.#opened.host;
  }

  /** The Host itself, for a part of the app that puts the Bots together by itself. */
  get embedded(): Pick<EmbeddedHost, 'tenant' | 'runs' | 'app'> {
    const { runs, app } = this.#opened;
    return { tenant: TENANT, runs, app };
  }

  get callers(): OpenBots['callers'] {
    return this.#opened.callers;
  }

  get turnLog(): OpenBots['turnLog'] {
    return this.#opened.turnLog;
  }

  get device(): string {
    if (this.#device === null) throw new Error('No device is paired');
    return this.#device.id;
  }

  /** Epoch ms. */
  get now(): number {
    return this.clock.now().getTime();
  }

  // --- the owner ---

  /** Makes a Bot that starts work by itself, or edits it. */
  async bot(id = 'writer', more: Partial<BotProfile> = {}, mode: Mode = 'auto'): Promise<BotId> {
    await this.bots.roster.save({ id, name: 'Writer', role: 'Writes', persona: 'Be short.', model: 'claude', ...this.store.bot(id), ...more });
    await this.bots.roster.setMode(botId(id), mode);
    return botId(id);
  }

  /** The owner writes. The message has the id of its turn. */
  say(thread: ThreadId, text: string, id = `m${this.#messages += 1}`): Promise<TurnId> {
    return this.host.turns.say(TENANT, OWNER, {
      thread, new: turnId(id), request: { key: id, digest: hash([thread, text]) }, coalesce: null,
      message: { id, text, quoted: [], images: [], receivedAt: this.now },
    }, BigInt(this.now));
  }

  /** The owner opens a thread beside the main one. Without `provider` its first turn gets a model. */
  async thread(id: string, provider: string | null = null, bot = botId('writer')): Promise<ThreadId> {
    await this.host.command({
      intent: { kind: 'open_thread', bot, id: threadId(id), forRoutine: false, title: toTitle(id), provider, availability: 'available' },
    });
    return threadId(id);
  }

  /** Settings changed, and every part of the app that follows them is done. */
  async changed(settings: Partial<StageSettings> = {}): Promise<void> {
    Object.assign(this.settings, settings);
    await this.bots.roster.changed('all');
    await this.#settled();
  }

  // --- the time and the device ---

  /** Lets the Host do everything that waits, and tells the turns that ended. */
  async advance(ms = 1): Promise<void> {
    this.clock.advance(ms);
    await this.#settled();
    const { runs, host: { turns, routines, dreaming } } = this.#opened;
    for (let rounds = 0; rounds < 20; rounds += 1) {
      const now = BigInt(this.now);
      const { failed, approved } = await turns.advance(now);
      const troubles = [...failed, ...await routines.advance(now), ...await dreaming.advance(now), ...await runs.advance(now)];
      if (troubles.length > 0) throw new Error('The Host has trouble', { cause: troubles });
      for (const card of approved) await turns.act(card);
      const hasNews = await this.#polls();
      await this.#settled();
      const next = [await runs.nextWake(), await turns.nextWake(), await routines.nextWake(), await dreaming.nextWake()];
      if (!hasNews && next.every(at => at === null || at > now)) {
        if (this.tellsEnds) await this.turnLog.read(await this.threads(), this.#liveTurns);
        return;
      }
      this.clock.advance(1);
    }
    throw new Error('The Host never comes to rest');
  }

  /** The run that the device has of a thread. */
  async running(thread: ThreadId): Promise<Offered> {
    await this.advance();
    const attempt = await this.host.views.attempt(TENANT, OWNER, thread);
    const offered = attempt === null ? undefined : this.#running.get(attempt);
    if (offered === undefined) throw new Error(`Nothing runs: ${JSON.stringify((await this.host.views.thread(TENANT, OWNER, thread)).status)}`);
    return offered;
  }

  /** The agent answers. It gives the turn that ended. */
  async finish(thread: ThreadId, { text = 'Done', result, tokens = 7, session = 'session' }: Answer = {}): Promise<TurnView> {
    return this.#end(thread, 'task.complete', offered => ({
      summary: 'done', finalMessage: text, sessionRef: session, usage: this.#usage(tokens), agentHomeProjection: this.#introduced(offered),
      ...(result === undefined ? {} : { document: result }),
    }));
  }

  fail(thread: ThreadId, failure: { readonly class: string; readonly scope?: string; readonly resetsAt?: string }, reason = 'it failed'): Promise<TurnView> {
    return this.#end(thread, 'task.fail', () => ({ reason, retryable: false, failure }));
  }

  /** The device does not take the run. */
  async decline(thread: ThreadId, code?: TaskDeclineCode): Promise<void> {
    const { attempt, offer: { agentRef } } = await this.running(thread);
    await this.#tells(about('task.decline', attempt, { reason: 'gone', retryable: false, agentRef, ...(code === undefined ? {} : { code }) }));
    await this.advance();
  }

  // --- what the Host has ---

  /** All threads of all Bots, the main ones first. */
  async threads(): Promise<readonly Thread[]> {
    const { views } = this.host;
    const { items: bots } = await views.bots(TENANT, OWNER, BigInt(this.now));
    const others = await Promise.all(bots.map(({ bot }) => views.threads(TENANT, OWNER, bot.id, 'all')));
    return [...bots.map(({ main }) => main.thread), ...others.flatMap(({ items }) => items.map(({ thread }) => thread))];
  }

  /** The threads as the window shows them. `current` works at once, and the board only follows the Host after its `start`. */
  board(more: Partial<BoardOptions> = {}): ThreadBoard {
    return new ThreadBoard({
      host: this.host, store: this.store, turnLog: this.turnLog, providers: this.bots.providers, roster: this.bots.roster, deviceLimit: 16,
      live: { ...this.#liveTurns, follow: () => {} },
      cardWords: ({ proposal: { action } }) => ({ undoability: 'unknown', activity: { subject: 'unknown', target: action.name } }),
      desktopQueueReason: () => undefined,
      onError: error => { this.errors.push(error); },
      ...more,
    });
  }

  async state(id: ThreadId = mainThread(botId('writer'))): Promise<Thread> {
    return (await this.host.views.thread(TENANT, OWNER, id)).thread;
  }

  async turn(id: TurnId): Promise<TurnView> {
    const { thread } = await this.host.views.locate(TENANT, OWNER, { turn: id });
    const { items } = await this.host.views.turns(TENANT, OWNER, thread, 'newest');
    const view = items.find(({ turn }) => turn.id === id);
    if (view === undefined) throw new Error(`The turn ${id} is too old`);
    return view;
  }

  /** Why the next turn of a thread cannot start. `null` when nothing blocks it. */
  async block(id?: ThreadId): Promise<Block | null> {
    return nextTurn(await this.state(id))?.block ?? null;
  }

  /** Work in the background, like the reading of an account, is done, with all changes that it made. */
  async #settled(): Promise<void> {
    await new Promise(resolve => { setImmediate(resolve); });
    await this.bots.roster.changed([]);
  }

  get #liveTurns(): Pick<LiveTurns, 'of'> {
    return { of: attempt => ({ approvals: this.live.get(attempt)?.approvals ?? [], todo: this.live.get(attempt)?.todo ?? null }) };
  }

  get #opened(): Open {
    if (this.#open === null) throw new Error('The app does not run');
    return this.#open;
  }

  async #end(thread: ThreadId, type: 'task.complete' | 'task.fail', payload: (offered: Offered) => object): Promise<TurnView> {
    const offered = await this.running(thread);
    const { attempt, offer: { agentRef } } = offered;
    const { turn } = await this.host.views.locate(TENANT, OWNER, { attempt: attempt as never });
    const executor = { id: offered.offer.target.lane === 'harness' ? offered.offer.target.harnessId : 'none' };
    await this.#tells(about('task.claim', attempt, { deviceId: this.device, executor, agentRef, capabilities: { steer: true } }));
    await this.#tells(about(type, attempt, { executor, agentRef, ...payload(offered) }));
    await this.advance();
    return this.turn(turn);
  }

  #usage(tokens: number): TerminalInferenceUsage {
    return { runtime: 'claude', promptTokens: tokens, completionTokens: 0, durationMs: 9, clientVersion: '1', reportedAt: this.clock.now().toISOString() };
  }

  #introduced({ offer: { agentRef } }: Offered) {
    const introduction = this.#introductions.get(agentRef.agentId);
    if (introduction === undefined) throw new Error(`The device does not know ${agentRef.agentId}`);
    return { profileRevision: introduction.agentRef.profileRevision, projectionHash: introduction.projectionHash };
  }

  /** The device reads what came for it. It takes every introduction. */
  async #polls(): Promise<boolean> {
    const response = await this.#request('GET', `/byok/events?cursor=${this.#cursor}`);
    const { events, cursor } = await response.json() as { events: readonly Envelope[]; cursor: number };
    this.#cursor = cursor;
    for (const event of events) {
      if (event.type === 'task.offer') this.#running.set(event.task_id, { attempt: event.task_id, offer: event.payload });
      if (event.type !== 'agent.home.projection') continue;
      const { requestId, agentRef, projectionHash } = event.payload;
      this.#introductions.set(agentRef.agentId, event.payload);
      await this.#request('PUT', `/byok/agent-home-projections/${requestId}/completion`, { requestId, agentRef, projectionHash, outcome: 'applied' });
    }
    return events.length > 0;
  }

  async #tells(message: Envelope): Promise<void> {
    const response = await this.#request('POST', '/byok/messages', { messages: [message] });
    const { outcomes } = await response.json() as { outcomes: readonly { outcome: string }[] };
    if (outcomes[0]?.outcome !== 'accepted') throw new Error(`The Host refused ${message.type}: ${JSON.stringify(outcomes)}`);
  }

  async #request(method: string, route: string, body?: unknown): Promise<Response> {
    const response = await this.#opened.app.fetch(new Request(`${URL_OF_HOST}${route}`, {
      method,
      headers: { 'content-type': 'application/json', ...(this.#device === null ? {} : { authorization: `Bearer ${this.#device.token}` }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    if (response.status !== 200) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return response;
  }

  /**
   * Issues a test token directly because the frozen 0.57.1 upgrade fixture carries
   * a placeholder public key (`'A'.repeat(43)`) with no private key to sign `/byok/token`.
   */
  async #connect(device: string): Promise<void> {
    if (this.#devices === null) throw new Error('Host store is not open');
    const token = this.#crypto.randomToken(32);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
    const nowMs = BigInt(this.clock.now().getTime());
    const id = installationId(device);
    const stored = await this.#devices.putToken(TENANT, id, { hash: digest, expiresAt: nowMs + BigInt(TOKEN_SECONDS) * 1_000n }, nowMs);
    if (!stored) throw new Error(`Device ${device} is not registered`);
    this.#device = { id, token };
  }

  async #pair(): Promise<void> {
    const { code } = await this.#opened.app.createPairingCode(TENANT, { productId: PRODUCT });
    const { publicKeyBase64Url } = await generateEd25519KeyPair();
    const response = await this.#request('POST', '/byok/pair', {
      pairingCode: code, deviceName: 'Device', devicePublicKey: publicKeyBase64Url, expectedDeviceDigest: null,
    });
    const { deviceId, accessToken } = await response.json() as { deviceId: string; accessToken: string };
    this.#device = { id: installationId(deviceId), token: accessToken };
  }

  async #close(): Promise<void> {
    const open = this.#open;
    this.#open = null;
    this.#devices = null;
    await open?.close();
  }

  #start(wrap: (store: RunStore) => RunStore): void {
    const { clock, settings } = this;
    const now = () => this.now;
    const store = this.store = HostStore.open(path.join(this.#folder, 'store.sqlite'), now);
    const status = () => ({
      deviceId: this.device,
      runWithoutAsking: settings.runsWithoutAsking,
      runtimes: RUNTIMES.map(r => ({ id: r.descriptor().id, present: !settings.missing.includes(r.descriptor().id), outcome: settings.missing.includes(r.descriptor().id) ? 'not_found' : 'available' })),
    });
    const stage = this;
    const daemon = {
      get installation() { return stage.#device?.id; },
      get runtimes() { return { consent: settings.runsWithoutAsking ? 'everybody' : 'nobody' }; },
      status,
      accounts: {
        list: (id: string) => (id === 'claude' ? settings.accounts : []).map(account => ({ id: account, paused: false })),
        usage: async (id: string, account: string | null) => settings.usage(id, account),
      },
    } as unknown as Parameters<typeof createDaemonRuntimeAccess>[0];
    const bots = this.bots = prepareBots({
      tenant: TENANT, store, device: () => this.device, deviceLimit: 16, runtime: createDaemonRuntimeAccess(daemon, RUNTIMES as unknown as readonly Runtime[]),
      adapters: [], catalog: () => modelCatalog({ claude: { label: 'Claude' } }, settings.models, []),
      tools: {
        givenTo: () => [], isToolsetOff: id => settings.off.includes(id), isSkillOff: id => settings.off.includes(id), versionOf: () => settings.toolsVersion,
      },
      runsWithoutAsking: () => settings.runsWithoutAsking,
      nightModels: () => settings.nightModels,
      guidance: () => ({ brand: 'Answer in the language of the owner.', hasWidgets: false, offersNext: settings.offersNext, more: [] }),
      groups: this.groups,
      nudge: () => {
        this.nudged += 1;
        this.onNudge();
      },
      now,
      onError: error => { this.errors.push(error); },
    });
    const stores = composeFacadeStores({
      tenant: TENANT, maxBlobSizeBytes: 1_024, storage: { kind: 'sqlite', path: path.join(this.#folder, 'host.sqlite') }, crypto: this.#crypto, presenceTtlMs: 1_000,
      onRateLimited: () => {},
    });
    this.#devices = stores.cloud.devices;
    const runs = new Runs(bots.rows.over(wrap(stores.runs)), {
      devices: stores.cloud.devices, drafts: stores.cloud.agentMessageDraft, board: stores.core.board, follower: bots.ear,
      agentMessage: { consume: async () => ({ outcome: 'accepted' }) },
    });
    const app = new App({
      runs, stores: stores.cloud, core: stores.core, proofReceiptRetention: { authority: stores.proofReceiptAuthority }, crypto: this.#crypto, clock,
      accessTokenTtlSeconds: TOKEN_SECONDS, longPollHoldMs: 0, observer: bots.observer,
    });
    const stop = new AbortController();
    this.#open = {
      ...bots.open({ runs, app, clock, signal: stop.signal, serverUrl: () => URL_OF_HOST }), app, runs,
      close: async () => {
        stop.abort();
        await stores.close();
        store.close();
      },
    };
  }
}

/** Actions of a product that greet somebody. `face` is what the owner sees of a card of them. */
export function greeting(
  names: readonly string[], { ran = () => {}, face = null }: { readonly ran?: (call: Call, asker: Asker | null) => void | Promise<void>; readonly face?: CardFace | null } = {},
): ActionGroupFactory<object> {
  return ({ askedBy }) => ({
    actions: names.map((name): Action => ({
      definition: {
        about: { name, description: 'Greets somebody', inputSchema: '{"type":"object","properties":{"who":{"type":"string","enum":["none"]}},"required":["who"],"additionalProperties":false}' },
        connector: null, repeatable: false, limitMs: 1_000,
      },
      check: () => null,
      async run(call) {
        await ran(call, await askedBy(call));
        return { kind: 'done', receipt: 'greeted' };
      },
      find: async () => ({ kind: 'unknown', why: 'nobody saw it' }),
    })),
    offer: () => ({ names, draftChoices: Object.fromEntries(names.map(name => [name, { who: ['Ada', 'Bob'] }])) }),
    face: ({ proposal: { action } }) => names.includes(action.name) ? face : null,
    guidance: 'Greet people.',
  });
}
