/**
 * Goes from an empty thread through every order of a few steps. Each state and each step has to keep the rules, whatever
 * came before. The rows are frozen, so a rule that changes its arguments fails too.
 */
import assert from 'node:assert/strict';
import { canonical, runId } from '@byok-sdk/kernel';
import { expect, it } from 'vitest';
import { DEVICES, NOW, NO_REACH, OWNER, type Step, type World, after, commandOf, ended, found, newWorld } from '../__tests__/support/world.js';
import type { TurnId } from '../ids.js';
import {
  AUTO_CLOSE_MS, type Decision, type Effect, type Ending, type Queued, REVIEW_AFTER_MS, Refused, type Row, type Running, type Slots, decide, isDream,
  isMain, isOpen, joinableTurn, nextTurn, queueOf, remembers, spentBy, threadStatus,
} from './index.js';

/** A third message to the thread shows nothing new. */
const MAX_MESSAGES = 2;

/** What a walk is about. All steps together have too many orders. */
interface Bounds {
  readonly turns: number;
  readonly runs: number;
  readonly devices: 1 | 2;
  readonly steps: readonly Step['kind'][];
}

interface State {
  readonly world: World;
  readonly messages: number;
  /** What the devices keep, as `device session`. */
  readonly sessions: readonly string[];
  /** The turns from before the last clear, and all sessions of that time. */
  readonly forgotten: readonly string[];
}

const RUNS = ['start', 'claimed', 'declined', 'succeed', 'fail', 'stopped', 'cancel'] as const;
const EVERY_STATUS = ['idle', 'needs_you', 'ready_for_review', 'resolved', 'waiting', 'working'];

it.each<[string, 'main' | 'owner' | 'routine', Bounds, readonly string[]]>([
  // Three runs reach a session that is lost after it was resumed.
  ['a few runs', 'owner', { turns: 2, runs: 3, devices: 2, steps: ['send', ...RUNS, 'close', 'reopen'] }, EVERY_STATUS],
  // Three turns reach every order in the queue.
  [
    'a queue', 'owner', { turns: 3, runs: 1, devices: 1, steps: ['send', 'trigger', 'block', 'start', 'declined', 'stopped', 'cancel'] },
    ['idle', 'needs_you', 'waiting', 'working'],
  ],
  [
    'a Bot that stops', 'owner',
    { turns: 2, runs: 2, devices: 1, steps: ['send', 'trigger', 'standing', 'withdraw', 'start', 'claimed', 'declined', 'stopped'] },
    ['idle', 'needs_you', 'waiting', 'working'],
  ],
  ['a routine', 'routine', { turns: 3, runs: 2, devices: 1, steps: ['send', 'trigger', 'start', 'declined', 'succeed', 'close', 'reopen'] }, EVERY_STATUS],
  [
    'a context that the owner clears', 'main', { turns: 2, runs: 2, devices: 1, steps: ['send', 'clear', ...RUNS] },
    ['idle', 'needs_you', 'waiting', 'working'],
  ],
  [
    'a dream', 'main', { turns: 3, runs: 2, devices: 1, steps: ['send', 'dream', 'start', 'claimed', 'declined', 'succeed', 'stopped'] },
    ['idle', 'needs_you', 'waiting', 'working'],
  ],
  [
    'a result', 'owner',
    { turns: 2, runs: 2, devices: 1, steps: ['send', 'start', 'succeed', 'fail', 'view', 'review', 'close', 'close_idle', 'reopen'] }, EVERY_STATUS,
  ],
])('keeps the rules in every state of %s', (_, kind, bounds, statuses) => {
  expect(walk(newWorld(kind), bounds)).toEqual(statuses);
});

function walk(world: World, bounds: Bounds): readonly string[] {
  const first: State = { world: freeze(world), messages: 0, sessions: [], forgotten: [] };
  const seen = new Set([keyOf(first)]);
  const open = [first];
  const statuses = new Set<string>();
  for (let state = open.pop(); state; state = open.pop()) {
    checkState(state);
    statuses.add(threadStatus(state.world.thread).kind);
    for (const [now, step] of stepsFrom(state, bounds)) {
      const decision = tried(state.world, step, now);
      if (step.kind === 'cancel') checkCancel(state.world, step.turn, decision);
      if (!decision) continue;
      const next = afterStep(state, step, freeze(decision));
      if (settles(step)) assert.notEqual(tried(next.world, step, now)?.kind, 'commit', step.kind);
      const key = keyOf(next);
      if (!seen.has(key)) open.push(next);
      seen.add(key);
    }
  }
  return [...statuses].sort();
}

const keys = new WeakMap<object, string>();

/** The same text for equal states. Most states share most of their rows, so each row is written once. */
function keyOf({ world, messages, sessions, forgotten }: State): string {
  const rows = [world.bot, world.thread, world.workers, ...world.devices, ...[world.turns, world.ends, world.roots].flatMap(Object.values)];
  const texts = rows.map((row: object) => {
    const text = keys.get(row) ?? canonical(row);
    keys.set(row, text);
    return text;
  });
  return canonical([...texts, world.runs, messages, sessions, forgotten]);
}

/** `null` when the rules refuse the step. */
function tried(world: World, step: Step, now: number): Decision | null {
  try {
    return decide(commandOf(world, step, now), now);
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

/** Everything that can happen now, with the time at which it happens. */
function stepsFrom({ world, messages }: State, bounds: Bounds): readonly (readonly [number, Step])[] {
  const { bot, thread } = world;
  // The owner takes a moment to let a stopped Bot work again.
  const now = bot.stoppedAt === null ? NOW : NOW + 1;
  const turns = Object.values(world.turns).map(({ id }) => id);
  const steps: Step[] = [
    { kind: 'standing', standing: 'active' }, { kind: 'clear' }, { kind: 'close' }, { kind: 'reopen' }, { kind: 'block' }, { kind: 'withdraw' },
    ...turns.map((turn): Step => ({ kind: 'cancel', turn })),
    ...turns.map((turn): Step => ({ kind: 'view', turn })),
  ];
  // One pause shows what stays behind.
  if (bot.stoppedAt === null) steps.push({ kind: 'standing', standing: 'suspended' }, { kind: 'standing', standing: 'archived' });
  if (turns.length < bounds.turns) {
    steps.push({ kind: 'trigger' });
    if (isMain(thread)) steps.push({ kind: 'dream' });
    if (messages < MAX_MESSAGES) steps.push({ kind: 'send', joins: false }, { kind: 'send', joins: true });
  }
  if (world.runs < bounds.runs) {
    steps.push({ kind: 'start', opening: '1', device: 0 });
    if (bounds.devices === 2) steps.push({ kind: 'start', opening: '1', device: 1 });
    if (isMain(thread)) steps.push({ kind: 'start', opening: 'no session', device: 0 });
  }
  if (thread.running) {
    steps.push(
      { kind: 'claimed' }, { kind: 'declined', lost: true }, { kind: 'declined', lost: false }, { kind: 'succeed', session: true },
      { kind: 'succeed', session: false }, { kind: 'fail' }, { kind: 'stopped' },
    );
  }
  const { last } = thread;
  const reviews = last ? (['close', 'park', 'later', 'resume'] as const).map((choice): Step => ({ kind: 'review', turn: last.turn, choice })) : [];
  const timed: readonly (readonly [number, Step])[] = [
    ...steps.map(step => [now, step] as const),
    [now + AUTO_CLOSE_MS, { kind: 'close_idle' }],
    ...reviews.map(step => [now + REVIEW_AFTER_MS, step] as const),
  ];
  return timed.filter(([, { kind }]) => bounds.steps.includes(kind));
}

/** Whether a repeated step finds nothing to do. The others create something each time. */
function settles({ kind }: Step): boolean {
  return ['standing', 'withdraw', 'claimed', 'cancel', 'clear', 'close', 'reopen', 'view'].includes(kind);
}

/** Whether a step can end turns that never ran. */
function endsWaiting(step: Step): boolean {
  if (step.kind === 'review') return step.choice === 'close';
  return ['withdraw', 'trigger', 'dream', 'start', 'cancel', 'close', 'close_idle'].includes(step.kind);
}

function endsRun({ kind }: Step): boolean {
  return ['succeed', 'fail', 'stopped', 'declined'].includes(kind);
}

function isStopped({ bot }: World, since: number): boolean {
  return bot.stoppedAt !== null && since <= bot.stoppedAt;
}

/** The state after the commit. It fails when a row or an effect contradicts an earlier one. */
function afterStep(state: State, step: Step, decision: Decision): State {
  if (decision.kind === 'unchanged') return state;
  const { world: before } = state;
  const world = after(before, decision);
  const { running } = before.thread;
  // The version of the row of the thread orders all commands of the thread.
  if (step.kind !== 'standing') assert.ok(decision.rows.some(row => row.kind === 'thread'), step.kind);
  if (['send', 'trigger', 'dream'].includes(step.kind)) assert.equal(before.bot.standing, 'active');
  for (const row of decision.rows) checkRow(before, step, row);
  if (endsRun(step)) checkEnd(before, step, world);
  // What never ran has no result, so it hides none.
  else assert.deepEqual(resultOf(world), resultOf(before), step.kind);

  const sessions = new Set(state.sessions);
  if (running && (step.kind === 'fail' || (step.kind === 'succeed' && step.session))) sessions.add(`${running.device} s${before.runs}`);
  for (const effect of decision.effects) checkEffect(state, step, effect, sessions);
  return {
    world,
    messages: state.messages + (step.kind === 'send' ? 1 : 0),
    sessions: [...sessions].sort(),
    forgotten: forgottenAfter(state, step, world),
  };
}

function forgottenAfter({ world: before, sessions, forgotten }: State, step: Step, { thread }: World): readonly string[] {
  const { running } = before.thread;
  if (step.kind === 'clear') {
    const waiting = queueOf(before.thread).map(({ turn }) => turn);
    const turns = Object.values(before.turns).map(({ id }) => id).filter(id => !waiting.includes(id));
    return [...turns, ...sessions.map(session => session.split(' ')[1] ?? ''), ...(running ? [`s${before.runs}`] : [])];
  }
  // A turn that comes back starts in the context of now.
  const comesBack = step.kind === 'declined' && queueOf(thread).some(({ turn }) => turn === running?.turn);
  return comesBack ? forgotten.filter(id => id !== running?.turn) : forgotten;
}

function resultOf({ thread }: World): readonly [TurnId, Ending] | null {
  return thread.last && [thread.last.turn, thread.last.ending];
}

function checkRow(before: World, step: Step, row: Row): void {
  const { thread, ends } = before;
  if (row.kind === 'turn') {
    const joined = queueOf(thread).find(({ turn }) => turn === row.row.id);
    assert.ok(!joined || !isStopped(before, joined.since), 'a message joined a turn that a stop ends');
    assert.ok(!ends[row.row.id]);
  }
  if (row.kind === 'turn_end') {
    const { turn, claimed } = row.row;
    assert.ok(endsRun(step) || endsWaiting(step), step.kind);
    assert.ok(!ends[turn], 'a turn ended twice');
    assert.equal(claimed, thread.running?.turn === turn && thread.running.claimedAt !== null);
  }
}

function checkEffect({ world, forgotten }: State, step: Step, effect: Effect, sessions: Set<string>): void {
  const { bot, thread } = world;
  const { running } = thread;
  switch (effect.kind) {
    case 'start_run':
      assert.ok(!running && bot.standing === 'active');
      assert.ok(!isStopped(world, nextTurn(thread)?.since ?? 0), 'work from before a stop started');
      if (effect.session.kind === 'resume') assert.ok(!forgotten.includes(effect.session.session), 'a session from before the clear');
      return;
    case 'cancel_run':
      assert.ok(running?.run === effect.run && !running.cancelling);
      if (step.kind === 'send') assert.ok(running.isDream && running.claimedAt === null, 'a message stopped the work of a device');
      return;
    case 'withdraw_work': return assert.equal(step.kind, 'standing');
    case 'release': return assert.ok(sessions.delete(`${effect.device} ${effect.session}`), `${step.kind} released ${effect.session} again`);
    // The time of this run does not count, because it reports none.
    case 'retry_blocked': return assert.ok(running?.root === effect.root && running.claimedAt !== null);
    case 'stop_action': return assert.fail('there is no action');
  }
}

/** The thread shows the turn that ended, as something that the owner has not seen, or the turn waits once more. */
function checkEnd(before: World, step: Step, { thread, ends }: World): void {
  const { running, last, quietSince } = before.thread;
  assert.ok(running);
  const end = ends[running.turn];
  const returns = step.kind === 'declined' && isOpen(before.thread) && running.tries === 0 && !running.cancelling && !isStopped(before, running.since);
  if (!end) {
    assert.ok(returns);
    const back = queueOf(thread).find(({ lane }) => lane === running.lane);
    assert.deepEqual([back?.turn, back?.tries], [running.turn, 1]);
  } else if (returns) {
    const isNewer = ({ root, turn, isDream: dreams }: Queued) => running.isDream ? dreams : root === turn;
    assert.equal(end.ending.kind, 'superseded');
    assert.ok((running.isDream || thread.origin.kind === 'routine') && queueOf(thread).some(isNewer));
  } else if (running.isDream) {
    assert.deepEqual([thread.last, thread.quietSince], [last, quietSince]);
  } else {
    const reset = running.session.kind === 'fresh' ? running.session.reset : null;
    assert.deepEqual(thread.last, { turn: running.turn, at: end.at, ending: end.ending, next: null, seen: false, reset, memoryChanged: [] });
  }
}

function checkCancel({ thread, ends }: World, turn: TurnId, decision: Decision | null): void {
  assert.ok(decision?.reply.kind === 'cancel');
  const { result } = decision.reply;
  assert.equal(result.turnId, turn);
  const end = ends[turn];
  if (end) {
    const conclusion = end.ending.kind === 'failed' ? end.ending.failure.kind : end.ending.kind;
    assert.deepEqual(result, { turnId: turn, result: 'already_settled', conclusion });
  } else {
    assert.equal(result.result, thread.running?.turn === turn && thread.running.cancelling ? 'cancel_pending' : 'cancelled');
  }
  assert.equal(decision.kind, result.result === 'cancelled' ? 'commit' : 'unchanged');
}

function checkState({ world, sessions, forgotten }: State): void {
  const { bot, thread, turns, ends, roots } = world;
  const { running } = thread;
  const queue = queueOf(thread);
  const lanes = queue.map(({ lane }) => lane);
  assert.ok(lanes.lastIndexOf('foreground') < (lanes.includes('background') ? lanes.indexOf('background') : lanes.length), 'the owner goes first');
  assert.deepEqual(
    [...queue.map(({ turn }) => turn), ...(running ? [running.turn] : []), ...Object.keys(ends)].sort(), Object.keys(turns).sort(),
    'each turn waits, runs or has ended',
  );
  // A dream is no part of the conversation.
  for (const turn of Object.values(turns)) if (!isDream(turn)) assert.equal(remembers(thread, turn.id, turn.ordinal), !forgotten.includes(turn.id));
  for (const root of Object.values(roots)) {
    const works = running?.root === root.id && running.claimedAt !== null ? NOW + 2 - running.claimedAt : 0;
    assert.equal(spentBy(root, NOW + 2).ms, works, 'a run counts from the time when a device took it');
  }
  checkSlotsOf(world);
  checkSession(world, sessions);
  checkLateRun(world);
  if (running) assert.equal(running.isDream, isDream(found(turns, running.turn)));

  if (thread.origin.kind === 'routine') assert.ok(lanes.filter(lane => lane === 'background').length <= 1, 'only the newest occurrence waits');
  assert.ok(queue.filter(queued => queued.isDream).length <= 1, 'only the newest dream waits');
  assert.ok(!queue.some(({ block, joinsUntil }) => block && joinsUntil !== null), 'a turn that waits for the owner takes no messages');
  const joinable = joinableTurn(thread, bot.stoppedAt === null ? NOW : NOW + 1);
  if (joinable !== null) assert.ok(running || queue.some(({ turn, block }) => !block && turn !== joinable), 'messages join only a turn that has to wait');
}

/** A thread holds its slots exactly as long as it runs. */
function checkSlotsOf({ thread, workers, devices }: World): void {
  const kind = isMain(thread) ? 'main' : 'thread';
  const holds = ({ holders }: Slots) => holders.some(holder => holder.kind === kind && holder.thread === thread.id);
  assert.deepEqual(devices.map(holds), DEVICES.map(device => thread.running?.device === device));
  assert.equal(holds(workers), thread.running !== null && !isMain(thread));
}

/** Each session that a device keeps has one holder, so it is released once. */
function checkSession({ thread: { state, running } }: World, sessions: readonly string[]): void {
  const idle = state.kind === 'open' && state.session.kind === 'idle' ? [`${state.session.device} ${state.session.session}`] : [];
  assert.ok(idle.length === 0 || !running || running.isDream);
  if (running?.isDream) assert.deepEqual(running.session, { kind: 'fresh', reset: null });
  assert.deepEqual([...idle, ...resumedBy(running)], sessions);
}

function resumedBy(running: Running | null): readonly string[] {
  return running?.session.kind === 'resume' ? [`${running.device} ${running.session.session}`] : [];
}

/** What an earlier run reports late changes nothing. */
function checkLateRun({ bot, thread, roots, turns, workers, devices: [device] }: World): void {
  const [root] = Object.values(roots);
  const [turn] = Object.values(turns);
  if (!root || !turn) return;
  const run = runId('old');
  const report = ended({ kind: 'cancelled' }, { session: 'old' });
  const end = decide({ kind: 'end', bot, thread, root, workers, device, run, turn, owner: OWNER, rules: [], reach: NO_REACH, report }, NOW);
  assert.equal(end.kind, 'unchanged');
  assert.equal(decide({ kind: 'claimed', thread, root, run }, NOW).kind, 'unchanged');
}

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}
