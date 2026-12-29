/** What this product decides about its Bots: where they work, with which model, and what they can propose. */
import type { Action, Call, Outcome } from '@byok-sdk/host/extensions';
import { type TenantId, installationId } from '@byok-sdk/kernel';
import type { CoreStores, DeviceDirectory, DeviceRecord } from '@byok-sdk/store';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import type { BotId, Choice, Placed, Product } from '@byok-sdk/bot-collaboration/next';
import type { Thread } from '@byok-sdk/bot-collaboration/next/rules';
import type { HostScopes } from './host-scopes';

/** A device pairs with this product and no other one. */
export const PRODUCT_ID = 'hosted-collaboration-worker';

/** What a device sends to the Host while it works. The device has the same one in its own settings, or it takes no work. */
export const EGRESS: AgentEgressPolicy = {
  policyRevision: 'hosted-collaboration-worker-v1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 16_384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};

/** How many runs of Bots one device takes at once. */
const RUNS_PER_DEVICE = 4;
/** How long a device has to take a run. A computer that sleeps longer finds the turn as failed. */
const WAIT_MS = 60 * 60 * 1000;

/** Answers from the row of the scope, which {@link HostScopes} reads anew each time. */
export class ScopeProduct implements Product {
  constructor(private readonly scopes: HostScopes, private readonly devices: Pick<DeviceDirectory, 'list'>) {}

  async place(tenant: TenantId, thread: Thread): Promise<Placed> {
    const config = (await this.scopes.get(tenant))?.config;
    const bot = config?.bots.find(({ id }) => id === thread.bot);
    if (!config || !bot) return nowhere('This Bot is not set up any more.');
    const devices = await this.devices.list(tenant);
    const device = bot.device === null && devices.length === 1 ? devices[0] : devices.find(({ deviceId }) => deviceId === bot.device);
    if (!device) return nowhere(devices.length === 0 ? 'Pair a device first.' : 'Choose the device on which this Bot works.');
    const { model, limits } = config;
    if (!hasHarness(device, model.harness)) return nowhere(`The device has no runtime ${model.harness}.`);
    return {
      kind: 'at',
      place: {
        device: installationId(device.deviceId),
        deviceLimit: RUNS_PER_DEVICE,
        provider: model.id,
        runtime: model.harness,
        account: { kind: 'default' },
        canResume: true,
        target: { lane: 'harness', harnessId: model.harness, selection: { mode: 'device-default' } },
        toolsets: null,
        skills: null,
        toolsVersion: '1',
        actions: [BOARD_NOTE],
        egress: EGRESS,
        limits,
        waitMs: WAIT_MS,
        // Rows of the SDK that must not change until the turn starts. The settings of this product are in a table of its own,
        // so a change of them in the same moment holds from the next turn on.
        basis: [],
      },
    };
  }

  async choice(tenant: TenantId, _bot: BotId): Promise<Choice> {
    const config = (await this.scopes.get(tenant))?.config;
    return {
      models: config ? [{ id: config.model.id, note: null }] : [],
      withheld: [],
      replaces: null,
      accounts: [],
      limits: config?.limits ?? null,
      basis: [],
    };
  }
}

const nowhere = (reason: string): Placed => ({ kind: 'nowhere', reason, basis: [] });

/** A device tells its runtimes when it connects, so one that has never connected has none. */
const hasHarness = ({ harnesses }: DeviceRecord, harness: string): boolean => harnesses?.some(({ id }) => id === harness) ?? false;

const BOARD_NOTE = 'board.note';

/**
 * The one action of this example: it puts a note on the board that the devices of the scope show.
 *
 * It shows the rule for every action. The id of the call goes along, so that {@link find} can look for exactly this work
 * after the process that did it is gone.
 */
export class BoardNote implements Action {
  readonly definition = {
    about: {
      name: BOARD_NOTE,
      description: 'Puts a short note on the board that the owner sees on every device.',
      inputSchema: JSON.stringify({
        type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string', minLength: 1, maxLength: 100 } },
      }),
    },
    connector: null,
    // The owner confirms every note.
    repeatable: false,
    // Short, because the clock waits for it, and the clock is there for all scopes. See "Long actions" in the README.
    limitMs: 10_000,
  };

  constructor(private readonly board: Pick<CoreStores['board'], 'create' | 'get'>) {}

  check(input: string): string | null {
    return titleOf(input) === null ? '`title` has to be 1 to 100 characters' : null;
  }

  async run({ tenant, id, input, signal }: Call): Promise<Outcome> {
    signal.throwIfAborted();
    const title = titleOf(input);
    if (title === null) return { kind: 'not_done', why: 'the note has no title' };
    await this.board.create(tenant, { itemId: id, channel: 'notes', title });
    return { kind: 'done', receipt: 'The note is on the board.' };
  }

  async find({ tenant, id }: Call): Promise<Outcome> {
    if (await this.board.get(tenant, id)) return { kind: 'done', receipt: 'The note is on the board.' };
    // The statement of a process that is gone can still arrive, so nobody can say that the note will never be there.
    return { kind: 'unknown', why: 'there is no such note yet' };
  }
}

function titleOf(input: string): string | null {
  const { title } = JSON.parse(input) as { readonly title?: unknown };
  return typeof title === 'string' && title.trim() !== '' && [...title].length <= 100 ? title : null;
}
