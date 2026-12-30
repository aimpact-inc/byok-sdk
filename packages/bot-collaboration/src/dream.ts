/**
 * The nights of the Bots. A Bot can tidy its memory files once a night, with what it did since the last night that
 * succeeded. That is a turn on its main thread, with a session of its own, and nobody has to act for it.
 *
 * It is off until the owner turns it on, for each Bot by itself. The row of a Bot says when its next night is, and that
 * time moves on in the commit that starts the turn, so there is at most one turn for each date in the time zone of the
 * Bot. After the Host was down only the latest missed night starts, when it is not older than twelve hours.
 */
import { Schedule, type Waking } from '@byok-sdk/host';
import type { TenantId } from '@byok-sdk/kernel';
import { NEWEST_FIRST, StoreConflictError, type WakingRow } from '@byok-sdk/store';
import { digestOf, dreamRequest, name } from './content/index.js';
import { type BotId, type PersonId, botId, turnId } from './ids.js';
import { type DreamOccurrence, dreamRecord, refusedOccurrence } from './rules/dream.js';
import {
  type Bot, type Dream, type DreamRecord, type NightStart, type Nightly, disableDream, dreamDue, dreamKey, dreamPassed, dreamRefused, enableDream, noDream,
} from './rules/index.js';
import { DREAMS, DREAM_OCCURRENCES } from './store/dream.js';
import { BotError, toBotError } from './store/error.js';
import { type Bots, type Call, ownerOf } from './store/index.js';
import { BOTS, TURN_ENDS } from './store/rows.js';
import { allDue, change, check, load, untilWritten } from './store/table.js';
import { hasNewWork } from './turns/night.js';

/** A night that failed to start. It is still due, unless the commit was written before the error. */
export interface FailedNight {
  readonly due: WakingRow;
  readonly error: unknown;
}

/** A night whose time has come, and what it needs from the row of its Bot. */
interface Due {
  readonly tenant: TenantId;
  readonly dream: Dream;
  readonly revision: number;
  readonly schedule: Nightly;
  readonly start: NightStart;
  readonly now: bigint;
}

/** The nights of all Bots. Every method that takes `now` takes milliseconds since 1970. */
export class Dreaming implements Waking {
  readonly #bots: Bots;

  constructor(bots: Bots) {
    this.#bots = bots;
  }

  /**
   * Whether and when a Bot dreams, and what became of its latest night. A Bot that never had it on has it off. Whoever
   * asks for a person checks first that he is the owner of the Bot.
   */
  async get(tenant: TenantId, bot: BotId): Promise<Dream> {
    return (await load(this.#bots.store, tenant, DREAMS, bot))?.value ?? noDream(bot);
  }

  /**
   * How the latest night of a Bot ended. A night that waits or runs is not in it, and the one before stays. The report can
   * quote the memory, so whoever asks for a person checks first that he is the owner of the Bot.
   */
  async lastRecord(tenant: TenantId, bot: BotId): Promise<DreamRecord | null> {
    const { store } = this.#bots;
    // A main thread has at most one night that runs and one that waits, so the third one has ended.
    for (const { key } of await store.places(tenant, DREAM_OCCURRENCES.area, 'night', bot, { limit: 3 })) {
      // The end first: it is written together with the report.
      const end = await load(store, tenant, TURN_ENDS, key);
      const night = await load(store, tenant, DREAM_OCCURRENCES, key);
      const record = night && dreamRecord(night.value, end?.value ?? null);
      if (record) return record;
    }
    return null;
  }

  /**
   * Turns the nights of a Bot on, or changes their time, for its owner. The usual time is `DREAM_HOUR` and
   * `DREAM_MINUTE`. Repeating the call changes nothing.
   *
   * @throws {BotError} `not_found`, also for a Bot of somebody else, and `refused` for a Bot that is archived.
   * @throws {ScheduleUnfitError} for a time or a time zone that does not exist.
   */
  async enable(tenant: TenantId, by: PersonId, bot: BotId, { hour, minute, tz }: Nightly, now: bigint): Promise<Dream> {
    const { fields: schedule } = Schedule.of({ hour, minute, tz });
    await this.#checkOwner(tenant, bot, by);
    const { store } = this.#bots;
    return untilWritten(async () => {
      const row = await load(store, tenant, BOTS, bot);
      if (!row) throw new BotError('not_found');
      const found = await load(store, tenant, DREAMS, bot);
      const before = found?.value ?? noDream(bot);
      const next = enabled(before, row.value, schedule, Number(now));
      if (next === before) return before;
      await store.writeRows(tenant, { checks: [check(BOTS, row.value, row.revision)], rows: [change(DREAMS, next, found?.revision ?? null)] });
      return next;
    });
  }

  /**
   * Turns the nights of a Bot off, for its owner. A night that waits or runs goes on, and the owner can stop its turn.
   * Repeating the call changes nothing.
   *
   * @throws {BotError} `not_found`, also for a Bot of somebody else.
   */
  async disable(tenant: TenantId, by: PersonId, bot: BotId): Promise<Dream> {
    await this.#checkOwner(tenant, bot, by);
    const { store } = this.#bots;
    return untilWritten(async () => {
      const found = await load(store, tenant, DREAMS, bot);
      if (!found) return noDream(bot);
      const next = disableDream(found.value);
      if (next !== found.value) await store.writeRows(tenant, { rows: [change(DREAMS, next, found.revision)] });
      return next;
    });
  }

  /** The first time at which a night starts, in all tenants. It can lie in the past. */
  async nextWake(): Promise<bigint | null> {
    const [first] = await this.#bots.store.wakingRows(DREAMS.area, NEWEST_FIRST, { limit: 1 });
    return first?.at ?? null;
  }

  /** Starts what is due, in all tenants. One that fails stops no other one. */
  async advance(now: bigint): Promise<readonly FailedNight[]> {
    const failed: FailedNight[] = [];
    for (const due of await allDue(this.#bots.store, DREAMS, now)) {
      try {
        await untilWritten(() => this.#start(due.tenantId, botId(due.key), now));
      } catch (error) {
        failed.push({ due, error });
      }
    }
    return failed;
  }

  async #start(tenant: TenantId, id: BotId, now: bigint): Promise<void> {
    const { store } = this.#bots;
    const at = Number(now);
    const found = await load(store, tenant, DREAMS, id);
    if (!found || found.value.state.kind === 'disabled') return;
    const { value: dream, revision } = found;
    const due = dreamDue(dream, at);
    if (!due) return;
    if (due.kind === 'skip') return store.writeRows(tenant, { rows: [change(DREAMS, dreamPassed(dream, null, at), revision)] });
    const night: Due = { tenant, dream, revision, schedule: found.value.state.schedule, start: due.start, now };
    const bot = await this.#bots.bot(tenant, id);
    if (!bot) throw new BotError('not_found');
    // Only the rules say why a Bot that is stopped has no night, and an archived one has none ever again.
    if (bot.standing === 'active' && !await hasNewWork(store, tenant, id)) {
      const became = { kind: 'nothing', why: 'no turn of the Bot ended since its last night' } as const;
      return this.#skip(night, { ...occurrenceOf(night), skipped: 'no_new_turns' }, dreamPassed(dream, { start: due.start, became }, at));
    }
    try {
      await this.#trigger(night, bot);
    } catch (error) {
      if (!(error instanceof BotError) || error.refusal === null) throw error;
      await this.#skip(night, refusedOccurrence(occurrenceOf(night), error.refusal), dreamRefused(dream, due.start, error.refusal, at));
    }
  }

  /** The night passes without a turn. */
  #skip({ tenant, revision }: Due, skipped: DreamOccurrence, next: Dream): Promise<void> {
    return this.#bots.store.writeRows(tenant, { rows: [change(DREAMS, next, revision), change(DREAM_OCCURRENCES, skipped, null)] });
  }

  /** Queues the turn, and moves the Bot on to its next night in the same commit. */
  async #trigger(due: Due, { id, main }: Bot): Promise<void> {
    const { tenant, dream, revision, schedule, start, now } = due;
    const { store } = this.#bots;
    const night = occurrenceOf(due);
    const { key, turn } = night;
    const passed = (by: DreamOccurrence) => {
      const became = { kind: 'turn', turn: by.turn, isLate: start.isLate } as const;
      return [change(DREAMS, dreamPassed(dream, { start, became }, Number(now)), revision), change(DREAM_OCCURRENCES, by, null)];
    };
    const planned = start.isLate ? Schedule.of(schedule).local(BigInt(start.planned)) : null;
    const reply = await this.#execute(tenant, {
      request: { key, digest: digestOf([id, schedule.tz, start.night]) },
      basis: [check(DREAMS, dream, revision)],
      beside: passed(night),
      intent: { kind: 'dream', thread: main, new: turn, request: dreamRequest(planned) },
    }, now);
    if (reply.kind !== 'turn') throw new Error(`A night was answered with ${reply.kind}`);
    // A repeated request writes nothing, and then the night would stay due for ever.
    const after = await load(store, tenant, DREAMS, id);
    if (after?.revision === revision) await store.writeRows(tenant, { rows: passed({ ...night, turn: reply.turn }) });
  }

  /** @throws {StoreConflictError} when the row of the nights changed, so that the caller loads it again. */
  async #execute(tenant: TenantId, call: Call, now: bigint) {
    try {
      return await this.#bots.execute(tenant, call, now);
    } catch (error) {
      if (error instanceof BotError && error.code === 'outdated') throw new StoreConflictError('The nights of the Bot changed');
      throw error;
    }
  }

  /** Nobody else learns that the Bot exists. */
  async #checkOwner(tenant: TenantId, bot: BotId, by: PersonId): Promise<void> {
    if (await ownerOf(this.#bots.store, tenant, bot) !== by) throw new BotError('not_found');
  }
}

function occurrenceOf({ dream: { bot }, schedule, start: { night, planned }, now }: Due): DreamOccurrence {
  return {
    bot,
    turn: turnId(name(bot, `dream/${schedule.tz}/${night}`, 0)),
    planned,
    key: dreamKey(bot, schedule, night),
    at: Number(now),
    skipped: null,
    offered: null,
    report: null,
  };
}

/** The same object when nothing changes. */
function enabled(dream: Dream, bot: Bot, schedule: Nightly, now: number): Dream {
  try {
    return enableDream(dream, bot, schedule, now);
  } catch (error) {
    throw toBotError(error);
  }
}
