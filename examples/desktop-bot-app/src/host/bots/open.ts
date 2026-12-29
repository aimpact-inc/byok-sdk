/** Puts the Bots of the desktop together. Nothing here opens the Host: `compose.ts` does it between the two steps. */
import { Dreaming, Ear, Routines, Turns, Views } from '@byok-sdk/bot-collaboration/next';
import type { App, ByokCloudObserver, Runs } from '@byok-sdk/host';
import type { TenantId } from '@byok-sdk/kernel';
import type { Clock } from '@byok-sdk/store';
import type { ModelCatalog } from '../conversation/catalog.ts';
import type { HostStore } from '../store/store.ts';
import { DesktopActions, askedBy } from './action-registry.ts';
import { taskCallers } from './callers.ts';
import { type ActionGroup, type ActionGroupFactory, type BotsHost, OWNER, type Roster, type TaskCallers } from './contract.ts';
import { type Guidance, instructionsOf } from './instructions.ts';
import { DesktopProduct, type ToolSwitches, localTimeZones } from './product.ts';
import { Providers, type ProvidersOptions, type RuntimeAccess } from './providers.ts';
import { BotRoster } from './roster.ts';
import { HostRows } from './rows.ts';
import { EndedTurns } from './turn-log.ts';

/** How long a repeated command gets its first answer, and how long the content of an ended run stays. */
export const KEEP_MS = 30n * 86_400_000n;

export interface BotsOptions {
  readonly tenant: TenantId;
  readonly store: HostStore;
  /** The id of the paired device. It is asked for only after the pairing. */
  readonly device: () => string;
  /** How many runs the computer takes at once. */
  readonly deviceLimit: number;
  readonly runtime: RuntimeAccess;
  readonly adapters: ProvidersOptions['adapters'];
  /** The models that this app can run now. */
  readonly catalog: () => ModelCatalog;
  readonly tools: ToolSwitches;
  /** The owner lets agents run without asking. */
  readonly runsWithoutAsking: () => boolean;
  /** The models that tidy the memory at night, the preferred one first. */
  readonly nightModels: () => readonly string[];
  /** What every Bot is told. The actions say their part themselves. */
  readonly guidance: () => Omit<Guidance, 'actions'>;
  /** What the Bots can propose. The groups can keep `roster` and use it later. */
  readonly groups: (deps: Parameters<ActionGroupFactory<{ readonly roster: Roster }>>[0]) => readonly ActionGroup[];
  /** `Board.nudge`. */
  readonly nudge: () => void;
  /** Epoch ms. */
  readonly now: () => number;
  /** Hears of work in the background that failed. It is tried again. */
  readonly onError: (error: unknown) => void;
}

/** What `openEmbeddedHost` needs of the Bots: `rows.over` as its option `store`, `ear` as its `follower`, and `observer`. */
export interface PreparedBots {
  readonly rows: HostRows;
  readonly ear: Ear;
  readonly observer: ByokCloudObserver;
  readonly actions: DesktopActions;
  readonly providers: Providers;
  readonly product: DesktopProduct;
  readonly roster: BotRoster;
  open(host: OpenedHost): OpenBots;
}

export interface OpenedHost {
  readonly runs: Runs;
  readonly app: App;
  readonly clock: Clock;
  /** The Host stops. */
  readonly signal: AbortSignal;
  /** The address of the Host, as the device knows it. */
  readonly serverUrl: () => string;
}

export interface OpenBots {
  readonly host: BotsHost;
  readonly callers: TaskCallers;
  readonly turnLog: EndedTurns;
}

export function prepareBots(options: BotsOptions): PreparedBots {
  const { tenant, store, runtime, device, catalog, nudge, now, onError } = options;
  let opened: BotsHost | null = null;
  const host = (): BotsHost => {
    if (opened === null) throw new Error('The Host is not open yet');
    return opened;
  };
  const rows = new HostRows(tenant);
  const providers = new Providers({
    rows, device, runtime, adapters: options.adapters, catalog, bot: id => store.bot(id), now, changed: () => roster.changed('all'), onError,
  });
  const product: DesktopProduct = new DesktopProduct({
    rows, store, providers, catalog, runtime, device, deviceLimit: options.deviceLimit, tools: options.tools, runsWithoutAsking: options.runsWithoutAsking,
    offer: bot => actions.offer(bot), nightModels: options.nightModels, timeZones: localTimeZones(), now,
  });
  const roster = new BotRoster({
    host, store, product, nudge, onError,
    instructionsOf: bot => instructionsOf(bot, { ...options.guidance(), actions: actions.guidance }),
  });
  const actions = new DesktopActions(options.groups({ askedBy: askedBy(rows), roster }));
  return {
    rows, actions, providers, product, roster,
    ear: new Ear({ product, registry: actions.registry }),
    observer: {
      // No row of the Host tells that a device can do something else now.
      onInboundCommitted: ({ envelope }) => { if (envelope.type === 'conn.hello') nudge(); },
    },
    open({ runs, app, clock, signal, serverUrl }) {
      const turns = new Turns({ runs, clock, keepMs: KEEP_MS, signal });
      const time = () => BigInt(now());
      opened = {
        tenant, runs, app, turns,
        views: new Views(runs.store),
        routines: new Routines(turns.bots),
        dreaming: new Dreaming(turns.bots),
        now: time,
        command: call => turns.command(tenant, OWNER, call, time()),
        retry: bot => turns.retry(tenant, bot, time()),
      };
      const turnLog = new EndedTurns({ host: opened, store, onError });
      turnLog.onEnded(ended => providers.heard(ended, runs));
      return { host: opened, callers: taskCallers({ host: opened, app, serverUrl }), turnLog };
    },
  };
}
