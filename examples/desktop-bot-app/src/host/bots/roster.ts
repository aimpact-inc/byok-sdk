/** Writes the Bots: into `store.sqlite`, and what the Host needs of them into its file. */
import { type BotId, type Profile, botId } from '@byok-sdk/bot-collaboration/next';
import { type Mode, UnfitError } from '@byok-sdk/bot-collaboration/next/rules';
import type { HostStore } from '../store/store.ts';
import type { BotProfile, BotRow } from '../store/types.ts';
import { type BotsHost, OWNER, type Roster, mainThread } from './contract.ts';
import type { DesktopProduct } from './product.ts';

/** The window has its own name for a main thread. */
const MAIN_TITLE = 'Main';
/** A device takes 64 KiB, and the rules of the Host need a part of it. */
const INSTRUCTIONS_MAX_BYTES = 40 * 1024;

export interface BotRosterOptions {
  /** It is asked for only after the Host is open. */
  readonly host: () => Pick<BotsHost, 'tenant' | 'turns' | 'command' | 'retry' | 'now'>;
  readonly store: Pick<HostStore, 'bot' | 'bots' | 'saveBot' | 'archiveBot'>;
  readonly product: Pick<DesktopProduct, 'isReady' | 'stamp'>;
  readonly instructionsOf: (bot: Pick<BotProfile, 'role' | 'persona'>) => string;
  /** `Board.nudge`. */
  readonly nudge: () => void;
  /** Hears of a Bot that {@link BotRoster.repair} could not bring back. */
  readonly onError: (error: unknown) => void;
}

/**
 * The two files cannot change together, so each change goes into `store.sqlite` first, and {@link repair} does the rest
 * again after a crash.
 *
 * A new Bot is made, then set to only suggest, and only then gets its stamp. Without a stamp a Bot does not work, so none
 * starts something by itself before the owner allowed it.
 */
export class BotRoster implements Roster {
  /** One change after the other, so that an older state never comes last. */
  #before: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: BotRosterOptions) {}

  /** Brings the Host to the state of `store.sqlite`. Call it before the Host wakes anything. */
  repair(): Promise<void> {
    return this.#next(async () => {
      const { store, onError } = this.options;
      for (const bot of store.bots()) await this.#tell(bot).catch(onError);
    });
  }

  /** @throws {UnfitError} also for a persona that is too long for a device. */
  save(profile: BotProfile): Promise<void> {
    return this.#next(async () => {
      const { store, instructionsOf } = this.options;
      if (Buffer.byteLength(JSON.stringify(instructionsOf(profile))) > INSTRUCTIONS_MAX_BYTES) throw new UnfitError('the persona is too long');
      store.saveBot(profile);
      await this.#tellAll([profile.id]);
    });
  }

  async setMode(bot: BotId, mode: Mode): Promise<void> {
    const { host, nudge } = this.options;
    await host().command({ intent: { kind: 'set_mode', bot, mode } });
    nudge();
  }

  archive(bot: BotId): Promise<void> {
    return this.#next(async () => {
      this.options.store.archiveBot(bot);
      await this.#tellAll([bot]);
    });
  }

  changed(bots: readonly string[] | 'all'): Promise<void> {
    return this.#next(() => this.#tellAll(bots === 'all' ? this.options.store.bots().filter(bot => !bot.archived).map(({ id }) => id) : bots));
  }

  #next(work: () => Promise<void>): Promise<void> {
    const done = this.#before.then(work);
    this.#before = done.catch(() => { /* Whoever asked for it hears of it. */ });
    return done;
  }

  /** One Bot that fails keeps no other one back. The first error comes at the end. */
  async #tellAll(ids: readonly string[]): Promise<void> {
    const { store, nudge } = this.options;
    const errors: unknown[] = [];
    for (const id of ids) {
      const bot = store.bot(id);
      if (bot !== undefined) await this.#tell(bot).catch((error: unknown) => errors.push(error));
    }
    nudge();
    if (errors.length > 0) throw errors[0];
  }

  /** Every step can be done again. */
  async #tell(bot: BotRow): Promise<void> {
    const { product, host } = this.options;
    const { tenant, turns, command, retry, now } = host();
    const id = botId(bot.id);
    const known = await turns.bots.bot(tenant, id);
    const profile = this.#profileOf(bot);
    const create = () => turns.create(tenant, profile, mainThread(id), MAIN_TITLE, now());
    if (bot.archived) {
      // The window still shows its chat and its reports, so the Host has to know it.
      if (known === null) {
        await this.#describe(profile);
        await create();
      }
      if (known?.standing !== 'archived') await command({ intent: { kind: 'set_standing', bot: id, standing: 'archived' } });
      return;
    }
    const isReady = await product.isReady(bot.id);
    if (isReady) await product.stamp(bot.id);
    await this.#describe(profile);
    if (!isReady) {
      if (known === null) await create();
      await command({ intent: { kind: 'set_mode', bot: id, mode: 'observe' } });
      await product.stamp(bot.id);
    }
    await retry(id);
  }

  /** Changes the profile that the Host has, if it has one. */
  async #describe(profile: Profile): Promise<void> {
    const { tenant, turns } = this.options.host();
    const before = await turns.profile(tenant, profile.bot);
    if (before === null || (before.name === profile.name && before.instructions === profile.instructions)) return;
    await turns.describe(tenant, OWNER, profile);
  }

  #profileOf(bot: BotRow): Profile {
    return { bot: botId(bot.id), owner: OWNER, name: bot.name, instructions: this.options.instructionsOf(bot) };
  }
}
