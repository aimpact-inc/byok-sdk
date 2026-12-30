/**
 * Goes through every state that the questions and cards of a thread can reach. In each of them nobody but the owner lets
 * an action happen, and it happens at most once. The rows are frozen, so a rule that changes its arguments fails too.
 */
import assert from 'node:assert/strict';
import { canonical } from '@byok-sdk/kernel';
import { expect, it } from 'vitest';
import { CLAIM, SEND, account, action, question, ruleProposal, starts } from '../__tests__/support/asks.js';
import { answerTo, freeze, numberOf, walk } from '../__tests__/support/walk.js';
import {
  NOW, OWNER, type World, after, commandOf, endOf, ended, found, onCard, onQuestion, played, rowsIn, ruleFor, startOf, succeededWith,
} from '../__tests__/support/world.js';
import { type CardId, type QuestionId, type TurnId, claimId, personId } from '../ids.js';
import {
  ASKS_MAX, type Approver, CARD_MS, type CardEnd, type CardEnding, type Command, type Decision, type NewAsk, type OnCard, type Proposal, type Reply,
  Refused, type Root, type Row, type RowTypes, type Rule, type Status, type Thread, type Turn, type Verdict, asksOf, connectionOf, isAllowed, isOpen,
  isPending, movedAt, nextTurn, queueOf, threadStatus,
} from './index.js';

const SOMEBODY = personId('somebody');
const VERDICTS: readonly Verdict[] = ['approve', 'approve_always', 'reject'];

/** How far a walk goes. */
interface Bounds {
  readonly turns: number;
  readonly cards: number;
  readonly questions: number;
  /** The owner stops turns that run. */
  readonly stopsTurns: boolean;
  /** An action ends in every way that it can. */
  readonly everyEnd: boolean;
}

/** The rows, and what the walk itself knows about the way to them. */
interface State {
  readonly world: World;
  /** The cards that the owner approved as shown, and those that his rule covered. */
  readonly approvedBy: Readonly<Record<string, Approver>>;
  /** Somebody carried the action of these cards out. */
  readonly acted: readonly CardId[];
  /** These cards were approved before a stop of the Bot. */
  readonly outdated: readonly CardId[];
  /** The Bot asked these before a stop, or at the end of a turn that the owner stopped. No default answers them. */
  readonly oldQuestions: readonly QuestionId[];
  /** Results that the main thread has to hear of, and has not. */
  readonly owed: readonly TurnId[];
}

interface Step {
  readonly command: Command;
  readonly now: number;
  /** What nobody may do: it is not the owner, not what he saw, not the holder of the claim, or too late. */
  readonly isWrong?: 'person' | 'content' | 'claim' | 'time';
}

it.each<[string, Bounds, readonly string[]]>([
  ['a question and an action', { turns: 2, cards: 1, questions: 1, stopsTurns: false, everyEnd: true }, [
    'answered by default', 'answered by owner', 'closed', 'done', 'expired', 'rejected',
    ...['bot_stopped', 'cancelled', 'contract_changed', 'not_offered', 'too_late'].map(why => `not run: ${why}`),
    ...['cancelled', 'deadline', 'host_restarted'].flatMap(why => ['', ', then done', ', then not_found_out'].map(later => `unknown: ${why}${later}`)),
  ]],
  // The first card can make a rule that covers the second one.
  ['two cards', { turns: 2, cards: 2, questions: 0, stopsTurns: true, everyEnd: false }, [
    'done', 'expired', 'rejected',
    ...['bot_stopped', 'cancelled', 'rule_revoked', 'too_late'].map(why => `not run: ${why}`),
    ...['cancelled', 'deadline'].flatMap(why => ['', ', then done'].map(later => `unknown: ${why}${later}`)),
  ]],
])('lets an action happen once, and only as the owner approved it, in every state of %s', (_, bounds, ends) => {
  expect(endsFrom(working(), bounds)).toEqual([...ends].sort());
});

/** A turn runs in the thread, for a root of the main thread. */
function working(): World {
  const world = played([{ kind: 'trigger' }]);
  const roots = Object.fromEntries(Object.entries(world.roots).map(([id, root]): [string, Root] => [id, { ...root, ofMain: true }]));
  return played([{ kind: 'start', opening: '1', device: 0 }], { ...world, roots });
}

/** How cards and questions ended on the way. */
function endsFrom(world: World, bounds: Bounds): readonly string[] {
  const reached = new Set<string>();
  const first: State = { world: freeze(world), approvedBy: {}, acted: [], outdated: [], oldQuestions: [], owed: [] };
  const check = (state: State) => {
    checkState(state);
    for (const { ending } of Object.values(state.world.cardEnds)) reached.add(nameOf(ending));
    for (const { ending } of Object.values(state.world.questionEnds)) reached.add(ending.kind === 'closed' ? 'closed' : `answered by ${ending.by}`);
  };
  walk(first, keyOf, state => {
    check(state);
    const next = stepsFrom(state, bounds).flatMap(step => afterEach(state, step));
    const [within, beyond] = [true, false].map(is => next.filter(({ world: { turns } }) => Object.keys(turns).length <= bounds.turns === is));
    beyond?.forEach(check);
    return within ?? [];
  });
  return [...reached].sort();
}

function nameOf(ending: CardEnding): string {
  if (ending.kind !== 'approved') return ending.kind;
  const { outcome } = ending;
  switch (outcome.kind) {
    case 'done':
    case 'failed': return outcome.kind;
    case 'not_run': return `not run: ${outcome.why}`;
    case 'unknown': return `unknown: ${outcome.why}${outcome.later.kind === 'learned' ? `, then ${outcome.later.report.kind}` : ''}`;
  }
}

/** What decides about the steps from here, and what the walk knows. When something ended decides nothing. */
function keyOf({ world, ...known }: State): string {
  const { bot, thread, turns, ends, cards, cardEnds, questions, questionEnds, rules } = world;
  const rows = [turns, cards, questions].flatMap(Object.values);
  const endings = [cardEnds, questionEnds].flatMap(of => Object.entries(of).map(([id, { ending }]) => [id, numberOf(ending)]));
  const allowed = Object.entries(rules).map(([id, rule]) => [id, isAllowed(rule)]);
  const work = isOpen(thread) ? numberOf(thread.state) : 'closed';
  const running = thread.running && numberOf(thread.running);
  return canonical([[bot, thread.untold, ...rows].map(numberOf), work, running, endings, allowed, Object.keys(ends), toldIn(world), known]);
}

/** The owner takes a moment to let a stopped Bot work again. */
function timeIn({ bot }: World): number {
  return bot.stoppedAt === null ? NOW : bot.stoppedAt + 1;
}

/** Everything that can happen now, also what must not. */
function stepsFrom({ world, oldQuestions }: State, bounds: Bounds): readonly Step[] {
  const { bot, thread, cards, questions, rules } = world;
  const now = timeIn(world);
  // The time of every card, approval, action and question is over then.
  const late = now + 1 + CARD_MS;
  const steps: Step[] = [
    { command: commandOf(world, { kind: 'standing', standing: 'active' }, now), now },
    { command: commandOf(world, { kind: 'close' }, now), now },
    { command: commandOf(world, { kind: 'reopen' }, now), now },
    ...Object.values(rules).map((rule): Step => ({ command: { kind: 'revoke', rule, by: OWNER }, now })),
  ];
  // One stop shows what stays behind.
  if (bot.stoppedAt === null) {
    steps.push({ command: commandOf(world, { kind: 'standing', standing: 'suspended' }, now), now: Math.max(now, movedAt(thread)) });
  }
  if (bounds.stopsTurns && thread.running) steps.push({ command: commandOf(world, { kind: 'cancel', turn: thread.running.turn }, now), now });
  if (nextTurn(thread)) steps.push({ command: startOf(world), now });
  if (thread.running) {
    const id = `c${Object.keys(cards).length}`;
    const ends = (asks: readonly NewAsk[]) => steps.push({ command: endOf(world, ended(succeededWith(asks))), now });
    const [asksQuestion, asksCard] = [Object.keys(questions).length < bounds.questions, Object.keys(cards).length < bounds.cards];
    ends([]);
    if (asksQuestion) ends([question('q')]);
    // The second card is on the same account, or on one that a rule of the first card is not for.
    if (asksCard) for (const card of [action(id), id === 'c0' ? ruleProposal(id) : action(id, account('other'))]) ends([card]);
    if (asksQuestion && asksCard) ends([question('q'), action(id)]);
  }
  for (const { id, digest, proposal } of Object.values(cards)) {
    const rule = ruleFor(world, proposal.target);
    const end = world.cardEnds[id] ?? null;
    const on = (step: OnCard, at = now, isWrong?: Step['isWrong']) => steps.push({ command: onCard(world, id, step), now: at, isWrong });
    for (const word of VERDICTS) {
      const says = { kind: 'decide', by: OWNER, shown: digest, verdict: word, rule, end } as const;
      on(says);
      on({ ...says, by: SOMEBODY }, now, 'person');
      on({ ...says, shown: 'another' }, now, 'content');
      on(says, late, 'time');
    }
    on(starts(rule));
    on(starts(rule), late);
    on({ kind: 'end', report: { kind: 'done', result: null }, end }, late);
    if (bounds.everyEnd) {
      for (const offered of [{ ...SEND, contract: '2' }, null]) on(starts(rule, offered));
      on({ kind: 'end', report: { kind: 'not_found_out' }, end });
      on({ kind: 'lose', claim: CLAIM, why: 'host_restarted' });
    }
    on({ kind: 'lose', claim: claimId('other'), why: 'host_restarted' }, now, 'claim');
    on({ kind: 'cancel', by: OWNER });
    on({ kind: 'cancel', by: SOMEBODY }, now, 'person');
    on({ kind: 'expire' });
    on({ kind: 'expire' }, late);
  }
  for (const { id } of Object.values(questions)) {
    const end = world.questionEnds[id] ?? null;
    const answers = (answer: string, by = OWNER) => onQuestion(world, id, { kind: 'answer', by, answer, end });
    steps.push(
      { command: answers('go'), now },
      { command: answers('go', SOMEBODY), now, isWrong: 'person' },
      { command: answers('neither'), now, isWrong: 'content' },
      { command: onQuestion(world, id, { kind: 'expire' }), now },
      { command: onQuestion(world, id, { kind: 'expire' }), now: late },
    );
    // One from before a stop or from a stopped turn waits for the owner, however long it takes.
    if (!oldQuestions.includes(id)) steps.push({ command: answers('go'), now: late, isWrong: 'time' });
  }
  return steps;
}

/** The state after the step, or none when the rules refuse it or have nothing to change. */
function afterEach(state: State, step: Step): readonly State[] {
  const decision = answerTo(step.command, step.now);
  if (step.isWrong) {
    // Who only repeats what holds already may be late.
    assert.ok(decision instanceof Refused || (step.isWrong === 'time' && decision.kind === 'unchanged'), `the wrong ${step.isWrong} changed something`);
  }
  return decision instanceof Refused || decision.kind === 'unchanged' ? [] : [afterStep(state, step, freeze(decision))];
}

/** The state after the commit. It fails when a row or an effect contradicts what came before. */
function afterStep(state: State, step: Step, decision: Decision): State {
  const { world: before } = state;
  const { command } = step;
  const isStop = command.kind === 'set_standing' && command.standing !== 'active';
  const world = isStop ? withoutReports(after(before, decision)) : after(before, decision);
  assert.ok(decision.kind === 'commit' && decision.rows.length <= queueOf(before.thread).length + asksOf(before.thread).length + ASKS_MAX + 5);
  const { approvedBy } = state;
  const said = command.kind === 'card' && command.step.kind === 'decide' ? command.step.verdict : null;
  const next: State = {
    ...state,
    world,
    approvedBy: {
      ...approvedBy,
      ...(command.kind === 'card' && said !== null && said !== 'reject' ? { [command.card.id]: { kind: 'owner' } } : {}),
      ...coveredBy(before, rowsIn(decision, 'card')),
    },
    oldQuestions: [...state.oldQuestions, ...(isWanted(before) ? [] : rowsIn(decision, 'question').map(({ id }) => id))],
    ...(isStop ? stoppedNow(state) : {}),
  };
  for (const row of decision.rows) checkRow(state, step, row);
  if (command.kind === 'card' || command.kind === 'question') checkFollows(state, step, decision);
  checkStops(state, step, decision);
  const acted = decision.reply.kind === 'act' ? checkedAct(state, step, decision.reply, world.thread) : state.acted;
  return { ...next, acted, owed: checkedNews(next, before, world) };
}

/** Whether the owner stopped neither the turn that runs, nor the Bot since that turn started. */
function isWanted({ bot, thread: { running } }: World): boolean {
  return running !== null && !running.cancelling && running.since > (bot.stoppedAt ?? 0);
}

/** The rule approves at once what it covers, for a turn that is wanted. */
function coveredBy(world: World, cards: readonly RowTypes['card'][]): Readonly<Record<string, Approver>> {
  const { bot } = world;
  const covered = cards.filter(({ proposal }) => isWanted(world) && proposal.kind === 'action' && allows(world, proposal));
  return Object.fromEntries(covered.map(({ id }) => [id, { kind: 'rule', scope: { kind: 'bot', bot: bot.id } }]));
}

/** Whether the owner allows the action on this very account for good. */
function allows(world: World, { target }: Proposal): boolean {
  const rule = ruleFor(world, target);
  return rule !== null && isAllowed(rule);
}

/** What the owner approved so far, and what the Bot asked, is from before the stop. */
function stoppedNow({ world }: State): Pick<State, 'outdated' | 'oldQuestions' | 'owed'> {
  const outdated = asksOf(world.thread).flatMap(open => open.kind === 'card' && !isPending(open) ? [open.card] : []);
  return { outdated, oldQuestions: Object.values(world.questions).map(({ id }) => id), owed: [] };
}

/** The Host asks for a report within seconds, so nothing from before a stop is left when new work ends. */
function withoutReports(world: World): World {
  return { ...world, roots: Object.fromEntries(Object.entries(world.roots).map(([id, root]): [string, Root] => [id, { ...root, reports: null }])) };
}

function checkRow(state: State, step: Step, row: Row): void {
  const { world } = state;
  const { command } = step;
  switch (row.kind) {
    case 'turn':
      assert.ok(!world.turns[row.row.id]);
      return checkFollowUp(state, step, row.row);
    case 'turn_end': return assert.ok(!world.ends[row.row.turn], 'a turn ended twice');
    case 'card': return assert.ok(!world.cards[row.row.id]);
    case 'card_end': return checkCardEnd(world.cardEnds[row.row.card], step, row.row);
    case 'question': return assert.ok(!world.questions[row.row.id]);
    case 'question_end': return assert.ok(!world.questionEnds[row.row.question], 'a question ended twice');
    case 'rule': return assert.ok(isAskedFor(command, row.row), `only the word of the owner about this card or rule changes a rule: ${command.kind}`);
    // An answer belongs to the work that asked.
    case 'root': return assert.ok(row.row.ofMain);
    case 'bot': return assert.equal(command.kind, 'set_standing');
    case 'thread':
    case 'slots': return;
    default: assert.fail(row.kind);
  }
}

/** Only what nobody knew changes, once, and nothing else with it. */
function checkCardEnd(before: CardEnd | undefined, { command, now }: Step, end: CardEnd): void {
  if (!before) return;
  assert.ok(command.kind === 'card' && command.step.kind === 'end');
  assert.ok(before.ending.kind === 'approved' && before.ending.outcome.kind === 'unknown');
  const { ending } = before;
  assert.deepEqual(before.ending.outcome.later, { kind: 'open' }, 'a second report changed what was known');
  const later = { kind: 'learned', at: now, report: command.step.report };
  assert.deepEqual(end, { ...before, ending: { ...ending, outcome: { ...before.ending.outcome, later } } });
}

function isAskedFor(command: Command, rule: Rule): boolean {
  if (command.kind === 'revoke') return !isAllowed(rule) && connectionOf(rule.target) === connectionOf(command.rule.target);
  if (command.kind !== 'card' || command.step.kind !== 'decide') return false;
  const { proposal } = command.card;
  assert.deepEqual([rule.owner, rule.scope, rule.target], [OWNER, { kind: 'bot', bot: command.bot.id }, proposal.target]);
  return command.step.verdict === (proposal.kind === 'rule' ? 'approve' : 'approve_always');
}

/** What the turn that follows an ask carries. */
function checkFollowUp({ world, outdated, oldQuestions }: State, { command }: Step, turn: Turn): void {
  const { source } = turn;
  assert.ok(source.kind === 'action' || source.kind === 'answer');
  const isAnswer = command.kind === 'question' && command.step.kind === 'answer';
  if (source.kind === 'action') assert.ok(!outdated.includes(source.card), 'work from before a stop goes on');
  else assert.ok(isAnswer || !oldQuestions.includes(source.question), 'a question from before a stop or from a stopped turn took its default');
  const { about } = source.kind === 'action' ? found(world.cards, source.card) : found(world.questions, source.question);
  // Nobody but the owner can raise the authority, and else the same budget pays.
  assert.deepEqual([turn.authority, turn.root], isAnswer ? ['owner', turn.id] : [about.authority, about.root]);
}

/** The Bot hears how everything ends that the owner decided, unless it stopped since. */
function checkFollows({ world, outdated }: State, { command }: Step, decision: Decision): void {
  const [end] = rowsIn(decision, 'card_end');
  if (!end || world.cardEnds[end.card]) return assert.equal(rowsIn(decision, 'turn').length, rowsIn(decision, 'question_end').length, command.kind);
  assert.equal(rowsIn(decision, 'turn').length, end.ending.kind === 'expired' || outdated.includes(end.card) ? 0 : 1);
}

/** Whoever carries an action out is told to stop when the owner does not want it any more. After its time it stops by itself. */
function checkStops({ world }: State, { command, now }: Step, decision: Decision): void {
  const acting = asksOf(world.thread).flatMap(open => open.kind === 'card' && open.step.kind === 'acting' ? [{ card: open.card, step: open.step }] : []);
  const isCancelled = ({ card, step }: typeof acting[number]) =>
    command.kind === 'card' && command.step.kind === 'cancel' && command.card.id === card && now < step.until;
  const stopped = acting.filter(open => command.kind === 'close_thread' || isCancelled(open)).map(({ card }) => card);
  const effects = decision.kind === 'commit' ? decision.effects : [];
  assert.deepEqual(effects.flatMap(effect => effect.kind === 'stop_action' ? [effect.card] : []), stopped);
}

/** The only place where an action happens. */
function checkedAct(state: State, { command, now }: Step, { card }: Extract<Reply, { kind: 'act' }>, thread: Thread): readonly CardId[] {
  const { world, approvedBy, acted, outdated } = state;
  assert.ok(command.kind === 'card' && command.step.kind === 'start' && command.card.id === card);
  const { offer } = command.step;
  assert.deepEqual([now, offer?.action], [timeIn(world), SEND], 'too late, or not the action that was approved');
  assert.ok(!acted.includes(card), 'an action happened twice');
  assert.ok(world.bot.standing === 'active' && !outdated.includes(card), 'a stop came after the approval');
  assert.ok(isOpen(thread) && !world.cardEnds[card]);
  const by = approvedBy[card];
  assert.ok(by, 'nobody approved the action');
  if (by.kind === 'rule') assert.ok(allows(world, command.card.proposal), 'the owner took the rule back');
  return [...acted, card];
}

/** The results that the main thread still has to hear of. Nothing gets lost, and nothing is told twice or too early. */
function checkedNews({ world: { bot }, owed }: State, before: World, world: World): readonly TurnId[] {
  const { running } = before.thread;
  const hasEnded = running !== null && world.ends[running.turn] !== undefined;
  const isResult = hasEnded && isOpen(before.thread) && bot.standing === 'active' && !running.cancelling && running.since > (bot.stoppedAt ?? 0);
  const results = isResult ? [...owed, running.turn] : owed;
  const told = toldIn(world);
  assert.equal(new Set(told).size, told.length);
  for (const { id, reports } of Object.values(world.roots)) {
    const news = (reports?.turns ?? []).filter(turn => !before.roots[id]?.reports?.turns.includes(turn));
    if (!reports || news.length === 0) continue;
    assert.ok(!goesOn(world.thread, id), 'the main thread hears of work that goes on');
    // The Host drops news with something from before a stop, so nothing newer may be among it.
    const isDropped = reports.since <= (bot.stoppedAt ?? 0);
    assert.deepEqual(news.filter(turn => results.includes(turn)), isDropped ? [] : news);
  }
  return results.filter(turn => !told.includes(turn));
}

function toldIn({ roots }: World): readonly TurnId[] {
  return Object.values(roots).flatMap(({ reports }) => reports?.turns ?? []).sort();
}

function checkState(state: State): void {
  const { world, approvedBy, acted, owed } = state;
  const { thread, turns, cards, cardEnds, questions, questionEnds } = world;
  const asks = asksOf(thread);
  const openCards = asks.flatMap(open => open.kind === 'card' ? [open] : []);
  const openQuestions = asks.flatMap(open => open.kind === 'question' ? [open.question] : []);
  assert.deepEqual([...openCards.map(({ card }) => card), ...Object.keys(cardEnds)].sort(), Object.keys(cards), 'each card is open or has one end');
  assert.deepEqual([...openQuestions, ...Object.keys(questionEnds)].sort(), Object.keys(questions), 'each question is open or has one end');
  for (const { card, step } of openCards) assert.deepEqual(step.kind === 'pending' ? undefined : step.approval.by, approvedBy[card], card);
  // An end says that an action happened only if somebody carried it out.
  for (const { card, ending } of Object.values(cardEnds)) {
    if (ending.kind === 'approved') assert.deepEqual(ending.approval.by, approvedBy[card], card);
    const isDone = ending.kind === 'approved' && ending.outcome.kind !== 'not_run' && found(cards, card).proposal.kind === 'action';
    assert.equal(isDone, acted.includes(card), card);
  }
  const works = [...queueOf(thread).map(({ turn }) => turn), ...(thread.running ? [thread.running.turn] : [])];
  assert.deepEqual([...works, ...Object.keys(world.ends)].sort(), Object.keys(turns), 'each turn waits, runs or has ended');
  for (const turn of owed) {
    const { root } = found(turns, turn);
    assert.ok(thread.untold.some(kept => kept.turn === turn) && goesOn(thread, root), `the main thread does not hear of ${turn}`);
  }
  const firstPending = openCards.find(({ step }) => step.kind === 'pending')?.card ?? null;
  if (isOpen(thread)) assert.equal(needIn(threadStatus(thread)), openQuestions[0] ?? firstPending);
}

/** The thread works for the root, and nothing of that waits for the owner. */
function goesOn(thread: Thread, root: TurnId): boolean {
  const asks = asksOf(thread).filter(open => open.root === root);
  const works = [...queueOf(thread), thread.running].some(turn => turn?.root === root);
  return isOpen(thread) && !asks.some(isPending) && (works || asks.length > 0);
}

/** What the owner has to answer. */
function needIn(status: Status): string | null {
  if (status.kind !== 'needs_you') return null;
  switch (status.need.kind) {
    case 'question': return status.need.question;
    case 'card': return status.need.card;
    default: return null;
  }
}
