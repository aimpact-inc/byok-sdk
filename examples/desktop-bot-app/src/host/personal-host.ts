// The headless Personal Host: one person with Bots, on one device, without a window. It composes the SDK only: the
// embedded Host on loopback with its paired daemon (`@byok-sdk/cli`), and the Bots on it
// (`@byok-sdk/bot-collaboration`). Windows, product accounts, vendor connectors and remote entry stay with the product,
// which passes them through the options below. It listens on loopback only and grants no tool by default: a product that
// wants auto-allowed tools says so in `daemon.toolAuthorization`.
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type BotId, type Cursor, Dreaming, Ear, type Page, type PageOf, type PersonId, type Product, Routines, type ThreadId, type TurnView, Turns, Views,
} from '@byok-sdk/bot-collaboration';
import {
  PersonalHostPairingError,
  type PersonalHostPaths,
  createDaemonRuntimeAccess,
  filePortStore,
  openPersonalHostDevice,
  personalHostPaths,
} from '@byok-sdk/cli';
import type { InstallationId } from '@byok-sdk/kernel';
import { type OpenedDevice, createHomeProfileConsumer } from '@byok-sdk/device';
import { type Action, type Connector, Registry } from '@byok-sdk/host/extensions';
import type { EmbeddedHost } from '@byok-sdk/host/node';
import type { Runtime } from '@byok-sdk/runtime';
import { withDesktopCoordinator } from './runtime-view.ts';

export { filePortStore, personalHostPaths, PersonalHostPairingError, type PersonalHostPaths };

type DeviceOptions = Parameters<typeof openPersonalHostDevice>[0];
type HostOptions = DeviceOptions['host'];

/** What the daemon and its adapters know about the runtimes, accounts and quotas of this device. */
export type DaemonRuntimeAccess = ReturnType<typeof createDaemonRuntimeAccess>;

/** The device of a Personal Host, for the product that places turns on it. */
export interface PairedDevice {
  readonly deviceId: string;
  readonly runtime: DaemonRuntimeAccess;
  /** Rows that the product keeps in the file of the Host can be the `basis` of its answers. */
  readonly host: EmbeddedHost;
}

/** One turn that ended, whether it succeeded or not. A night of the Bot is a turn too. */
export interface EndedTurn {
  readonly bot: BotId;
  readonly view: TurnView;
}

export interface PersonalHostOptions extends Omit<DeviceOptions, 'host' | 'defaultAgentHomeProjection'> {
  /** The one person of this Host, who owns its Bots. */
  readonly owner: PersonId;
  /** What the product decides about the Bots. The SDK asks it only after the pairing, and then `device()` has a value. */
  readonly product: (device: () => PairedDevice) => Product;
  /** What the Bots can propose, and the connectors that these actions need, by their name. */
  readonly actions?: readonly Action[];
  readonly connectors?: Readonly<Record<string, Connector>>;
  /**
   * Hears of each turn that ended, those of a thread in their order. After an error or a crash it can hear the same one
   * again, so it does its work by the id of the turn. A turn that ended while nobody listened comes at the next start,
   * possibly before `openPersonalHost` has returned.
   */
  readonly onEnded?: (ended: EndedTurn) => Promise<void> | void;
  /**
   * How long the content of an ended run stays, and how long a repeated request gets its first answer: at least seven
   * days. Messages, answers, questions and cards stay for good.
   */
  readonly keepMs: bigint;
  /** Hears of work that failed in the background. It is tried again. */
  readonly onError: (error: unknown) => void;
  /** Settings of the embedded Host that the product may tune. */
  readonly host?: Pick<HostOptions, 'longPollHoldMs' | 'hostMcpTaskContext' | 'store' | 'healthz'>;
}

export interface PersonalHost {
  readonly paths: PersonalHostPaths;
  readonly host: EmbeddedHost;
  readonly device: OpenedDevice;
  readonly serverUrl: string;
  readonly installation: InstallationId;
  readonly turns: Turns;
  readonly routines: Routines;
  readonly dreaming: Dreaming;
  readonly views: Views;
  /**
   * Starts no action any more, waits for `onEnded`, and closes the daemon (with the runtime sessions it owns), the
   * listener and the Host. The product closes its own stores after it. Idempotent.
   *
   * `onEnded` can call it too. There it only begins the close and returns at once, because the Host waits for `onEnded`.
   * An error of the close then goes to `onError`, and everybody else who calls it still waits for the end.
   */
  close(): Promise<void>;
}

/** Runtime access from the daemon and the adapters it runs. See {@link createDaemonRuntimeAccess}. */
export function daemonRuntimeAccess(
  daemon: Pick<OpenedDevice, 'status' | 'installation' | 'pinReaderSessions' | 'accounts' | 'runtimes'>,
  adapters: readonly Runtime[],
  shutdownSignal?: AbortSignal,
): DaemonRuntimeAccess {
  const access = createDaemonRuntimeAccess(daemon, adapters, shutdownSignal);
  const byId = new Map(adapters.map(adapter => [adapter.descriptor().id, adapter] as const));
  return {
    ...access,
    describe(deviceId: string, runtimeId: string) {
      const descriptor = access.describe(deviceId, runtimeId);
      if (descriptor === undefined) return undefined;
      const runtime = byId.get(runtimeId) as (Runtime & { readonly driverDescriptor?: { readonly coordinator?: 'tools-off' | 'prompt-only' } }) | undefined;
      if (runtime?.driverDescriptor !== undefined) {
        return withDesktopCoordinator(descriptor, runtime.driverDescriptor.coordinator);
      }
      return descriptor;
    },
  };
}

/**
 * Opens one headless Personal Host: the embedded Host on a loopback port kept beside its file, the daemon paired to it
 * (`pairEmbedded`: a fresh store pairs, a paired store whose device the Host lists goes on, every other state throws
 * `PersonalHostPairingError`), and the Bots, which go on with their own work. An error at any step closes what opened
 * before it.
 */
export async function openPersonalHost(options: PersonalHostOptions): Promise<PersonalHost> {
  const { owner, product, actions = [], connectors = {}, onEnded, keepMs, onError, host: tuned, ...device } = options;
  let paired: PairedDevice | undefined;
  /** The call of `onEnded` that the current code belongs to. */
  const hearing = new AsyncLocalStorage<{ isRunning: boolean }>();
  const registry = new Registry();
  for (const [name, connector] of Object.entries(connectors)) registry.addConnector(name, connector);
  for (const action of actions) registry.addAction(action);
  const ear = new Ear({
    registry,
    product: product(() => {
      if (paired === undefined) throw new Error('The device is not paired yet');
      return paired;
    }),
  });
  const opened = await openPersonalHostDevice({
    ...device,
    defaultAgentHomeProjection: createHomeProfileConsumer(),
    host: {
      ...tuned,
      keepMs,
      onError,
      follower: ear,
      // The answer of a turn is in the result of its run. A message beside it only lets a reader follow the text.
      agentMessage: { consume: async () => ({ outcome: 'accepted' }) },
    },
  }, async ({ host, installation, runtime, shutdownSignal, registerCloseBeforeDevice }) => {
    paired = { host, deviceId: installation, runtime };
    const turns = new Turns({ runs: host.runs, clock: { now: () => new Date() }, keepMs, signal: shutdownSignal });
    const views = new Views(host.runs.store);
    if (onEnded) {
      const hears = async (ended: EndedTurn): Promise<void> => {
        const call = { isRunning: true };
        try {
          await hearing.run(call, async () => onEnded(ended));
        } finally {
          call.isRunning = false;
        }
      };
      const telling = tellEnded({ host, views, owner, onEnded: hears, onError, signal: shutdownSignal });
      registerCloseBeforeDevice(() => telling);
    }
    return { turns, views, routines: new Routines(turns.bots), dreaming: new Dreaming(turns.bots) };
  });
  // Only now the Host knows what the device can do. A turn that started earlier would be blocked until the owner acts.
  const { host, turns, routines, dreaming } = opened;
  for (const source of [turns.waking(onError), turns.actions, routines, dreaming]) host.wake(source);
  const close = async (): Promise<void> => {
    const closed = opened.close();
    if (hearing.getStore()?.isRunning !== true) return closed;
    void closed.catch(onError);
  };
  return { ...opened, close };
}

/** So long the turns that end together are read together. */
const GATHER_MS = 100;
const RETRY_MS = 5_000;
/** The rows that say up to which `Turn.ordinal` of a thread `onEnded` has heard the ends. The key is the thread. */
const HEARD = 'personal-host.heard';

interface Telling {
  readonly host: Pick<EmbeddedHost, 'tenant' | 'runs'>;
  readonly views: Views;
  readonly owner: PersonId;
  readonly onEnded: NonNullable<PersonalHostOptions['onEnded']>;
  readonly onError: (error: unknown) => void;
  readonly signal: AbortSignal;
}

/** Tells the ends of all turns until the signal comes. */
async function tellEnded(telling: Telling): Promise<void> {
  const { host: { tenant, runs }, onError, signal } = telling;
  while (!signal.aborted) {
    try {
      const news = await runs.store.listenTenant(tenant);
      try {
        await tellAll(telling);
        await arrives(news.arrived, signal);
      } finally {
        news.close();
      }
      await pause(GATHER_MS, signal);
    } catch (error) {
      onError(error);
      await pause(RETRY_MS, signal);
    }
  }
}

/** One thread that fails keeps no other one back. The first error comes at the end. */
async function tellAll(telling: Telling): Promise<void> {
  const { host: { tenant }, views, owner, signal } = telling;
  const errors: unknown[] = [];
  const tell = async (bot: BotId, thread: ThreadId, turns: number): Promise<void> => {
    if (signal.aborted) return;
    await tellThread(telling, bot, thread, turns).catch((error: unknown) => errors.push(error));
  };
  for await (const { bot, main } of all(page => views.bots(tenant, owner, BigInt(Date.now()), page))) {
    await tell(bot.id, main.thread.id, main.thread.turns);
    for await (const { thread } of all(page => views.threads(tenant, owner, bot.id, 'all', page))) await tell(bot.id, thread.id, thread.turns);
  }
  if (errors.length > 0) throw errors[0];
}

async function tellThread(telling: Telling, bot: BotId, thread: ThreadId, turns: number): Promise<void> {
  const { host: { tenant, runs: { store } }, views, owner, onEnded, signal } = telling;
  const row = await store.loadRow(tenant, HEARD, thread);
  let revision = row?.revision ?? null;
  let heard = row === null ? 0 : Number(row.value);
  while (heard < turns) {
    const { items } = await views.turns(tenant, owner, thread, { after: heard });
    if (items.length === 0) return;
    for (const view of items) {
      // The owner can stop a turn that waits behind this one, and then it ends first.
      if (view.end === null || signal.aborted) return;
      await onEnded({ bot, view });
      heard = view.turn.ordinal;
      await store.writeRows(tenant, { rows: [{ area: HEARD, key: thread, expected: revision, body: String(heard) }] });
      revision = (revision ?? 0) + 1;
    }
  }
}

/** All pages of a list. */
async function* all<T>(read: (page: PageOf) => Promise<Page<T>>): AsyncGenerator<T> {
  for (let after: Cursor | null = null; ;) {
    const { items, next }: Page<T> = await read(after === null ? {} : { after });
    yield* items;
    if (next === null) return;
    after = next;
  }
}

/** Waits for one of them. */
async function arrives(news: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let stop: () => void = () => {};
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  signal.addEventListener('abort', stop, { once: true });
  try {
    await Promise.race([news, stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch((error: unknown) => { if (!signal.aborted) throw error; });
}
