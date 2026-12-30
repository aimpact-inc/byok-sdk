/** What changes here in the commit of somebody else: of a run, of the text of an agent and of an action. */
import type { Run, TenantId } from '@byok-sdk/kernel';
import type { Conclusion } from '@byok-sdk/kernel/run';
import type { Added, Followed, Home } from '@byok-sdk/host';
import { type RowChange, type RowCheck, type RunStore, StoreConflictError } from '@byok-sdk/store';
import { type CardId, type PersonId, type TurnId, botId } from '../ids.js';
import {
  type ActionReport, type Bot, type CommandOf, DEFAULT_LIMITS, type Decision, type Deed, type NewAsk, type Outcome, type Reach, Refused, type Row,
  type Rule, type RunReport, type Running, type Scope, type Thread, type Turn, connectionOf, decide, freeSlot, takeSlot,
} from '../rules/index.js';
import { commandOf } from './intent.js';
import { untoldNews } from './news.js';
import {
  BOTS, CARDS, FREED, OPEN_ROUTINES, QUESTIONS, REACTIONS, ROOTS, ROUTINES, RULES, Rows, SLOTS, THREADS, TURNS, TURN_RUNS, type TurnRun, roomOfHome,
  roomOfIntroduction, ruleKey,
} from './rows.js';
import { isUnchanged, untilWritten } from './table.js';

/** The run of a turn that ends with a step. */
export interface Ended {
  readonly step: Followed;
  readonly bot: Bot;
  readonly thread: Thread;
  readonly running: Running;
  readonly turn: Turn;
  readonly conclusion: Conclusion;
}

/**
 * What a device said about a run that a step ends, as the Host understood it. How the run ended is the business of the
 * kernel. This adds what the kernel does not know.
 */
export type Heard =
  /** `outcome` counts for a run that completed. For one that failed, only a failure counts. */
  | Extract<RunReport, { readonly kind: 'ended' }> & {
    /** What the agent said to a person. */
    readonly text: string | null;
    /** Requests that the Host cannot even give to the rules, and why, for the Bot. */
    readonly unfit: readonly string[];
    readonly offered: Offered;
  }
  /** It counts for a run that the device declined. */
  | Extract<RunReport, { readonly kind: 'not_started' }>;

/** What the Host lets a Bot do by itself with the result of a run. */
export interface Offered extends Pick<Reach, 'providers' | 'replaces' | 'limits'> {
  /** Rows that this comes from. They count only when the Bot does something by itself. */
  readonly basis: readonly RowCheck[];
}

/** Understands what the device said at the end of a run. Both can be asked again for the same step, and an error stops it. */
export interface Listener {
  /** It reads and changes nothing. `null` when the device said nothing. */
  heard(ended: Ended): Promise<Heard | null>;
  /** More rows for the commit of the step, after the rules ended the turn with the rows `made`. */
  beside(ended: Ended, heard: Heard | null, made: readonly Row[]): Promise<readonly RowChange[]>;
}

/**
 * Tells the rest what happened to a run, whoever changed it: its thread, or the slots of its device when no thread has
 * it. The `Follower` of the runs calls this for every step.
 *
 * A result that the rules cannot carry out is the same at the next try, so it is a turn that failed. An error is only
 * what can pass.
 */
export function follow(step: Followed, listener: Listener): Promise<Added> {
  return untilWritten(async () => {
    try {
      return await followOnce(step, listener, null);
    } catch (error) {
      if (!(error instanceof UnusableResult)) throw error;
      return followOnce(step, listener, error.message);
    }
  });
}

/** The rules cannot carry out what the Bot asked for. */
class UnusableResult extends Error {}

/** With `unusable`, the result of the turn counts as a failure for this reason. */
async function followOnce(step: Followed, listener: Listener, unusable: string | null): Promise<Added> {
  const rows = new Rows(step.store, step.tenant);
  const { runs } = step.change;
  // The kernel accepted the claim, or this would not be asked.
  const isClaim = step.step.kind === 'report' && step.step.command.type === 'claim';
  let ofThread: { readonly run: Run; readonly work: TurnRun } | null = null;
  const others: Run[] = [];
  for (const run of runs) {
    const { id } = run.submission;
    // A start writes this row in the same commit.
    if (step.added.rows?.some(row => row.area === TURN_RUNS.area && row.key === id)) continue;
    const work = await rows.read(TURN_RUNS, id);
    if (!work) others.push(run);
    // One step tells something about one run. The other one of a change can only be the next in the queue, which just
    // starts.
    else if (isClaim || conclusionOf(run)) ofThread ??= { run, work };
  }
  if (ofThread) await followTurn(rows, step, listener, ofThread.run, ofThread.work, unusable);
  for (const run of others) await holdSlot(rows, run);
  const ended = runs.filter(run => conclusionOf(run)).map(run => run.submission);
  if (ended.length > 0) {
    const homes = ended.filter(({ home }) => home.access === 'writer').map(({ installation, agent }) => roomOfHome(installation, agent));
    await rows.tellWaiting([...new Set(homes)], Number(step.now));
  }
  return rows.finish();
}

function conclusionOf(run: Run): Conclusion | null {
  return run.phase.phase === 'ended' ? run.phase.conclusion : null;
}

/** Tells a thread about its run. */
async function followTurn(rows: Rows, step: Followed, listener: Listener, run: Run, work: TurnRun, unusable: string | null): Promise<void> {
  const now = Number(step.now);
  const thread = await rows.need(THREADS, work.thread);
  const { running } = thread;
  if (running?.run !== work.run) return;
  const root = await rows.need(ROOTS, running.root);
  const conclusion = conclusionOf(run);
  if (!conclusion) {
    const command = { kind: 'claimed', thread, root, run: work.run } as const;
    const decision = decide(command, now);
    if (decision.kind === 'commit') rows.decided(decision, command, now);
    return;
  }
  const bot = await rows.need(BOTS, thread.bot);
  const turn = await rows.need(TURNS, running.turn);
  const workers = await rows.workers(thread);
  const device = await rows.slots({ kind: 'device', device: running.device });
  const ended: Ended = { step, bot, thread, running, turn, conclusion };
  const said = await listener.heard(ended);
  const heard: Heard | null = said?.kind === 'ended' && unusable !== null
    ? { ...said, outcome: { kind: 'failed', failure: { kind: 'run', class: 'output_schema', reason: unusable } } }
    : said;
  const report = reportOf(conclusion, heard, running);
  const { asks, deeds } = wantedIn(report);
  const offered = heard?.kind === 'ended' ? heard.offered : NOTHING_OFFERED;
  const rules = await rulesFor(rows, asks, work.owner, bot);
  const touched = await touchedBy(rows, deeds, thread);
  // Only what the Bot does by itself depends on these rows, and the end of a run must not fail for more.
  if (deeds.length > 0) {
    if (!await isUnchanged(step.store, step.tenant, offered.basis)) throw new StoreConflictError('A row changed that the listener had read');
    rows.dependOn(offered.basis);
  }
  const { providers, replaces, limits } = offered;
  const command: CommandOf<'end'> = {
    kind: 'end', bot, thread, root, workers, device, run: work.run, turn, owner: work.owner, rules, report,
    reach: { ...touched, providers, replaces, limits },
  };
  const decision = carriedOut(rows, command, now);
  if (decision.kind !== 'commit') return;
  if (decision.rows.some(row => row.kind === 'turn_end')) rows.add(await listener.beside(ended, heard, decision.rows));
}

/** What the Bot asks for, and what it does by itself. */
function wantedIn(report: RunReport): { readonly asks: readonly NewAsk[]; readonly deeds: readonly Deed[] } {
  return report.kind === 'ended' && report.outcome.kind === 'succeeded' ? report.outcome : { asks: [], deeds: [] };
}

const NOTHING_OFFERED: Offered = { providers: [], replaces: null, limits: DEFAULT_LIMITS, basis: [] };

/** @throws {UnusableResult} Nothing here reads or waits, so an error comes from the result and stays. */
function carriedOut(rows: Rows, command: CommandOf<'end'>, now: number): Decision {
  try {
    const decision = decide(command, now);
    if (decision.kind === 'commit') rows.decided(decision, command, now);
    return decision;
  } catch (error) {
    const { asks, deeds } = wantedIn(command.report);
    if (asks.length + deeds.length === 0 || !(error instanceof Error)) throw error;
    throw new UnusableResult(error.message, { cause: error });
  }
}

/**
 * Lets a run without a thread take the room of its device while it is there. It never waits for room: the product
 * decides when it submits one.
 */
async function holdSlot(rows: Rows, run: Run): Promise<void> {
  // It has no room yet. One that ends without an offer can still have had the home, so its end is told like any other.
  if (run.attempts === 0 && !conclusionOf(run)) return;
  const { id, installation } = run.submission;
  // The end of a turn can have changed the same row.
  const slots = await rows.slots({ kind: 'device', device: installation });
  if (conclusionOf(run)) {
    // Also when nothing changes, because a thread that just begins to wait has to lose this race.
    rows.replace(SLOTS, freeSlot(slots, id));
    return;
  }
  const taken = takeSlot(slots, id, Number.POSITIVE_INFINITY);
  if (taken && taken !== slots) rows.replace(SLOTS, taken);
}

/** What the Bot does by itself with a result can change these. */
async function touchedBy(rows: Rows, deeds: readonly Deed[], own: Thread) {
  const named = new Set<Thread['id']>();
  const reactedTo = new Set<Turn['id']>();
  const edited = new Set<Thread['id']>();
  let opens = false;
  let plans = false;
  for (const deed of deeds) {
    switch (deed.kind) {
      case 'open':
        await rows.claimName(THREADS, deed.thread);
        await rows.claimName(TURNS, deed.turn);
        opens = true;
        break;
      case 'message':
      case 'forward':
        await rows.claimName(TURNS, deed.turn);
        named.add(deed.thread);
        break;
      case 'react':
        reactedTo.add(deed.turn);
        break;
      case 'continue':
        await rows.claimName(TURNS, deed.turn);
        break;
      case 'rename':
      case 'retarget':
        named.add(deed.thread);
        break;
      case 'plan':
        await rows.claimName(THREADS, deed.thread);
        await rows.claimName(ROUTINES, deed.thread);
        plans = true;
        break;
      case 'edit_routine':
        edited.add(deed.thread);
        break;
    }
  }
  const routines = [];
  for (const id of edited) routines.push(await rows.read(ROUTINES, id));
  const openRoutines = plans || edited.size > 0 ? await rows.read(OPEN_ROUTINES, own.bot) : null;
  const threads = [];
  for (const id of named) threads.push(id === own.id ? own : await rows.read(THREADS, id));
  const reacted = [];
  for (const id of reactedTo) {
    const turn = await rows.read(TURNS, id);
    if (turn) reacted.push({ turn, reactions: await rows.read(REACTIONS, id) });
  }
  return {
    threads: threads.filter(thread => thread !== null),
    routines: routines.filter(routine => routine !== null),
    reacted,
    openRoutines,
    active: opens ? await rows.countActive(own.bot) : 0,
  };
}

/** Claims the names of what a result asks for, and looks up the rules for its actions. */
async function rulesFor(rows: Rows, asks: readonly NewAsk[], owner: PersonId, bot: Bot): Promise<readonly Rule[]> {
  const keys = new Set<string>();
  for (const ask of asks) {
    if (ask.kind === 'question') {
      await rows.claimName(QUESTIONS, ask.id);
      continue;
    }
    await rows.claimName(CARDS, ask.id);
    const { proposal } = ask;
    if (proposal.kind !== 'action') continue;
    const scopes: readonly Scope[] = [{ kind: 'bot', bot: bot.id }, { kind: 'all' }];
    for (const scope of scopes) keys.add(ruleKey(owner, scope, proposal.action.name, connectionOf(proposal.target)));
  }
  const rules = [];
  for (const key of keys) rules.push(await rows.read(RULES, key));
  return rules.filter(rule => rule !== null);
}

/** What the end of a run means for its turn. */
function reportOf(conclusion: Conclusion, heard: Heard | null, running: Running): RunReport {
  if (heard?.kind === 'not_started' && conclusion.kind === 'declined') return heard;
  const said = heard?.kind === 'ended' ? heard : null;
  // A device that worked and did not say how much still used the time.
  const worked = running.claimedAt === null ? null : { ms: null, tokens: 0 };
  return {
    kind: 'ended',
    outcome: outcomeOf(conclusion, said?.outcome ?? null),
    session: said?.session ?? null,
    used: said?.used ?? worked,
    memoryChanged: said?.memoryChanged ?? [],
  };
}

function outcomeOf(conclusion: Conclusion, said: Outcome | null): Outcome {
  switch (conclusion.kind) {
    case 'completed': return said ?? { kind: 'failed', failure: { kind: 'no_result' } };
    case 'failed': return said?.kind === 'failed' ? said : { kind: 'failed', failure: { kind: 'run', class: 'unknown', reason: conclusion.reason } };
    case 'declined': return said?.kind === 'failed' ? said : { kind: 'failed', failure: { kind: 'declined' } };
    case 'expired': return { kind: 'failed', failure: { kind: 'expired' } };
    case 'cancelled': return { kind: 'cancelled' };
  }
}

/**
 * The row that wakes whoever waits for the introduction, for the commit of the answer of the device. It is there also
 * when nobody waits, because somebody can begin to wait just now.
 */
export async function introduced(store: RunStore, tenant: TenantId, home: Home, now: bigint): Promise<readonly RowChange[]> {
  const rows = new Rows(store, tenant);
  const key = roomOfIntroduction(home.installation, home.agent);
  await rows.read(FREED, key);
  rows.replace(FREED, { key, freedAt: Number(now), unblocks: home.isThere ? botId(home.agent) : null });
  return rows.finish().rows;
}

/**
 * The rows that change when somebody learned how the action of a card ended, for the commit of its receipt. There are
 * none when it comes too late to change something. `new` is the turn that tells the Bot, unless the card had ended
 * before or the Bot was stopped. Then the next message of the thread does.
 *
 * @throws {BotError} `not_found`.
 */
export async function endOfAction(
  store: RunStore, tenant: TenantId, end: { readonly card: CardId; readonly new: TurnId; readonly report: ActionReport }, now: bigint,
): Promise<readonly RowChange[]> {
  const rows = new Rows(store, tenant);
  const command = await commandOf(rows, { kind: 'end_action', ...end }, Number(now));
  let decision: Decision;
  try {
    decision = decide(command, Number(now));
  } catch (error) {
    if (error instanceof Refused) return [];
    throw error;
  }
  if (decision.kind === 'unchanged') return [];
  rows.decided(decision, command, Number(now));
  rows.add(await untoldNews(store, tenant, command, decision.rows));
  return rows.finish().rows;
}
