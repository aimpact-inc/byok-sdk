/** The only function that changes the state of a Bot. */
import { type Bot, botClock, checkTakesWork, hasStoppedSince } from './bot.js';
import { type Root, checkRoot, claimRun, isExhausted } from './budget.js';
import { decideCard } from './card.js';
import { DONE, type Decision, Refused, type Reply, type Row, type TurnCancelResult, type TurnConclusion, commit, unchanged } from './decision.js';
import { decideEnd } from './end.js';
import type { Command, CommandOf, Request } from './index.js';
import { clearContext, closeThread, reopenThread, shelve, unshelve, viewResult, withdrawWork } from './lifecycle.js';
import { DIRECT_OWNER } from './messaging.js';
import { decideQuestion } from './question.js';
import { decideForward } from './quote.js';
import { decideReport, tellRoots } from './report.js';
import { newReceipt } from './retention.js';
import { type Rule, allowAction, revokeRule } from './rule.js';
import { cancelRunning, claimRunning, startNext, yieldDream } from './running.js';
import { checkSlots, fullFor, withThread } from './slots.js';
import { closesAt, reviewOf } from './status.js';
import {
  type Block, type Shelf, type Thread, blockNext, cancelQueued, cancelTarget, checkBot, isBusy, isMain, isOpen, joinableTurn, newThread, nextTurn,
  queueOf, startRoot, supersedeDream, supersedeOccurrence, unblockNext,
} from './thread.js';
import { type Ending, checkTurn, joinTurn, messageAuthority } from './turn.js';

/** How long the choice `later` puts a result off. */
export const LATER_MS = 24 * 60 * 60 * 1000;

/**
 * Decides one command. The rows and the effects of the answer belong into one commit.
 *
 * @throws {Refused} when the rules do not allow it. Nothing changes then.
 */
export function decide(command: Command, now: number): Decision {
  return decideAt(command, clockOf(command, now));
}

/**
 * Decides a request that can arrive more than once. A repetition gets the reply of the first time and changes nothing.
 * A refusal leaves no receipt, so the same request can succeed later.
 *
 * @throws {Refused} `request_reused`, `request_expired`, `wrong_row` for the receipt of another key, and what
 * {@link decide} throws.
 */
export function decideOnce({ key, digest, receipt }: Request, command: Command, now: number): Decision {
  if (receipt) {
    if (receipt.key !== key) throw new Refused('wrong_row');
    if (!receipt.answer) throw new Refused('request_expired');
    if (receipt.answer.digest !== digest) throw new Refused('request_reused');
    return unchanged(receipt.answer.reply);
  }
  const decision = decide(command, now);
  const { reply } = decision;
  const [rows, effects] = decision.kind === 'commit' ? [decision.rows, decision.effects] : [[], []];
  // A repeated request must not carry out the action again.
  const again = reply.kind === 'act' ? DONE : reply;
  return commit([...rows, { kind: 'receipt', row: newReceipt(key, digest, again, now) }], reply, effects);
}

/** The time of the command. What a Bot does after a stop must not look older than the stop. */
function clockOf(command: Command, now: number): number {
  switch (command.kind) {
    case 'set_standing':
    case 'set_mode':
    case 'open_thread':
    case 'send':
    case 'forward':
    case 'trigger':
    case 'dream':
    case 'report':
    case 'withdraw':
    case 'start':
    case 'end':
    case 'card':
    case 'question': return botClock(command.bot, now);
    case 'create_bot':
    case 'claimed':
    case 'block':
    case 'allow':
    case 'revoke':
    case 'cancel_turn':
    case 'close_thread':
    case 'close_idle_thread':
    case 'reopen_thread':
    case 'clear_context':
    case 'rename_thread':
    case 'view_thread':
    case 'review_thread':
    case 'set_limits': return now;
  }
}

function decideAt(command: Command, now: number): Decision {
  switch (command.kind) {
    case 'create_bot': return createBot(command, now);
    case 'set_standing': return setStanding(command, now);
    case 'set_mode': return setMode(command);
    case 'open_thread': return openThread(command, now);
    case 'send': return send(command, now);
    case 'forward': return decideForward(command, now);
    case 'trigger': return trigger(command, now);
    case 'dream': return dream(command, now);
    case 'report': return decideReport(command, now);
    case 'withdraw':
      checkBot(command.thread, command.bot.id);
      return withdraw(command.bot, command.thread, now);
    case 'start': return start(command, now);
    case 'claimed': return claimed(command, now);
    case 'block':
      if (nextTurn(command.thread)?.turn !== command.turn) throw new Refused('nothing_to_start');
      return block(command.thread, command.roots, { kind: 'no_offer', reason: command.reason }, now);
    case 'end': return decideEnd(command, now);
    case 'card': return decideCard(command, now);
    case 'question': return decideQuestion(command, now);
    case 'allow': {
      const { rule, by: owner, scope, action, target } = command;
      return writeRule(allowAction(rule, { owner, scope, action, target }, now));
    }
    case 'revoke': return writeRule(revokeRule(command.rule, command.by, now));
    case 'cancel_turn': return cancelTurn(command, now);
    case 'close_thread': return closeByOwner(command, now);
    case 'close_idle_thread': {
      const at = closesAt(command.thread, command.live);
      if (at === null || now < at) throw new Refused('not_due');
      return close(command.thread, [], now);
    }
    case 'reopen_thread': return isOpen(command.thread) ? unchanged() : commit([threadRow(reopenThread(command.thread, now))]);
    case 'clear_context': {
      if (!isMain(command.thread)) throw new Refused('only_main');
      const cleared = clearContext(command.thread, now);
      return cleared ? commit([threadRow(cleared.thread)], DONE, cleared.effects) : unchanged();
    }
    case 'rename_thread':
      if (isMain(command.thread)) throw new Refused('main_thread');
      return commit([threadRow({ ...command.thread, title: command.title })]);
    case 'view_thread': {
      const viewed = viewResult(command.thread, command.result, now);
      return viewed ? commit([threadRow(viewed)]) : unchanged();
    }
    case 'review_thread': return review(command, now);
    case 'set_limits': {
      const { root, limits } = command;
      return commit([{ kind: 'root', row: { ...root, limits } }], DONE, [{ kind: 'retry_blocked', root: root.id }]);
    }
  }
}

function createBot({ bot: id, main, title }: CommandOf<'create_bot'>, now: number): Decision {
  const bot: Bot = { id, main, standing: 'active', mode: 'auto', stoppedAt: null };
  const thread = newThread({ id: main, bot: id, origin: { kind: 'main' }, title, provider: null }, now);
  return commit([{ kind: 'bot', row: bot }, threadRow(thread)], { kind: 'thread', thread: main });
}

function setStanding({ bot, standing }: CommandOf<'set_standing'>, now: number): Decision {
  if (bot.standing === standing) return unchanged();
  if (bot.standing === 'archived') throw new Refused('bot_archived');
  if (standing === 'active') return commit([{ kind: 'bot', row: { ...bot, standing } }]);
  return commit([{ kind: 'bot', row: { ...bot, standing, stoppedAt: now } }], DONE, [{ kind: 'withdraw_work', bot: bot.id }]);
}

function setMode({ bot, mode }: CommandOf<'set_mode'>): Decision {
  if (bot.mode === mode) return unchanged();
  if (bot.standing === 'archived') throw new Refused('bot_archived');
  return commit([{ kind: 'bot', row: { ...bot, mode } }]);
}

function openThread({ bot, id, forRoutine, title, provider, availability }: CommandOf<'open_thread'>, now: number): Decision {
  checkTakesWork(bot);
  if (!forRoutine && provider !== null) {
    switch (availability) {
      case 'available': break;
      case 'tool_authorization_unsupported': throw new Refused('tool_authorization_unsupported');
      case 'unavailable': throw new Refused('provider_unavailable');
    }
  }
  const thread = newThread({ id, bot: bot.id, origin: { kind: forRoutine ? 'routine' : 'owner' }, title, provider }, now);
  return commit([threadRow(thread)], { kind: 'thread', thread: id });
}

function send({ bot, thread, joinable, new: id, sender, audience, message, coalesce }: CommandOf<'send'>, now: number): Decision {
  checkBot(thread, bot.id);
  checkTakesWork(bot);
  const change = yieldDream(unshelve(thread));
  const joins = joinableTurn(thread, now);
  const waiting = queueOf(thread).find(({ turn }) => turn === joins);
  // A turn from before a stop ends soon, and the message must not end with it.
  if (coalesce && waiting && !hasStoppedSince(bot, waiting.since)) {
    if (!joinable) throw new Refused('wrong_row');
    checkTurn(joinable, waiting.turn);
    const joined = joinTurn(joinable, sender, audience, message, coalesce);
    if (joined) return commit([threadRow(change.thread), { kind: 'turn', row: joined }], { kind: 'turn', turn: joined.id }, change.effects);
  }
  return startRoot(change, {
    id,
    root: id,
    lane: 'foreground',
    authority: messageAuthority(message),
    audience,
    source: { kind: 'owner', sender, messages: [message] },
    joinsUntil: coalesce && isBusy(thread) ? now + coalesce.windowMs : null,
  }, now);
}

function trigger({ bot, thread, new: id, request, authority, audience }: CommandOf<'trigger'>, now: number): Decision {
  checkBot(thread, bot.id);
  checkTakesWork(bot);
  return startRoot(supersedeOccurrence(thread, now), {
    id, root: id, lane: 'background', authority, audience, source: { kind: 'event', request }, joinsUntil: null,
  }, now);
}

function dream({ bot, thread, new: id, request }: CommandOf<'dream'>, now: number): Decision {
  checkBot(thread, bot.id);
  if (!isMain(thread)) throw new Refused('wrong_row');
  checkTakesWork(bot);
  return startRoot(supersedeDream(thread, now), {
    id, root: id, lane: 'background', authority: 'bot', audience: DIRECT_OWNER, source: { kind: 'dream', request }, joinsUntil: null,
  }, now);
}

function start({ bot, thread, root, turn, run, setup, replaces, room, limits }: CommandOf<'start'>, now: number): Decision {
  checkBot(thread, bot.id);
  const { workers, device } = room;
  checkSlots(workers, { kind: 'bot', bot: bot.id });
  if (device.of.kind !== 'device') throw new Refused('wrong_row');
  if (thread.running) throw new Refused('thread_busy');
  const next = nextTurn(thread);
  if (next?.turn !== turn) throw new Refused('nothing_to_start');
  checkRoot(root, next.root);
  if (hasStoppedSince(bot, next.since)) return withdraw(bot, thread, now);
  const full = fullFor(room, isMain(thread));
  if (full && !next.block) throw new Refused({ kind: 'no_slot', full });
  if (isExhausted(root, limits, now)) return block(thread, [root], { kind: 'budget_exhausted' }, now);
  // What blocked the turn is over. Now it waits for a slot like any other, and so whoever frees one finds it.
  if (full) return commit([threadRow(unblockNext(thread))]);
  const started = startNext(thread, { run, setup, replaces, device: device.of.device }, now);
  const rows: Row[] = [threadRow(started.thread), { kind: 'slots', row: withThread(device, thread) }];
  if (!isMain(thread)) rows.push({ kind: 'slots', row: withThread(workers, thread) });
  return commit(rows, DONE, started.effects);
}

function claimed({ thread, root, run }: CommandOf<'claimed'>, now: number): Decision {
  const claim = claimRunning(thread, run, now);
  if (!claim) return unchanged();
  checkRoot(root, claim.root);
  return commit([threadRow(claim.thread), { kind: 'root', row: claimRun(root, run, now) }]);
}

function cancelTurn({ thread, roots, turn, end }: CommandOf<'cancel_turn'>, now: number): Decision {
  const reply = (result: TurnCancelResult): Reply => ({ kind: 'cancel', result });
  const target = cancelTarget(thread, turn);
  const queued = cancelQueued(thread, target, now);
  const { thread: cancelled, effects } = cancelRunning(queued.thread, target);
  if (queued.rows.length === 0 && effects.length === 0) {
    if (thread.running?.turn === target) return unchanged(reply({ turnId: turn, result: 'cancel_pending' }));
    if (end?.turn !== turn) throw new Refused('wrong_row');
    return unchanged(reply({ turnId: turn, result: 'already_settled', conclusion: conclusionOf(end.ending) }));
  }
  const told = tellRoots(cancelled, roots, now);
  return commit([...queued.rows, ...told.rows, threadRow(told.thread)], reply({ turnId: turn, result: 'cancelled' }), effects);
}

function conclusionOf(ending: Ending): TurnConclusion {
  if (ending.kind !== 'failed') return ending.kind;
  switch (ending.failure.kind) {
    case 'declined':
    case 'expired': return ending.failure.kind;
    case 'quota':
    case 'run':
    case 'no_result': return 'failed';
  }
}

function closeByOwner({ thread, roots, routine }: CommandOf<'close_thread'>, now: number): Decision {
  if (routine && routine.id !== thread.id) throw new Refused('wrong_row');
  if (isMain(thread)) throw new Refused('main_thread');
  if (thread.origin.kind === 'routine' && routine && routine.lifecycle !== 'ended') throw new Refused('routine_active');
  return close(thread, roots, now);
}

function review({ thread, live, result, choice }: CommandOf<'review_thread'>, now: number): Decision {
  const asked = reviewOf(thread, live);
  if (asked?.result !== result) throw new Refused('not_for_review');
  // Only a parked thread has no time, and only that one can be resumed.
  const isAsked = choice === 'resume' ? asked.due === null : asked.due !== null && asked.due <= now;
  if (!isAsked) throw new Refused('not_for_review');
  const put = (shelf: Shelf | null) => commit([threadRow(shelve(thread, shelf, now))]);
  switch (choice) {
    case 'close': return close(thread, [], now);
    case 'park': return put({ kind: 'parked', result });
    case 'later': return put({ kind: 'later', result, until: now + LATER_MS });
    case 'resume': return put(null);
  }
}

function withdraw(bot: Bot, thread: Thread, now: number): Decision {
  const { thread: next, rows, effects } = withdrawWork(thread, bot, now);
  if (rows.length === 0 && effects.length === 0 && next.untold.length === thread.untold.length) return unchanged();
  return commit([...rows, threadRow(next)], DONE, effects);
}

function block(thread: Thread, roots: readonly Root[], why: Block, now: number): Decision {
  const blocked = blockNext(thread, why);
  if (!blocked) return unchanged();
  const told = tellRoots(blocked, roots, now);
  return commit([...told.rows, threadRow(told.thread)]);
}

function close(thread: Thread, roots: readonly Root[], now: number): Decision {
  if (!isOpen(thread)) return unchanged();
  const closed = closeThread(thread, now);
  const told = tellRoots(closed.thread, roots, now);
  return commit([...closed.rows, ...told.rows, threadRow(told.thread)], DONE, closed.effects);
}

function writeRule(rule: Rule | null): Decision {
  return rule ? commit([{ kind: 'rule', row: rule }]) : unchanged();
}

function threadRow(row: Thread): Row {
  return { kind: 'thread', row };
}
