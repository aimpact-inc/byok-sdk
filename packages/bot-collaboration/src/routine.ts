/**
 * Work that a Bot starts by itself at planned times. A {@link Routine} has a thread of its own, with the same id. Its
 * row says when it starts next, and that time moves on in the commit that starts the turn, so each time starts at most
 * once. After the Host was down only the latest missed time starts.
 */
import { Schedule, type Waking } from '@byok-sdk/host';
import type { TenantId } from '@byok-sdk/kernel';
import { NEWEST_FIRST, StoreConflictError, type WakingRow } from '@byok-sdk/store';
import { digestOf, name } from './content/text.js';
import { type BotId, type PersonId, type ThreadId, threadId, turnId } from './ids.js';
import {
  DIRECT_OWNER, type PlannedStart, type Routine, type RoutineEdit, editRoutine, newRoutine, noRoutines, routineDue, routinePassed,
  routineRefused, titleOfPrompt, toPrompt, withRoutine, withoutRoutine,
} from './rules/index.js';
import { BotError, toBotError } from './store/error.js';
import { type Bots, type Call, ownerOf } from './store/index.js';
import { OPEN_ROUTINES, ROUTINES } from './store/rows.js';
import { allDue, change, check, load, newest, untilWritten } from './store/table.js';

/** What makes a routine. */
export interface NewRoutine {
  /** The product makes it, and a repetition has the same one. The thread of the routine gets it too. */
  readonly id: ThreadId;
  readonly bot: BotId;
  readonly schedule: Schedule;
  /** What every start asks: 1 to 500 characters that are not all blank. */
  readonly prompt: string;
}

/**
 * What the owner changes. Everything holds for the next start, and what runs goes on as it began. A part that is not
 * there stays as it is.
 */
export type RoutineChange =
  | {
    readonly schedule?: Schedule;
    readonly prompt?: string;
    /** `active` resumes a routine that is paused, from now on: what it missed is over. */
    readonly lifecycle?: 'active' | 'paused';
  }
  /** Final. */
  | { readonly lifecycle: 'ended' };

/** A start that failed. The routine is still due, unless the commit was written before the error. */
export interface FailedRoutine {
  readonly due: WakingRow;
  readonly error: unknown;
}

/** The routines of all Bots. Every method that takes `now` takes milliseconds since 1970. */
export class Routines implements Waking {
  readonly #bots: Bots;

  constructor(bots: Bots) {
    this.#bots = bots;
  }

  async get(tenant: TenantId, id: ThreadId): Promise<Routine | null> {
    return (await load(this.#bots.store, tenant, ROUTINES, id))?.value ?? null;
  }

  /** The routines of a Bot, the newest first, with those that have ended. */
  list(tenant: TenantId, bot: BotId, limit: number): Promise<readonly Routine[]> {
    return newest(this.#bots.store, tenant, ROUTINES, 'bot', bot, limit);
  }

  /**
   * Makes a routine and its thread, for the owner of the Bot. Repeating the call changes nothing.
   *
   * @throws {BotError} `not_found`, also for a Bot of somebody else, `id_taken`, `too_many`, and `refused` for a Bot
   * that takes no work.
   * @throws {UnfitError} for a prompt that is blank or too long.
   */
  async create(tenant: TenantId, by: PersonId, wanted: NewRoutine, now: bigint): Promise<void> {
    const { id, bot, schedule: { fields: schedule } } = wanted;
    const prompt = toPrompt(wanted.prompt);
    await this.#checkOwner(tenant, bot, by);
    const { store } = this.#bots;
    const routine = newRoutine({ id, bot, schedule, prompt, authority: 'owner' }, Number(now));
    const request = { key: `routine/${id}`, digest: digestOf([bot, schedule, prompt]) };
    await untilWritten(async () => {
      const found = await load(store, tenant, OPEN_ROUTINES, bot);
      const before = found?.value ?? noRoutines(bot);
      // A repetition gets its answer from the receipt, however many there are now.
      const open = withRoutine(before, id) ?? (await this.get(tenant, id) ? before : null);
      if (!open) throw new BotError('too_many');
      const revision = found?.revision ?? null;
      await this.#execute(tenant, {
        request,
        basis: [{ area: OPEN_ROUTINES.area, key: bot, revision }],
        beside: [change(ROUTINES, routine, null), change(OPEN_ROUTINES, open, revision)],
        intent: { kind: 'open_thread', bot, id, forRoutine: true, title: titleOfPrompt(prompt), provider: null, availability: 'available' },
      }, now);
    });
  }

  /**
   * Changes a routine for its owner. Repeating the call changes nothing more.
   *
   * @throws {BotError} `not_found`, also for a routine of somebody else, and `refused` for one that has ended.
   * @throws {UnfitError} for a prompt that is blank or too long.
   */
  async edit(tenant: TenantId, by: PersonId, id: ThreadId, wanted: RoutineChange, now: bigint): Promise<void> {
    const edits = editsOf(wanted);
    await untilWritten(async () => {
      const found = await load(this.#bots.store, tenant, ROUTINES, id);
      if (!found) throw new BotError('not_found');
      const { value: routine, revision } = found;
      await this.#checkOwner(tenant, routine.bot, by);
      const next = edited(routine, edits, Number(now));
      if (next !== routine) await this.#write(tenant, next, revision);
    });
  }

  /** The first time at which a routine starts, in all tenants. It can lie in the past. */
  async nextWake(): Promise<bigint | null> {
    const [first] = await this.#bots.store.wakingRows(ROUTINES.area, NEWEST_FIRST, { limit: 1 });
    return first?.at ?? null;
  }

  /** Starts what is due, in all tenants. One that fails stops no other one. */
  async advance(now: bigint): Promise<readonly FailedRoutine[]> {
    const failed: FailedRoutine[] = [];
    for (const due of await allDue(this.#bots.store, ROUTINES, now)) {
      try {
        await untilWritten(() => this.#start(due.tenantId, threadId(due.key), now));
      } catch (error) {
        failed.push({ due, error });
      }
    }
    return failed;
  }

  async #start(tenant: TenantId, id: ThreadId, now: bigint): Promise<void> {
    const at = Number(now);
    const found = await load(this.#bots.store, tenant, ROUTINES, id);
    if (!found) return;
    const { value: routine, revision } = found;
    const due = routineDue(routine, at);
    if (!due) return;
    if (due.kind === 'too_old') return this.#write(tenant, routinePassed(routine, null, at), revision);
    try {
      await this.#trigger(tenant, routine, revision, due.start, now);
    } catch (error) {
      if (!(error instanceof BotError) || error.refusal === null) throw error;
      await this.#write(tenant, routineRefused(routine, due.start, error.refusal, at), revision);
    }
  }

  /** Starts the turn, and moves the routine on in the same commit. */
  #trigger(tenant: TenantId, routine: Routine, revision: number, start: PlannedStart, now: bigint): Promise<void> {
    const { id, authority } = routine;
    const turn = turnId(name(id, `start/${start.planned}`, 0));
    const next = routinePassed(routine, { start, became: { kind: 'turn', turn, isLate: start.isLate } }, Number(now));
    return this.#execute(tenant, {
      basis: [check(ROUTINES, routine, revision)],
      beside: [change(ROUTINES, next, revision)],
      intent: { kind: 'trigger', thread: id, new: turn, request: requestOf(routine, start), authority, audience: DIRECT_OWNER },
    }, now);
  }

  /** @throws {StoreConflictError} when the routines changed, so that the caller loads them again. */
  async #execute(tenant: TenantId, call: Call, now: bigint): Promise<void> {
    try {
      await this.#bots.execute(tenant, call, now);
    } catch (error) {
      if (!(error instanceof BotError)) throw error;
      if (error.code === 'outdated') throw new StoreConflictError('The routines of the Bot changed');
      // The same id came with another routine.
      throw error.refusal === 'request_reused' ? new BotError('id_taken') : error;
    }
  }

  /** A routine that has ended leaves the list of its Bot in the same commit. */
  async #write(tenant: TenantId, next: Routine, revision: number): Promise<void> {
    const { store } = this.#bots;
    const rows = [change(ROUTINES, next, revision)];
    const open = next.lifecycle === 'ended' ? await load(store, tenant, OPEN_ROUTINES, next.bot) : null;
    if (open) rows.push(change(OPEN_ROUTINES, withoutRoutine(open.value, next.id), open.revision));
    await store.writeRows(tenant, { rows });
  }

  /** Nobody else learns that the Bot exists. */
  async #checkOwner(tenant: TenantId, bot: BotId, by: PersonId): Promise<void> {
    if (await ownerOf(this.#bots.store, tenant, bot) !== by) throw new BotError('not_found');
  }
}

function editsOf(wanted: RoutineChange): readonly RoutineEdit[] {
  if (wanted.lifecycle === 'ended') return [{ kind: 'end' }];
  const { schedule, prompt, lifecycle } = wanted;
  const edits: RoutineEdit[] = [];
  if (schedule !== undefined || prompt !== undefined) {
    edits.push({ kind: 'change', schedule: schedule?.fields ?? null, prompt: prompt === undefined ? null : toPrompt(prompt) });
  }
  if (lifecycle !== undefined) edits.push({ kind: lifecycle === 'active' ? 'resume' : 'pause' });
  return edits;
}

/** The same object when nothing changes. */
function edited(routine: Routine, edits: readonly RoutineEdit[], now: number): Routine {
  try {
    return edits.reduce((next, edit) => editRoutine(next, edit, 'owner', now), routine);
  } catch (error) {
    throw toBotError(error);
  }
}

/** What the turn is asked. The owner and the Bot both read when it should have started. */
function requestOf({ prompt, schedule }: Routine, { planned, isLate }: PlannedStart): string {
  if (!isLate) return prompt;
  const time = Schedule.of(schedule).local(BigInt(planned));
  return `${prompt}\n\n(Planned for ${time}. It starts late, and starts that were missed before it are left out.)`;
}
