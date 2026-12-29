/** One thread of a Bot with all rows around it, and the steps that people, devices and the Host can take with it. */
import { type RunId, installationId, runId } from '@byok-sdk/kernel';
import { type CardId, type QuestionId, type TurnId, botId, personId, threadId, turnId } from '../../ids.js';
import {
  type Bot, type Card, type CardEnd, type Coalesce, type Command, type CommandOf, DEFAULT_LIMITS, DIRECT_OWNER, type Decision, type Effect, type Message,
  NOTHING_LIVE, type NewAsk, type OnCard, type OnQuestion, type Outcome, type Question, type QuestionEnd, type Reach, Refused, type ReviewChoice, type Root,
  type Row, type RowTypes, type Rule, type RunReport, type Setup, type Slots, type Standing, type Target, type Thread, type Turn, type TurnEnd, type Usage,
  connectionOf, decide, joinableTurn, newSlots, nextTurn, toTitle, untoldRoots,
} from '../../rules/index.js';

export const NOW = 1_000_000;
export const OWNER = personId('owner');
export const DEVICES = [installationId('device'), installationId('other')] as const;
export const COALESCE: Coalesce = { windowMs: 10_000, maxMessages: 2, maxBytes: 1024 };
export const NO_REACH: Reach = {
  threads: [], reacted: [], routines: [], openRoutines: null, active: 0, providers: [], replaces: null, limits: DEFAULT_LIMITS,
};
export const SUCCEEDED = succeededWith([]);

export interface World {
  readonly bot: Bot;
  readonly thread: Thread;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly ends: Readonly<Record<string, TurnEnd>>;
  readonly roots: Readonly<Record<string, Root>>;
  readonly workers: Slots;
  /** Of each of {@link DEVICES}. */
  readonly devices: readonly [Slots, Slots];
  /** The runs that ever started. */
  readonly runs: number;
  readonly cards: Readonly<Record<string, Card>>;
  readonly cardEnds: Readonly<Record<string, CardEnd>>;
  readonly questions: Readonly<Record<string, Question>>;
  readonly questionEnds: Readonly<Record<string, QuestionEnd>>;
  /** One for each account: see {@link ruleFor}. */
  readonly rules: Readonly<Record<string, Rule>>;
}

export type Step =
  | { readonly kind: 'standing'; readonly standing: Standing }
  | { readonly kind: 'send'; readonly joins: boolean }
  /** With this opening, on the device in this place. */
  | { readonly kind: 'start'; readonly opening: string; readonly device: 0 | 1 }
  /** The device did not start the run, and lost its session or not. */
  | { readonly kind: 'declined'; readonly lost: boolean }
  /** The run leaves a session or not. */
  | { readonly kind: 'succeed'; readonly session: boolean }
  | { readonly kind: 'cancel'; readonly turn: TurnId }
  | { readonly kind: 'view'; readonly turn: TurnId }
  | { readonly kind: 'review'; readonly turn: TurnId; readonly choice: ReviewChoice }
  /** `fail`: the run leaves a session of its own. `stopped`: it ended because somebody stopped it. */
  | { readonly kind: 'withdraw' | 'trigger' | 'dream' | 'claimed' | 'block' | 'fail' | 'stopped' | 'clear' | 'close' | 'close_idle' | 'reopen' };

export function setup(opening: string): Setup {
  return { provider: 'provider', runtime: 'runtime', account: { kind: 'default' }, opening, canResume: opening !== 'no session' };
}

export function message(id: string): Message {
  return { id, text: 'text', quoted: [], images: [], receivedAt: NOW };
}

/** The rows of this kind that a decision writes. */
export function rowsIn<Kind extends keyof RowTypes>(decision: Decision, kind: Kind): readonly RowTypes[Kind][] {
  const rows: readonly Row[] = decision.kind === 'commit' ? decision.rows : [];
  return rows.filter(row => row.kind === kind).map(({ row }) => row as RowTypes[Kind]);
}

export function effectsOf(decision: Decision): readonly Effect[] {
  return decision.kind === 'commit' ? decision.effects : [];
}

/** The only one of these. */
export function only<T>(things: readonly T[]): T {
  const [thing] = things;
  if (thing === undefined || things.length !== 1) throw new Error(`there are ${things.length}`);
  return thing;
}

export function found<T>(rows: Readonly<Record<string, T>>, id: string): T {
  const row = rows[id];
  if (row === undefined) throw new Error(`no row ${id}`);
  return row;
}

export function newWorld(kind: 'main' | 'owner' | 'routine' = 'owner'): World {
  const created = decide({ kind: 'create_bot', bot: botId('bot'), main: threadId('main'), title: toTitle('Main') }, NOW);
  const bot = only(rowsIn(created, 'bot'));
  const opened = kind === 'main' ? created : decide({
    kind: 'open_thread', bot, id: threadId('thread'), forRoutine: kind === 'routine', title: toTitle('Work'), provider: null, availability: 'available',
  }, NOW);
  return {
    bot,
    thread: only(rowsIn(opened, 'thread')),
    turns: {},
    ends: {},
    roots: {},
    workers: newSlots({ kind: 'bot', bot: bot.id }),
    devices: [newSlots({ kind: 'device', device: DEVICES[0] }), newSlots({ kind: 'device', device: DEVICES[1] })],
    runs: 0,
    cards: {},
    cardEnds: {},
    questions: {},
    questionEnds: {},
    rules: {},
  };
}

/** The world after these steps, all at {@link NOW}. */
export function played(steps: readonly Step[], from: World = newWorld()): World {
  return steps.reduce((world, step) => after(world, decide(commandOf(world, step, NOW), NOW)), from);
}

/** The world after the commit of a decision. */
export function after(world: World, decision: Decision): World {
  if (decision.kind === 'unchanged') return world;
  const next = decision.rows.reduce(withRow, world);
  return decision.effects.some(effect => effect.kind === 'start_run') ? { ...next, runs: next.runs + 1 } : next;
}

function withRow(world: World, row: Row): World {
  switch (row.kind) {
    case 'bot': return { ...world, bot: row.row };
    case 'thread': return { ...world, thread: row.row };
    case 'turn': return { ...world, turns: { ...world.turns, [row.row.id]: row.row } };
    case 'turn_end': return { ...world, ends: { ...world.ends, [row.row.turn]: row.row } };
    case 'root': return { ...world, roots: { ...world.roots, [row.row.id]: row.row } };
    case 'slots': {
      const { of } = row.row;
      if (of.kind === 'bot') return { ...world, workers: row.row };
      return { ...world, devices: of.device === DEVICES[0] ? [row.row, world.devices[1]] : [world.devices[0], row.row] };
    }
    case 'card': return { ...world, cards: { ...world.cards, [row.row.id]: row.row } };
    case 'card_end': return { ...world, cardEnds: { ...world.cardEnds, [row.row.card]: row.row } };
    case 'question': return { ...world, questions: { ...world.questions, [row.row.id]: row.row } };
    case 'question_end': return { ...world, questionEnds: { ...world.questionEnds, [row.row.question]: row.row } };
    case 'rule': return withRule(world, row.row);
    default: throw new Error(`a row of the kind ${row.kind}`);
  }
}

export function withRule(world: World, rule: Rule): World {
  return { ...world, rules: { ...world.rules, [connectionOf(rule.target) ?? '']: rule } };
}

/** The rule for the account that a card is about. */
export function ruleFor({ rules }: World, target: Target): Rule | null {
  return rules[connectionOf(target) ?? ''] ?? null;
}

/** @throws {Refused} `nothing_to_start` when the step is about the next turn and none waits. */
export function commandOf(world: World, step: Step, now: number): Command {
  const { bot, thread } = world;
  const id = newTurnIn(world);
  switch (step.kind) {
    case 'standing': return { kind: 'set_standing', bot, standing: step.standing };
    case 'withdraw': return { kind: 'withdraw', bot, thread };
    case 'send': return sendTo(world, { new: id, message: message(id), coalesce: step.joins ? COALESCE : null }, now);
    case 'trigger': return { kind: 'trigger', bot, thread, new: id, request: 'event', authority: 'bot', audience: DIRECT_OWNER };
    case 'dream': return { kind: 'dream', bot, thread, new: id, request: 'night' };
    case 'start': return startOf(world, { setup: setup(step.opening) }, step.device);
    case 'claimed': return { kind: 'claimed', thread, root: found(world.roots, runningIn(world).root), run: runningIn(world).run };
    case 'block': {
      const next = nextTurn(thread);
      if (!next) throw new Refused('nothing_to_start');
      return { kind: 'block', thread, roots: rootsOf(world), turn: next.turn, reason: 'no model' };
    }
    case 'declined': return endOf(world, { kind: 'not_started', sessionLost: step.lost });
    case 'succeed': return endOf(world, ended(SUCCEEDED, { session: step.session ? `s${world.runs}` : null }));
    case 'fail': return endOf(world, ended({ kind: 'failed', failure: { kind: 'expired' } }, { session: `s${world.runs}` }));
    case 'stopped': return endOf(world, ended({ kind: 'cancelled' }));
    case 'cancel': return { kind: 'cancel_turn', thread, roots: rootsOf(world), turn: step.turn, end: world.ends[step.turn] ?? null };
    case 'clear': return { kind: 'clear_context', thread };
    case 'close': return { kind: 'close_thread', thread, roots: rootsOf(world), routine: null };
    case 'close_idle': return { kind: 'close_idle_thread', thread, live: NOTHING_LIVE };
    case 'reopen': return { kind: 'reopen_thread', thread };
    case 'view': return { kind: 'view_thread', thread, result: step.turn };
    case 'review': return { kind: 'review_thread', thread, live: NOTHING_LIVE, result: step.turn, choice: step.choice };
  }
}

/** A message of the owner, which gets the turn `new`. */
export function sendTo({ bot, thread, turns }: World, change: Partial<CommandOf<'send'>> = {}, now = NOW): CommandOf<'send'> {
  const joinable = joinableTurn(thread, now);
  return {
    kind: 'send',
    bot,
    thread,
    joinable: joinable && found(turns, joinable),
    new: turnId('new'),
    sender: OWNER,
    audience: DIRECT_OWNER,
    message: message('new'),
    coalesce: null,
    ...change,
  };
}

/** The start of the next turn. */
export function startOf(world: World, change: Partial<CommandOf<'start'>> = {}, device: 0 | 1 = 0): CommandOf<'start'> {
  const { bot, thread, roots, workers, devices } = world;
  const next = nextTurn(thread);
  if (!next) throw new Refused('nothing_to_start');
  return {
    kind: 'start',
    bot,
    thread,
    root: found(roots, next.root),
    turn: next.turn,
    run: runId(`r${world.runs}`),
    setup: setup('1'),
    replaces: null,
    room: { workers, device: devices[device], deviceLimit: 16, homeTaken: false },
    limits: DEFAULT_LIMITS,
    ...change,
  };
}

/** The end of the run that works. */
export function endOf(world: World, report: RunReport): CommandOf<'end'> {
  const { bot, thread, turns, roots, workers, devices } = world;
  const { run, turn, root, device } = runningIn(world);
  return {
    kind: 'end',
    bot,
    thread,
    root: found(roots, root),
    workers,
    device: devices[device === DEVICES[0] ? 0 : 1],
    run,
    turn: found(turns, turn),
    owner: OWNER,
    rules: Object.values(world.rules),
    reach: NO_REACH,
    report,
  };
}

/** Something happens to a card. The turn `new` tells the Bot. */
export function onCard(world: World, card: CardId, step: OnCard): CommandOf<'card'> {
  return { kind: 'card', bot: world.bot, thread: world.thread, card: found(world.cards, card), new: newTurnIn(world), step };
}

export function onQuestion(world: World, question: QuestionId, step: OnQuestion): CommandOf<'question'> {
  return { kind: 'question', bot: world.bot, thread: world.thread, question: found(world.questions, question), new: newTurnIn(world), step };
}

/** What a turn leaves that asks this. */
export function succeededWith(asks: readonly NewAsk[]): Outcome {
  return { kind: 'succeeded', note: null, asks, deeds: [] };
}

export function ended(
  outcome: Outcome, rest: { readonly session?: string | null; readonly used?: Usage | null; readonly memoryChanged?: readonly string[] } = {},
): RunReport {
  return { kind: 'ended', outcome, session: null, used: null, memoryChanged: [], ...rest };
}

/** The name of the next turn, or of one that comes `place` turns later. */
export function newTurnIn({ turns }: Pick<World, 'turns'>, place = 0): TurnId {
  return turnId(`t${Object.keys(turns).length + place}`);
}

/** Of the results that the main thread has not heard of. */
function rootsOf({ thread, roots }: World): readonly Root[] {
  return untoldRoots(thread).map(id => found(roots, id));
}

function runningIn({ thread }: World): { readonly run: RunId; readonly turn: TurnId; readonly root: TurnId; readonly device: string } {
  if (!thread.running) throw new Error('nothing runs');
  return thread.running;
}
