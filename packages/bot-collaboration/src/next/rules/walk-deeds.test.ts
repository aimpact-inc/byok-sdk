/**
 * Goes through every state that a few turns of a Bot can reach when they open threads, hand out work and go on by
 * themselves. Nothing gets more authority or another budget on the way, and the main thread hears of each result once.
 * The rows are frozen, so a rule that changes its arguments fails too.
 */
import assert from 'node:assert/strict';
import { canonical } from '@byok-sdk/kernel';
import { expect, it } from 'vitest';
import {
  type BotWorld, MAIN, NOTHING_LEFT, afterIn, endIn, eventFor, forwardsTo, goesOnIn, newBotWorld, opens, playedIn, reportOf, retargets, runIn, sayTo,
  stepIn, writesTo,
} from '../__tests__/support/bot-world.js';
import { answerTo, freeze, numberOf, walk } from '../__tests__/support/walk.js';
import { NOW, found, newTurnIn, rowsIn } from '../__tests__/support/world.js';
import { type TurnId, threadId } from '../ids.js';
import {
  type Authority, type Command, type CommandOf, DEFAULT_LIMITS, type Decision, type Deed, REPORT_MS, Refused, type Root, type Thread, type Turn, isActive,
  isMain, isOpen, movedAt, nextTurn, queueOf,
} from './index.js';

const WEIGHT: Readonly<Record<Authority, number>> = { outside: 0, bot: 1, owner: 2 };

/** What a walk is about. All steps together have too many orders. */
interface Bounds {
  readonly turns: number;
  readonly steps: readonly StepKind[];
  /** What a turn that ends does by itself. */
  readonly deeds: (world: BotWorld) => readonly (readonly Deed[])[];
  /** A run costs one token, and each root may use this many. `null`: runs cost nothing. */
  readonly tokens: number | null;
  /** Threads of the Bot with work that the walk does not show. */
  readonly beside: number;
}

type StepKind =
  /** The owner writes, or something happens that he or somebody else caused. */
  | 'say' | 'event'
  | 'run' | 'end' | 'report' | 'close' | 'block' | 'cancel'
  /** The next turn starts, but its root has no budget. */
  | 'exhausted'
  /** The owner stops the Bot, or lets it work again. */
  | 'stop' | 'resume';

interface State {
  readonly world: BotWorld;
  /** Results that the main thread has to hear of, and that no turn has told it. */
  readonly owed: readonly TurnId[];
  /** How many runs of each root ended. */
  readonly runs: Readonly<Record<string, number>>;
}

interface Step {
  readonly command: Command;
  readonly now: number;
}

const EVERYTHING: readonly StepKind[] = ['say', 'event', 'run', 'end', 'report', 'close', 'block', 'cancel', 'exhausted', 'stop'];

it.each<[string, () => BotWorld, Partial<Bounds>, readonly string[]]>([
  ['a Bot', newBotWorld, { turns: 3 }, [
    'bot_stopped', 'from_outside', 'main_thread', 'no_message', 'only_main', 'thread_closed', 'turn_stopped',
  ]],
  ['a Bot that only observes', observing, { turns: 3, steps: ['say', 'event', 'run', 'end', 'close'] }, [
    'from_outside', 'main_thread', 'no_message', 'only_main', 'only_observes', 'thread_closed',
  ]],
  // Two threads end their work for one root, and the first result is told already or not.
  ['news', newBotWorld, { turns: 4, steps: ['say', 'run', 'end', 'report', 'stop', 'resume'], deeds: twoThreads }, [
    'bot_stopped', 'main_thread', 'only_main',
  ]],
  ['a thread with more work', newBotWorld, { turns: 4, steps: ['event', 'run', 'end', 'report', 'cancel', 'close', 'block'], deeds: oneBusyThread }, [
    'from_outside', 'only_main', 'thread_closed', 'turn_stopped',
  ]],
  ['a small budget', newBotWorld, { turns: 5, steps: ['event', 'run', 'end', 'report'], deeds: twoThreads, tokens: 2 }, [
    'budget_exhausted', 'from_outside', 'main_thread', 'only_main',
  ]],
  ['a root near its limits', nearLimits, { turns: 7, steps: ['run', 'end', 'report'], deeds: asOftenAsPossible }, [
    'limit_reached', 'main_thread', 'only_main',
  ]],
  ['a Bot with many threads', newBotWorld, { turns: 5, steps: ['event', 'run', 'end'], deeds: asOftenAsPossible, beside: 14 }, [
    'from_outside', 'main_thread', 'only_main', 'too_many_threads',
  ]],
])('keeps the authority, the budget and the news of work in every state of %s', (_, world, bounds, denied) => {
  const all: Bounds = { turns: 0, steps: EVERYTHING, deeds: everyDeed, tokens: null, beside: 0, ...bounds };
  expect(deniedFrom(world(), all)).toEqual([...denied].sort());
});

function observing(): BotWorld {
  return playedIn(newBotWorld(), [({ bot }) => ({ kind: 'set_mode', bot, mode: 'observe' })]);
}

/** Work of the owner that opened two threads, sent six messages and went on fourteen times before. */
function nearLimits(): BotWorld {
  const world = playedIn(newBotWorld(), [before => sayTo(before, MAIN), before => runIn(before, MAIN)]);
  const continued = [['of t1', 3], ['a', 4], ['b', 4], ['c', 3]] as const;
  const roots = Object.values(world.roots).map((root): [string, Root] => [
    root.id, { ...root, opened: 2, messages: 6, continued: continued.map(([id, times]) => ({ thread: threadId(id), times })) },
  ]);
  return { ...world, roots: Object.fromEntries(roots) };
}

/** The main thread opens two threads, and the others go on once or not. */
function twoThreads(world: BotWorld): readonly (readonly Deed[])[] {
  return [[], [goesOnIn(world)], [opens(world), opens(world, 1)]];
}

/** The main thread opens a thread and gives it more work at once. */
function oneBusyThread(world: BotWorld): readonly (readonly Deed[])[] {
  const thread = threadId(`of ${newTurnIn(world)}`);
  return [[], [opens(world), writesTo(world, thread, 1), writesTo(world, thread, 2)]];
}

function asOftenAsPossible(world: BotWorld): readonly (readonly Deed[])[] {
  const others = Object.values(world.threads).filter(thread => !isMain(thread)).slice(0, 1);
  return [
    [], [goesOnIn(world)], [0, 1, 2].map(place => opens(world, place)), ...others.map(({ id }) => [0, 1, 2].map(place => writesTo(world, id, place))),
  ];
}

/** Every thread tries everything. */
function everyDeed(world: BotWorld): readonly (readonly Deed[])[] {
  const others = Object.values(world.threads).flatMap(({ id }) => [
    [writesTo(world, id), retargets(id)],
    [forwardsTo(world, id), forwardsTo(world, id, 1)],
  ]);
  return [[], [goesOnIn(world)], [opens(world)], [opens(world), opens(world, 1)], ...others];
}

/** Why the rules refused deeds on the way. */
function deniedFrom(world: BotWorld, bounds: Bounds): readonly string[] {
  const denied = new Set<string>();
  const before = Object.fromEntries(Object.values(world.roots).map(root => [root.id, countsOf(root)]));
  const first: State = { world: freeze(world), owed: [], runs: {} };
  walk(first, keyOf, state => {
    checkState(state, before);
    const next = stepsFrom(state, bounds).flatMap(step => afterEach(state, step, bounds));
    for (const { world: { ends } } of next) for (const { refused } of Object.values(ends)) for (const { why } of refused) denied.add(why);
    const isWithin = ({ world: { turns } }: State) => Object.keys(turns).length <= bounds.turns;
    for (const beyond of next) if (!isWithin(beyond)) checkState(beyond, before);
    return next.filter(isWithin);
  });
  return [...denied].sort();
}

/** Of the ends of turns only the names matter here. */
function keyOf({ world: { bot, threads, turns, ends, roots }, owed, runs }: State): string {
  const rows = [bot, ...[threads, turns, roots].flatMap(Object.values)];
  return canonical([rows.map(numberOf), Object.keys(ends), owed, runs]);
}

/** Everything that can happen now. */
function stepsFrom({ world }: State, bounds: Bounds): readonly Step[] {
  const { bot, threads, roots } = world;
  // The owner takes a moment to let a stopped Bot work again.
  const now = bot.stoppedAt === null ? NOW : bot.stoppedAt + 1;
  const steps: (readonly [StepKind, number, () => Command])[] = [
    ['event', now, () => eventFor(world, 'owner')],
    ['event', now, () => eventFor(world, 'outside')],
    ['resume', now, () => ({ kind: 'set_standing', bot, standing: 'active' })],
  ];
  // Each stop is later than the one before, so a walk with more of them has no end.
  if (bot.stoppedAt === null) {
    steps.push(['stop', Math.max(...Object.values(threads).map(movedAt)), () => ({ kind: 'set_standing', bot, standing: 'suspended' })]);
  }
  const limits = bounds.tokens === null ? DEFAULT_LIMITS : { ms: null, tokens: bounds.tokens };
  for (const root of Object.values(roots)) steps.push(['report', now + REPORT_MS, () => reportOf(world, root, limits)]);
  for (const thread of Object.values(threads)) {
    const { id, running } = thread;
    steps.push(['say', now, () => sayTo(world, id)], ['close', now, () => stepIn(world, id, { kind: 'close' })]);
    if (nextTurn(thread)) {
      steps.push(['run', now, () => runIn(world, id, limits)]);
      if (!isMain(thread)) {
        steps.push(['block', now, () => stepIn(world, id, { kind: 'block' })], ['exhausted', now, () => runIn(world, id, NOTHING_LEFT)]);
      }
    }
    const open = [...queueOf(thread), ...(running ? [running] : [])];
    if (!isMain(thread)) for (const { turn } of open) steps.push(['cancel', now, () => stepIn(world, id, { kind: 'cancel', turn })]);
    if (!running) continue;
    const { beside } = bounds;
    const used = bounds.tokens === null ? null : { ms: null, tokens: 1 };
    if (running.cancelling) steps.push(['cancel', now, () => endIn(world, id, { kind: 'cancelled' }, { limits, beside, used })]);
    for (const deeds of bounds.deeds(world)) steps.push(['end', now, () => endIn(world, id, deeds, { limits, beside, used })]);
  }
  return steps.filter(([kind]) => bounds.steps.includes(kind)).map(([, at, command]) => ({ command: command(), now: at }));
}

/** The state after the step, or none when the rules refuse it or have nothing to change. */
function afterEach(state: State, { command, now }: Step, bounds: Bounds): readonly State[] {
  const decision = answerTo(command, now);
  return decision instanceof Refused || decision.kind === 'unchanged' ? [] : [afterStep(state, command, decision, bounds)];
}

/** The state after the commit. It fails when a row or an effect contradicts what came before. */
function afterStep(state: State, command: Command, decision: Decision, bounds: Bounds): State {
  const { world: before, runs } = state;
  const world = afterIn(before, decision);
  const deeds = command.kind === 'end' && command.report.kind === 'ended' && command.report.outcome.kind === 'succeeded' ? command.report.outcome.deeds : [];
  const longest = Math.max(...Object.values(before.threads).map(thread => queueOf(thread).length));
  assert.ok(decision.kind === 'commit' && decision.rows.length <= longest + 2 * deeds.length + 5);
  // A commit holds one version of each row.
  const names = decision.rows.map(({ kind, row }) => [kind, 'id' in row ? row.id : 'of' in row ? canonical(row.of) : 'turn' in row ? row.turn : '']);
  assert.equal(new Set(names.map(name => name.join(' '))).size, names.length, command.kind);

  for (const { turn } of rowsIn(decision, 'turn_end')) assert.ok(!before.ends[turn], 'a turn ended twice');
  for (const turn of rowsIn(decision, 'turn')) {
    assert.ok(!before.turns[turn.id] || command.kind === 'report');
    if (turn.source.kind === 'bot' || turn.source.kind === 'forward') checkHandedOn(before, command, turn);
  }
  const spent = command.kind === 'end' ? { ...runs, [command.root.id]: (runs[command.root.id] ?? 0) + 1 } : runs;
  if (bounds.tokens !== null) checkBudget(command, decision, spent, bounds.tokens);
  for (const effect of decision.effects) if (effect.kind === 'start_run') checkStart(before, command);
  if (command.kind === 'end') checkRoom(before, world, bounds.beside);
  for (const { id, reports } of rowsIn(decision, 'root')) {
    const isToldNow = reports?.turns.some(turn => !before.roots[id]?.reports?.turns.includes(turn));
    if (isToldNow && 'thread' in command) assert.ok(!goesOn(found(world.threads, command.thread.id), id), 'the main thread hears of work that goes on');
  }
  return { world, owed: owedAfter(state, command, decision), runs: bounds.tokens === null ? runs : spent };
}

/** What a turn hands on to another one. */
function checkHandedOn({ bot, threads, turns }: BotWorld, command: Command, made: Turn): void {
  assert.ok(command.kind === 'end' && (made.source.kind === 'bot' || made.source.kind === 'forward'));
  const by = found(turns, made.source.kind === 'bot' ? made.source.turn : made.source.quote.turn);
  assert.deepEqual([by.id, by.thread, by.root], [command.turn.id, command.thread.id, made.root]);
  if (made.source.kind === 'forward') {
    assert.equal(by.source.kind, 'owner');
    assert.equal(made.source.quote.authority, made.authority);
  }
  assert.ok(WEIGHT[made.authority] <= WEIGHT[by.authority], 'work weighs more than what caused it');
  assert.notEqual(by.authority, 'outside', 'other people give no work');
  const { running } = command.thread;
  assert.ok(running && !running.cancelling && isAfterStop(bot, running.since), 'work goes on after a stop');
  // Only the main thread gives work to others, and nobody gives work to it.
  assert.equal(isMain(command.thread), made.thread !== command.thread.id);
  assert.notEqual(made.thread, MAIN);
  const target = threads[made.thread];
  assert.ok(!target || isOpen(target), 'a closed thread gets work');
  if (!target) assert.ok(bot.mode === 'auto' || by.source.kind === 'owner', 'a Bot that only observes opened a thread by itself');
}

/** The Bot works, and did not stop since. */
function isAfterStop({ standing, stoppedAt }: BotWorld['bot'], since: number): boolean {
  return standing === 'active' && since > (stoppedAt ?? 0);
}

/** `runs` counts those of each root that have ended, with the one that ends now. */
function checkBudget(command: Command, decision: Decision, runs: Readonly<Record<string, number>>, tokens: number): void {
  const isSpent = (root: TurnId) => (runs[root] ?? 0) >= tokens;
  for (const root of rowsIn(decision, 'root')) assert.equal(root.spent.tokens, runs[root.id] ?? 0);
  const starts = decision.kind === 'commit' && decision.effects.some(effect => effect.kind === 'start_run');
  if (command.kind === 'start') assert.ok(!starts || !isSpent(command.root.id), 'a run without budget started');
  // What the owner says has a budget of its own.
  for (const turn of rowsIn(decision, 'turn')) assert.ok(turn.root === turn.id || !isSpent(turn.root), 'work without budget');
}

function checkStart({ bot }: BotWorld, command: Command): void {
  assert.ok(command.kind === 'start' && isOpen(command.thread) && !command.thread.running);
  assert.ok(isAfterStop(bot, nextTurn(command.thread)?.since ?? 0), 'work from before a stop started');
}

/** A Bot opens no more threads when it has enough with work. */
function checkRoom(before: BotWorld, { threads }: BotWorld, beside: number): void {
  const opened = Object.keys(threads).length > Object.keys(before.threads).length;
  if (opened) assert.ok(beside + Object.values(threads).filter(isActive).length <= 16, 'too many threads have work');
}

/** The results that the main thread still has to hear of. */
function owedAfter({ world, owed }: State, command: Command, decision: Decision): readonly TurnId[] {
  const { bot, turns } = world;
  // What came before a stop is not told any more.
  if (command.kind === 'set_standing') return command.standing === 'active' ? owed : [];
  if (command.kind === 'report') {
    const news = rowsIn(decision, 'turn').flatMap(({ id, source }) => {
      assert.ok(source.kind === 'reports');
      const before = turns[id]?.source;
      return source.of.filter(turn => before?.kind !== 'reports' || !before.of.includes(turn));
    });
    for (const turn of news) assert.ok(owed.includes(turn), `${turn} is told again, or is no news`);
    return owed.filter(turn => !news.includes(turn));
  }
  if (command.kind !== 'end') return owed;
  // The owner did not stop it, did not say it to the thread himself, and the thread is open.
  const { thread, turn } = command;
  const { running } = thread;
  const isOfMain = found(turns, turn.root).thread === MAIN;
  const isNews = running !== null && !running.cancelling && isAfterStop(bot, running.since) && isOfMain && !isMain(thread) && isOpen(thread);
  return isNews ? [...owed, turn.id] : owed;
}

function checkState({ world, owed }: State, before: Readonly<Record<string, Counts>>): void {
  const { threads, turns, ends, roots } = world;
  const works = Object.values(threads).flatMap(thread => [...queueOf(thread), ...(thread.running ? [thread.running] : [])]);
  assert.deepEqual([...works.map(({ turn }) => turn), ...Object.keys(ends)].sort(), Object.keys(turns).sort(), 'each turn waits, runs or has ended');
  for (const root of Object.values(roots)) {
    checkCounts(root, Object.values(turns).filter(turn => turn.root === root.id), before[root.id]);
    checkReports(world, root);
  }
  for (const id of owed) checkOwed(world, id);
}

/** The main thread hears of every result as soon as its thread has nothing more to do for the same root. */
function checkOwed({ bot, threads, turns, roots }: BotWorld, id: TurnId): void {
  const { root, thread: of } = found(turns, id);
  const { reports } = found(roots, root);
  if (reports?.turns.includes(id)) return assert.ok(isAfterStop(bot, reports.since) || bot.standing !== 'active');
  const thread = found(threads, of);
  assert.ok(thread.untold.some(({ turn }) => turn === id) && goesOn(thread, root), `the main thread does not hear of ${id}`);
}

/** The thread works for the root, and nothing of that waits for the owner. */
function goesOn(thread: Thread, root: TurnId): boolean {
  const waiting = queueOf(thread).filter(queued => queued.root === root);
  return isOpen(thread) && (thread.running?.root === root || waiting.length > 0) && waiting.every(({ block }) => !block);
}

interface Counts {
  readonly opened: number;
  readonly messages: number;
  readonly continued: Readonly<Record<string, number>>;
}

function countsOf({ opened, messages, continued }: Root): Counts {
  return { opened, messages, continued: Object.fromEntries(continued.map(({ thread, times }) => [thread, times])) };
}

/** The root counted what its work did, and that stays below the limits. */
function checkCounts(root: Root, turns: readonly Turn[], before: Counts = { opened: 0, messages: 0, continued: {} }): void {
  let { opened, messages } = before;
  const continued: Record<string, number> = { ...before.continued };
  for (const { source, thread, ordinal } of turns) {
    if (source.kind !== 'bot') continue;
    if (thread === source.thread) continued[thread] = (continued[thread] ?? 0) + 1;
    else if (ordinal === 1) opened += 1;
    else messages += 1;
  }
  assert.deepEqual(countsOf(root), { opened, messages, continued });
  const times = Object.values(continued);
  assert.ok(opened <= 4 && messages <= 8 && Math.max(0, ...times) <= 4 && times.reduce((sum, each) => sum + each, 0) <= 16, 'more than a root may do');
}

/** The main thread hears about each turn once, with no more authority than the turn had. */
function checkReports({ threads, turns, ends }: BotWorld, root: Root): void {
  const main = found(threads, MAIN);
  const told: TurnId[] = [];
  const check = (of: readonly TurnId[], authority: Authority) => {
    const lowest = Math.min(...of.map(id => WEIGHT[found(turns, id).authority]));
    assert.equal(WEIGHT[authority], lowest);
    told.push(...of);
  };
  let waiting = 0;
  for (const turn of Object.values(turns)) {
    if (turn.source.kind !== 'reports' || turn.root !== root.id) continue;
    assert.equal(turn.thread, MAIN);
    if (queueOf(main).some(queued => queued.turn === turn.id)) waiting += 1;
    check(turn.source.of, turn.authority);
  }
  if (root.reports) check(root.reports.turns, root.reports.authority);
  assert.ok(waiting <= 1, 'two turns wait to tell about one root');
  for (const id of told) {
    const turn = found(turns, id);
    assert.ok(ends[id] && turn.thread !== MAIN && turn.root === root.id);
  }
  assert.equal(new Set(told).size, told.length, 'a result is told twice');
}
