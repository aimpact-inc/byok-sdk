/** One tenant with a device and a Bot, and two processes of a Host that work on it at the same time. Test data only. */
import { Runs, type Work } from '@byok-sdk/host';
import { type ContentHash, type InstallationId, type TenantId, attemptId, contentHash, digest, executor, installationId, runId, tenantId } from '@byok-sdk/kernel';
import type { Command as AttemptCommand, Report } from '@byok-sdk/kernel/attempt';
import {
  type CoreStores, type DeviceDirectory, type RowChange, type RunStore, StoreConflictError, type WakingRow, writeExtensionRows,
} from '@byok-sdk/store';
import type { HostOfferPlainPayload, InputImageBlobRef } from '@byok-sdk/wire';
import { botId, cardId, claimId, personId, questionId, threadId, turnId } from '../../ids.js';
import {
  type ActionKind, type ActionReport, DEFAULT_ANSWER_MIN_MS, DEFAULT_LIMITS, DIRECT_OWNER, type Deed, type NewAsk, type Outcome, type Plan, type Refusal,
  type Reply, type Setup, type Standing, type Target, type Verdict, toTitle,
} from '../../rules/index.js';
import {
  type ActionToClaim, Bots, type Call, type Find, type FreedRoom, type Heard, type Intent, type Listener, type Offered,
  type PassOn, type PendingEffect, type RunStart, type StartOutcome, endOfAction, follow, introduced,
} from '../index.js';

/** What one process of a Host opens. */
export interface StoreProcess {
  readonly store: RunStore;
  readonly devices: DeviceDirectory;
  readonly objects: CoreStores['objects'];
}

export interface StoreDatabase {
  /** They share the database. */
  readonly processes: readonly [StoreProcess, StoreProcess];
  dispose(): Promise<void>;
}

export const BOT = botId('bot');
export const OWNER = personId('owner');
export const MAIL: ActionKind = { name: 'mail.send', contract: 'v1', repeatable: true };
export const MAILBOX: Target = { kind: 'connection', id: 'mailbox', label: 'me@example.org' };
export const OFFERED: Offered = { providers: ['provider'], replaces: null, limits: DEFAULT_LIMITS, basis: [] };
const CODEX = executor('codex');
const SETUP: Setup = { provider: 'provider', runtime: 'codex', account: { kind: 'default' }, opening: 'opening', canResume: true };
const CAPABILITIES = [
  'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'agent-home-readers', 'agent-memory-selection',
  'agent-home-projection',
];

const OFFER: HostOfferPlainPayload = {
  instruction: 'instruction',
  target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
  agentRef: { agentId: BOT, profileRevision: '1' },
  session: { mode: 'fresh' },
  egressPolicy: {
    policyRevision: 'policy',
    activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
    reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 8_192 },
    transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
  },
};

const hashOf = (digit: string): ContentHash => contentHash(`sha256:${digit.repeat(64)}`);
export const imageOf = (digit: string): InputImageBlobRef =>
  ({ blob: { blobId: digit, contentHash: hashOf(digit), size: 3, contentType: 'image/png' }, mediaType: 'image/png' });

/** A row of the product that no commit can write, because nobody stored what it names. */
export const IMPOSSIBLE: RowChange = {
  area: 'product', key: 'impossible', expected: null, body: '{}', holds: [{ hash: hashOf('0'), byteSize: 3n, contentType: 'image/png' }],
};

export const opens = (id: string, bot = BOT): Intent =>
  ({ kind: 'open_thread', bot, id: threadId(id), forRoutine: false, title: toTitle('Work'), provider: null, availability: 'available' });

/** The message has the id of its turn. */
export function send(to: string, id: string, images: readonly InputImageBlobRef[] = []): Intent {
  return {
    kind: 'send', thread: threadId(to), new: turnId(id), sender: OWNER, audience: DIRECT_OWNER,
    message: { id, text: 'text', quoted: [], images, receivedAt: 0 }, coalesce: { windowMs: 10_000, maxMessages: 8, maxBytes: 1024 },
  };
}

export const passesOn = (to: string, id: string, what: PassOn): Intent =>
  ({ kind: 'forward', thread: threadId(to), new: turnId(id), audience: DIRECT_OWNER, what, note: null });
export const creates = (bot = BOT, main = 'main'): Intent => ({ kind: 'create_bot', bot, main: threadId(main), title: toTitle('Main') });
export const stands = (standing: Standing): Intent => ({ kind: 'set_standing', bot: BOT, standing });
export const cancels = (of: string, id: string): Intent => ({ kind: 'cancel_turn', thread: threadId(of), turn: turnId(id) });
export const tellsMain = (root: string, id: string): Intent => ({ kind: 'report', root: turnId(root), new: turnId(id), limits: DEFAULT_LIMITS });
export const decides = (id: string, next: string, verdict: Verdict): Intent =>
  ({ kind: 'decide_card', card: cardId(id), new: turnId(next), by: OWNER, shown: id, verdict });

export const acts = (id: string, next: string, claim: string): ActionToClaim =>
  ({ card: cardId(id), new: turnId(next), claim: claimId(claim), offer: { action: MAIL, runMs: 60_000 } });

export const action = (id: string): NewAsk =>
  ({ kind: 'card', id: cardId(id), digest: id, proposal: { kind: 'action', action: MAIL, target: MAILBOX, summary: 'summary', draft: '{}' } });

export function question(id: string): NewAsk {
  const options = ['yes', 'no'].map(option => ({ id: option, label: option, consequence: null }));
  const byDefault = { option: 'yes', afterMs: DEFAULT_ANSWER_MIN_MS };
  const answers = { kind: 'choice', options, recommended: 'yes', undoable: false, default: byDefault } as const;
  return { kind: 'question', id: questionId(id), text: 'Go on?', answers };
}

export const handsOut = (to: string, id: string): Deed =>
  ({ kind: 'open', thread: threadId(to), turn: turnId(id), title: toTitle('Work'), provider: 'provider', reason: 'reason', request: 'request' });
export const tells = (to: string, id: string): Deed => ({ kind: 'message', thread: threadId(to), turn: turnId(id), text: 'text' });
export const forwards = (to: string, id: string, message: string): Deed =>
  ({ kind: 'forward', thread: threadId(to), turn: turnId(id), message, note: null });
export const reacts = (to: string, emoji: string): Deed => ({ kind: 'react', turn: turnId(to), message: to, emoji });
export const goesOn = (id: string): Deed => ({ kind: 'continue', turn: turnId(id), request: 'next' });

export interface Result {
  readonly asks?: readonly NewAsk[];
  readonly deeds?: readonly Deed[];
  readonly offered?: Offered;
  readonly session?: string;
}

/** What a device says about a run that worked. */
export function answered({ asks = [], deeds = [], offered = OFFERED, session = 'session' }: Result = {}, outcome?: Outcome): Heard {
  const succeeded: Outcome = { kind: 'succeeded', note: null, asks, deeds };
  return { kind: 'ended', outcome: outcome ?? succeeded, session, used: null, memoryChanged: [], text: 'answer', unfit: [], offered };
}

/** What happens to the database at the next step of a process: after it read a queue, and before and after it writes. */
interface Between {
  queueRead: (() => Promise<unknown>) | null;
  before: (() => Promise<unknown>) | null;
  after: (() => Promise<unknown>) | null;
}

/** What a process asks of the database. */
interface Cost {
  calls: number;
  /** Those that a list gives. */
  rows: number;
}

function watched(store: RunStore, between: Between, cost: Cost): RunStore {
  const now = async (moment: keyof Between) => {
    const happens = between[moment];
    between[moment] = null;
    await happens?.();
  };
  return new Proxy(store, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      const isWrite = name === 'commit' || name === 'writeRows';
      return async (...args: readonly unknown[]) => {
        if (isWrite) await now('before');
        const result: unknown = await member.apply(target, args);
        cost.calls += 1;
        if (Array.isArray(result)) cost.rows += result.length;
        if (isWrite) await now('after');
        if (name === 'loadQueue') await now('queueRead');
        return result;
      };
    },
  });
}

/** One process of the Host. */
export class Host implements Listener {
  readonly between: Between = { queueRead: null, before: null, after: null };
  readonly #cost: Cost = { calls: 0, rows: 0 };
  readonly store: RunStore;
  readonly objects: StoreProcess['objects'];
  readonly devices: DeviceDirectory;
  readonly runs: Runs;
  readonly bots: Bots;
  /** Its id is in use only once, whatever the tenant is. */
  readonly device: InstallationId;
  readonly deviceSlots: readonly [area: string, key: string];
  /** What the device says at the end of the next runs. */
  says: Heard | null = null;
  /** What the rules made of it for the last turn that ended. */
  taken: Heard | null = null;
  /** Rows of the product for the end of the next turns. */
  adds: readonly RowChange[] = [];

  constructor(process: StoreProcess, readonly tenant: TenantId) {
    this.store = watched(process.store, this.between, this.#cost);
    this.objects = process.objects;
    this.devices = process.devices;
    this.device = installationId(`device-${tenant}`);
    this.deviceSlots = ['bot.slots', `device/${this.device}`];
    this.runs = new Runs(this.store, {
      devices: process.devices,
      drafts: { delete: async () => {} },
      board: { remove: async () => {} },
      follower: { follow: step => follow(step, this), home: introduced },
    });
    this.bots = new Bots(this.runs);
  }

  async pairs(deviceId: InstallationId): Promise<void> {
    await this.devices.register(this.tenant, {
      productId: this.tenant, deviceId, deviceName: 'Device', devicePublicKey: 'key', proofKeyId: 'key', proofKeyEpoch: 1, expectedDeviceDigest: null,
    });
    const harness = { id: 'codex', capabilities: { selectionModes: ['device-default' as const], effort: false } };
    await this.devices.recordCapabilities(this.tenant, { deviceId, harnesses: [harness], capabilities: CAPABILITIES });
  }

  async heard(): Promise<Heard | null> {
    return this.says;
  }

  async beside(_: unknown, heard: Heard | null): Promise<readonly RowChange[]> {
    this.taken = heard;
    return this.adds;
  }

  call(intent: Intent, now = 1, more: Omit<Call, 'intent'> = {}): Promise<Reply> {
    return this.bots.execute(this.tenant, { ...more, intent }, BigInt(now));
  }

  /** The same request each time. */
  asks(key: string, intent: Intent, now = 1): Promise<Reply> {
    return this.call(intent, now, { request: { key, digest: key } });
  }

  async all(intents: readonly Intent[], now = 0): Promise<void> {
    for (const intent of intents) await this.call(intent, now);
  }

  async turnRevision(turn: string): Promise<number> {
    return (await this.store.loadRow(this.tenant, 'bot.turn', turn))?.revision ?? 0;
  }

  /** The run has the id of its turn, when `more` does not say another one. */
  async start(of: string, turn: string, now = 1, more: Partial<RunStart> = {}, sees: (plan: Plan) => void = () => {}): Promise<StartOutcome> {
    const start: RunStart = {
      thread: threadId(of), turn: turnId(turn), turnRevision: await this.turnRevision(turn), run: runId(turn), owner: OWNER, setup: SETUP, replaces: null,
      device: this.device, deviceLimit: 16, limits: DEFAULT_LIMITS, wait: 1_000n, basis: [], beside: [], exhausted: async () => [], ...more,
    };
    return this.bots.start(this.tenant, start, plan => {
      sees(plan);
      return { offer: OFFER };
    }, BigInt(now));
  }

  claimed(run: string, now = 1) {
    return this.#report(run, { type: 'claim', by: this.device, executor: CODEX }, now);
  }

  ended(run: string, says: Heard | null, now = 1, report: Report = { kind: 'completed', result: digest('sha256:a') }) {
    this.says = says;
    return this.#report(run, { type: 'settle', by: this.device, executor: report.kind === 'declined' ? null : CODEX, report }, now);
  }

  /** Runs the next turn of a thread to its end. */
  async works(of: string, turn: string, result: Result = {}, now = 1): Promise<void> {
    await this.start(of, turn, now);
    await this.claimed(turn, now);
    await this.ended(turn, answered(result), now);
  }

  /** The owner writes to the main thread, and this follows from the answer. It gives what the rules refused. */
  async directs(turn: string, deeds: readonly Deed[], now = 1): Promise<readonly string[]> {
    await this.call(send('main', turn), now);
    await this.works('main', turn, { deeds }, now);
    return (await this.bots.turnEnd(this.tenant, turnId(turn)))?.refused.map(({ why }) => why) ?? [];
  }

  /** A run that the product starts beside the Bots. It writes in the home of the Bot, when `home` does not say another way. */
  submits(run: string, now = 1, home: Work['home'] = { access: 'writer' }) {
    return this.runs.submit(this.tenant, {
      run: runId(run), installation: this.device, offer: OFFER, home, wait: 1_000n, retry: { delays: [], failures: false },
    }, BigInt(now));
  }

  cancelsRun(run: string, now = 1) {
    return this.runs.cancel(this.tenant, runId(run), 'x', BigInt(now));
  }

  run(id: string) {
    return this.store.loadRun(this.tenant, runId(id));
  }

  thread(id: string) {
    return this.bots.thread(this.tenant, threadId(id));
  }

  turn(id: string) {
    return this.bots.turn(this.tenant, turnId(id));
  }

  turnEnd(id: string) {
    return this.bots.turnEnd(this.tenant, turnId(id));
  }

  cardEnd(id: string) {
    return this.bots.cardEnd(this.tenant, cardId(id));
  }

  /** Whether the action is the caller's now. */
  async acts(act: ActionToClaim, now = 1): Promise<boolean> {
    for (;;) {
      const claim = await this.bots.claim(this.tenant, act, BigInt(now));
      if (!claim) return false;
      try {
        await writeExtensionRows(this.store, this.tenant, claim.checks, claim.rows);
        return true;
      } catch (error) {
        if (!(error instanceof StoreConflictError)) throw error;
      }
    }
  }

  /** How many rows the end of an action changes. */
  async actionEnded(card: string, next: string, report: ActionReport, now = 1): Promise<number> {
    const rows = await endOfAction(this.store, this.tenant, { card: cardId(card), new: turnId(next), report }, BigInt(now));
    if (rows.length > 0) await this.store.writeRows(this.tenant, { rows });
    return rows.length;
  }

  async costOf(act: () => Promise<unknown>): Promise<Cost> {
    const { calls, rows } = this.#cost;
    await act();
    return { calls: this.#cost.calls - calls, rows: this.#cost.rows - rows };
  }

  async keeps(...digits: readonly string[]): Promise<void> {
    for (const digit of digits) {
      await this.objects.putManifest(this.tenant, { hash: hashOf(digit), byteSize: 3n });
      await this.objects.commit(this.tenant, { hash: hashOf(digit), observedByteSize: 3n });
    }
  }

  /** How many rows and runs hold the image. */
  async holders(digit: string): Promise<number | undefined> {
    return (await this.objects.get(this.tenant, hashOf(digit)))?.refCount;
  }

  async body(area: string, key: string): Promise<unknown> {
    const row = await this.store.loadRow(this.tenant, area, key);
    return row === null ? null : JSON.parse(row.value);
  }

  async found(what: Find): Promise<readonly string[]> {
    return (await this.bots.find(this.tenant, what)).map(({ thread }) => thread);
  }

  effects(): Promise<readonly PendingEffect[]> {
    return this.#ofTenant(after => this.bots.effects(after), ({ row }) => row);
  }

  rooms(): Promise<readonly FreedRoom[]> {
    return this.#ofTenant(after => this.bots.rooms(after), ({ row }) => row);
  }

  /** When something is due, by the keys of its rows. */
  async due(list: 'due' | 'reportsDue' = 'due', until = 2n ** 62n): Promise<readonly (readonly [string, number])[]> {
    const rows = await this.#ofTenant(after => this.bots[list](until, after), row => row);
    return rows.map(({ key, at }) => [key, Number(at)] as const);
  }

  /** The versions of these rows, and the last message to the device. */
  async versions(...rows: readonly (readonly [area: string, key: string])[]): Promise<readonly (number | null)[]> {
    const all = await this.store.loadRows(this.tenant, rows.map(([area, key]) => ({ area, key })));
    return [...rows.map(([area, key]) => all.get(`${area}\0${key}`)?.revision ?? null), (await this.store.deliveries(this.tenant, this.device, 0, 1_000)).at(-1)?.seq ?? 0];
  }

  /** The database has the rows of all tests. */
  async #ofTenant<T>(list: (after: WakingRow | null) => Promise<readonly T[]>, rowOf: (one: T) => WakingRow): Promise<readonly T[]> {
    const all: T[] = [];
    for (let after: WakingRow | null = null; ;) {
      const page: readonly T[] = await list(after);
      const last = page.at(-1);
      if (last === undefined) return all.filter(one => rowOf(one).tenantId === this.tenant);
      all.push(...page);
      after = rowOf(last);
    }
  }

  #report(run: string, command: AttemptCommand, now: number) {
    return this.runs.report(this.tenant, attemptId(`${run}.1`), command, BigInt(now));
  }
}

/** A tenant of its own with this name. */
export async function stage(database: StoreDatabase, name: string): Promise<readonly [Host, Host]> {
  const [first, second] = database.processes;
  const tenant = tenantId(name);
  const hosts = [new Host(first, tenant), new Host(second, tenant)] as const;
  await hosts[0].pairs(hosts[0].device);
  await hosts[0].asks('create', creates(), 0);
  return hosts;
}

export const refusedWith = (refusal: Refusal) => ({ name: 'BotError', code: 'refused', refusal });
