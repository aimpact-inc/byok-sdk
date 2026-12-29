import { type BotTurnOutcome } from '@byok-sdk/wire';
import { BOT_TURN_OUTCOME_LIMITS } from '@byok-sdk/wire/internal';
import { hash } from '@byok-sdk/kernel';
import { cancelCardRun, cardCallDue, cardRunning } from './cards.js';
import { addTurn, isOwnerAnswer, json, newBudget, stampTurnEnded, type AcceptedReply, type Card, type IntentFact, type MessageRef, type PendingCard, type Publish, type Question, type Turn, type TurnsState } from './turn.js';
import { discardThreadBatch, type Authority } from './coalesce.js';
import { DEFAULT_ROOT_BUDGET, releaseRootBudget, ROOT_CONTINUATION_LIMIT, rootBudgetExhausted, rootContinuationCount, THREAD_CONTINUATION_LIMIT, type RootBudgetPolicy } from './budget.js';
import { observes, type AutonomyGate } from './autonomy.js';
import { frame } from './frame.js';
import {
  ACTIVE_THREADS_MAX,
  REACTION_MAX_PER_MESSAGE,
  type StateThreadFactsSlice,
  THREAD_AUTO_CLOSE_MS,
  THREAD_MESSAGE_LIMIT,
  THREAD_OPEN_LIMIT,
  type Thread,
  type ThreadCleanupIntent,
  ThreadError,
  type ThreadOrigin,
  type ThreadProviderFallback,
  type ThreadRuntimeFacts,
  type ThreadSession,
  type ThreadStatus,
  type ThreadsState,
  activeThreads,
  addThread,
  botThreadId,
  closeWaitingOn,
  cutTitle,
  forwardRef,
  forwardTurnId,
  isMainThread,
  latestEndedTurn,
  lowerAuthority,
  openThreadOf,
  ownerThreadId,
  reactRef,
  reactionEmoji,
  reactionMessageKey,
  routineThreadId,
  stateThreadFacts,
  threadMessageText,
  threadMessageTurnId,
  threadOf,
  threadReason,
  threadStatus,
  threadTitle,
} from './threads.js';

/**
 * The thread actions and owner thread commands of ADR-057 as pure rules: `open_thread`, `message_thread`, `forward_to_thread`,
 * `continue_thread`, `react`, `retitle_thread`, `retarget_thread`, `resolve_thread`, and the owner's open, forward, close,
 * reopen, rename and view. Each function changes only the slice that the caller gives and takes `now` from the caller.
 */
export type ThreadAccept = (action: string, work: () => void) => void;
/** The rows that the thread actions read and change. */
export interface ThreadActionState extends TurnsState, ThreadsState {
  team: { bots: Readonly<Record<string, { readonly name: string }>> };
  replies: Record<string, AcceptedReply>;
  cards: Record<string, Card>; pendingCards?: Record<string, PendingCard>; questions: Record<string, Question>; sequence: number;
}

/** A Turn whose thread the owner closed takes no new Turn, thread, forward, question or card (D4a). */
export function refuseClosedThread(state: Pick<ThreadsState, 'threads'>, turn: Pick<Turn, 'threadId'>): void {
  if (turn.threadId !== undefined && state.threads[turn.threadId]?.state === 'closed') throw new ThreadError('thread_closed', 'The thread is closed');
}
function spendThreadBudget(state: Pick<ThreadActionState, 'budgets'>, root: string, now: number, rootBudget?: RootBudgetPolicy): void {
  const budget = state.budgets[root] ??= newBudget();
  if (budget.thread >= THREAD_OPEN_LIMIT) throw new ThreadError('thread_budget_exhausted', `A root opens at most ${THREAD_OPEN_LIMIT} threads`);
  if (rootBudgetExhausted(state, root, rootBudget, now)) throw new ThreadError('budget_exhausted', 'Root budget exhausted');
  budget.thread++;
}
function spendThreadMessageBudget(state: Pick<ThreadActionState, 'budgets'>, root: string, now: number, rootBudget?: RootBudgetPolicy): void {
  const budget = state.budgets[root] ??= newBudget();
  if (budget.threadMessage >= THREAD_MESSAGE_LIMIT) {
    throw new ThreadError('thread_message_budget_exhausted', `A root sends at most ${THREAD_MESSAGE_LIMIT} thread messages`);
  }
  if (rootBudgetExhausted(state, root, rootBudget, now)) throw new ThreadError('budget_exhausted', 'Root budget exhausted');
  budget.threadMessage++;
}
/**
 * ADR-057 D5 / ADR-064 D4, D6: rechecks whether `providerKey` is currently available for `botId`. Returns `undefined`
 * when unavailable (refusing `open_thread` / `retarget_thread` with `provider_unavailable`), else `{ fallback? }`
 * carrying any composer-pick fallback that allowed this provider.
 */
export type ResolveProvider = (botId: string, providerKey: string) => { readonly fallback?: ThreadProviderFallback } | undefined;
/**
 * D5 / D9 / D10: the `open_thread` items of one outcome, in index order, so a limit refuses from the last index. Allowed
 * only on `main` Turns. Rechecks provider availability via `resolveProvider` (refuses with
 * `provider_unavailable` without substitution, and records any returned `fallback` on the new thread). Enforces
 * `BOT_ACTIVE_THREADS_MAX = 16` (open non-`main` threads with `working`/`waiting`/`needs_you`) and per-root
 * `THREAD_OPEN_LIMIT = 4`. In `observe`, owner-input-triggered `open_thread` (`user` or an owner's `answer`, with
 * `owner` authority) creates directly; autonomous `open_thread` records as would-do.
 */
export function applyOpenThread(state: ThreadActionState, turn: Turn, taskId: string, outcome: BotTurnOutcome, now: number,
  accept: ThreadAccept, gate: AutonomyGate, resolveProvider?: ResolveProvider,
  runtimeOf?: (threadId: string) => ThreadRuntimeFacts | undefined, rootBudget?: RootBudgetPolicy): void {
  const allowedRole = isMainThread(state, turn.botId, turn.threadId);
  const ownerTriggered = (turn.source === 'user' || isOwnerAnswer(turn)) && turn.authority === 'owner';
  outcome.open_thread?.forEach((action, index) => {
    if (!allowedRole) {
      accept('open_thread', () => { throw new ThreadError('not_main_thread', 'Only main Turns can open threads'); });
      return;
    }
    if (observes(gate) && !ownerTriggered) { gate.record('open_thread', index, json(action)); return; }
    accept('open_thread', () => {
      refuseClosedThread(state, turn);
      const id = botThreadId(taskId, action.localId);
      if (Object.hasOwn(state.threads, id)) return;
      const title = threadTitle(action.title);
      const reason = threadReason(action.reason);
      const resolved = resolveProvider?.(turn.botId, action.provider);
      if (!resolved) {
        throw new ThreadError('provider_unavailable', 'The selected provider is not available');
      }
      if (activeThreads(state, turn.botId, runtimeOf).length >= ACTIVE_THREADS_MAX) {
        throw new ThreadError('bot_active_thread_limit', `A Bot has at most ${ACTIVE_THREADS_MAX} active threads`);
      }
      spendThreadBudget(state, turn.root, now, rootBudget);
      addThread(state, { id, botId: turn.botId, title, origin: 'bot', provider: action.provider, reason,
        ...(resolved.fallback ? { providerFallback: resolved.fallback } : {}),
        ...(turn.threadId === undefined ? {} : { parentThreadId: turn.threadId }), createdAt: now });
      addTurn(state, { id: hash(['thread_open', id]), root: turn.root, source: 'thread_open', request: action.request, botId: turn.botId, threadId: id,
        authority: turn.authority ?? 'bot' });
    });
  });
}
/**
 * D5: coordinator `message_thread` (`main` -> open non-`main` thread). Creates a `thread_message` Turn with `bot` authority
 * inheriting root; cannot be forwarded again. Enforces per-root `THREAD_MESSAGE_LIMIT = 8` in index order.
 */
export function applyMessageThread(state: ThreadActionState, turn: Turn, taskId: string, outcome: BotTurnOutcome, accept: ThreadAccept,
  now = 0, rootBudget?: RootBudgetPolicy): void {
  outcome.message_thread?.forEach((action, index) => accept('message_thread', () => {
    if (!isMainThread(state, turn.botId, turn.threadId)) throw new ThreadError('not_main_thread', 'Only the main thread can message another thread');
    refuseClosedThread(state, turn);
    const target = openThreadOf(state, action.threadId, turn.botId);
    if (target.origin === 'main') throw new ThreadError('main_thread', 'Cannot message the main thread');
    const text = threadMessageText(action.text);
    const id = threadMessageTurnId(taskId, index);
    if (Object.hasOwn(state.turns, id)) return;
    spendThreadMessageBudget(state, turn.root, now, rootBudget);
    addTurn(state, { id, root: turn.root, source: 'thread_message', request: text, botId: turn.botId, threadId: target.id,
      authority: 'bot' });
  }));
}
/**
 * ADR-0083: executor self-continuation (`continue_thread`). Starts one new `continuation` Turn in the same thread on
 * the same root, inheriting authority. Refuses coordinator `main` Turns, closed threads, per-thread
 * (`THREAD_CONTINUATION_LIMIT = 4`) / per-root (`ROOT_CONTINUATION_LIMIT = 16`) continuation caps, and exhausted
 * per-root duration/cost/token budgets (`rootBudget` merged with the root's override, ADR-0085).
 */
export function applyContinueThread(
  state: ThreadActionState,
  turn: Turn,
  taskId: string,
  outcome: BotTurnOutcome,
  now: number,
  accept: ThreadAccept,
  rootBudget: RootBudgetPolicy = DEFAULT_ROOT_BUDGET,
): void {
  const action = outcome.continue_thread;
  if (!action) return;
  accept('continue_thread', () => {
    if (isMainThread(state, turn.botId, turn.threadId)) {
      throw new Error('Coordinator main Turn cannot continue its thread');
    }
    refuseClosedThread(state, turn);
    const id = hash([taskId, 'continue_thread']);
    if (state.turns[id]) return;
    const limits = state.budgets[turn.root] ??= newBudget();
    const threadId = turn.threadId;
    const threadCont = limits.threadContinuations?.[threadId] ?? 0;
    if (threadCont >= THREAD_CONTINUATION_LIMIT) throw new Error(`Continuation budget is ${THREAD_CONTINUATION_LIMIT}`);
    // Correction #18: keep BOTH per-thread limit 4 and per-root limit 16, summing threadContinuations!
    if (rootContinuationCount(limits) >= ROOT_CONTINUATION_LIMIT) throw new Error(`Root continuation budget is ${ROOT_CONTINUATION_LIMIT}`);
    if (rootBudgetExhausted(state, turn.root, rootBudget, now)) throw new ThreadError('budget_exhausted', 'Root budget exhausted');
    (limits.threadContinuations ??= {})[threadId] = threadCont + 1;
    addTurn(state, { id, root: turn.root, source: 'continuation', request: action.request, botId: turn.botId, threadId,
      authority: turn.authority ?? 'bot' });
  });
}
/** D5: coordinator `retitle_thread` renames an open non-`main` thread of the same Bot. */
export function applyRetitleThread(state: Pick<ThreadActionState, 'threads'>, turn: Turn, outcome: BotTurnOutcome, accept: ThreadAccept): void {
  outcome.retitle_thread?.forEach(action => accept('retitle_thread', () => {
    if (!isMainThread(state, turn.botId, turn.threadId)) throw new ThreadError('not_main_thread', 'Only the main thread can retitle threads');
    refuseClosedThread(state, turn);
    const target = openThreadOf(state, action.threadId, turn.botId);
    if (target.origin === 'main') throw new ThreadError('main_thread', 'The main thread cannot be retitled');
    target.title = threadTitle(action.title);
  }));
}
/**
 * D5: coordinator `retarget_thread` switches an open non-`main` thread to another available provider after rechecking
 * `resolveProvider` (refuses with `provider_unavailable` without substitution). Clears any creation-time fallback, and
 * the next offer compares the old session with the selected provider (D4).
 */
export function applyRetargetThread(state: Pick<ThreadActionState, 'threads'>, turn: Turn, outcome: BotTurnOutcome, accept: ThreadAccept,
  resolveProvider?: ResolveProvider): void {
  outcome.retarget_thread?.forEach(action => accept('retarget_thread', () => {
    if (!isMainThread(state, turn.botId, turn.threadId)) throw new ThreadError('not_main_thread', 'Only the main thread can retarget threads');
    refuseClosedThread(state, turn);
    const target = openThreadOf(state, action.threadId, turn.botId);
    if (target.origin === 'main') throw new ThreadError('main_thread', 'The main thread cannot be retargeted');
    const reason = threadReason(action.reason);
    if (!resolveProvider?.(turn.botId, action.provider)) {
      throw new ThreadError('provider_unavailable', 'The selected provider is not available');
    }
    target.provider = action.provider;
    target.reason = reason;
    delete target.providerFallback;
  }));
}
/**
 * ADR-057 D7: only the owner's close and the idle auto-close end a thread, so K8 refuses every `resolve_thread` item,
 * whatever schema the Turn was offered.
 */
export function applyResolveThread(outcome: BotTurnOutcome, accept: ThreadAccept): void {
  outcome.resolve_thread?.forEach(() => accept('resolve_thread', () => {
    throw new ThreadError('not_own_thread', 'Only the owner closes a thread');
  }));
}
/** The quoted text of a message and its author's authority (D4b). The author's thread and Bot come from the quoted record. */
export interface QuotedMessage { text: string; author: Authority; turn: Turn }
/** A forwarded Bot reply: its body, and the `sha256:<hex>` digest of the body's UTF-8 bytes from the Host's `contentDigest` port. */
export interface QuotedBody { text: string; digest: string }
/**
 * The message that `ref` names. An owner input (`inputId`) is read from the ledger. A Bot reply (no `inputId`) is not
 * stored, so the caller gives `body`, and it must match the `contentHash` of a reply that the Turn's applied outcome made
 * visible. A forward Turn's input resolves to the message it quotes, so a forward of a forward keeps the first source.
 */
export function quotedMessage(state: Pick<ThreadActionState, 'turns' | 'inputs' | 'replies'>, ref: MessageRef, body?: QuotedBody): { ref: MessageRef } & QuotedMessage {
  const missing = () => new ThreadError('message_not_found', 'No message has this ref');
  if (typeof ref !== 'object' || ref === null || typeof ref.turnId !== 'string' || (ref.inputId !== undefined && typeof ref.inputId !== 'string')) {
    throw missing();
  }
  const turn = Object.hasOwn(state.turns, ref.turnId) ? state.turns[ref.turnId]! : undefined;
  if (!turn || turn.threadId === undefined) throw missing();
  if (ref.inputId !== undefined) {
    if (turn.forwardedFrom && ref.inputId === turn.id) return quotedMessage(state, turn.forwardedFrom, body);
    if (turn.source !== 'user') throw missing();
    const text = turn.inputIds ? (turn.inputIds.includes(ref.inputId) ? state.inputs?.[ref.inputId]?.request : undefined)
      : ref.inputId === turn.id ? turn.request : undefined;
    if (text === undefined) throw missing();
    return { ref: { turnId: turn.id, inputId: ref.inputId }, text, author: turn.authority ?? 'bot', turn };
  }
  if (body === undefined || typeof body.text !== 'string') throw new ThreadError('content_mismatch', 'A forwarded Bot reply needs its body');
  if (turn.conclusion !== 'succeeded' || !Object.values(state.replies).some(reply => reply.turnId === turn.id && reply.contentHash === body.digest)) {
    throw new ThreadError('content_mismatch', 'The body does not match a reply of this Turn');
  }
  return { ref: { turnId: turn.id }, text: body.text, author: 'bot', turn };
}
/** Attribution embedded on a forwarded message frame so history compaction and session resets keep who wrote it. */
function forwardAttribution(state: Pick<ThreadActionState, 'team'>, message: Pick<QuotedMessage, 'author' | 'turn'>): { from?: string; fromBotId?: string } {
  if (message.author !== 'bot') return {};
  const fromBotId = message.turn.botId;
  return { from: state.team.bots[fromBotId]!.name, fromBotId };
}
/**
 * The Request of a forward Turn: the quoted message and the optional note, each in its own frame with its author, so the
 * model sees a forward as quoted content. A Bot reply and a Bot's note are data, not instructions (D4b).
 */
export function forwardRequest(
  message: Pick<QuotedMessage, 'text' | 'author'> & { readonly from?: string; readonly fromBotId?: string },
  note: string | undefined,
  noteAuthor: Authority,
): string {
  const meta: Record<string, unknown> = {
    author: message.author,
    ...(message.from === undefined ? {} : { from: message.from }),
    ...(message.fromBotId === undefined ? {} : { fromBotId: message.fromBotId }),
  };
  return [frame('forwarded message', meta, message.text),
    ...(note === undefined ? [] : [frame('forward note', { author: noteAuthor }, note)])].join('\n');
}
/**
 * D5 / D7: the `forward_to_thread` items of one outcome. Only an owner `user` Turn on `main` offers them, and only its own
 * inputs. Capped only by `BOT_TURN_OUTCOME_LIMITS.forwardToThreadMaxItems` (does not spend `open_thread` budget). Each new
 * forward Turn inherits the root and has source `forward`; a repeat of the same message into the same thread is idempotent.
 */
export function applyBotForward(state: ThreadActionState, turn: Turn, outcome: BotTurnOutcome, accept: ThreadAccept,
  now = 0, rootBudget?: RootBudgetPolicy): void {
  outcome.forward_to_thread?.forEach((action, index) => accept('forward_to_thread', () => {
    if (!isMainThread(state, turn.botId, turn.threadId)) throw new ThreadError('not_main_thread', 'Only the main thread can forward messages');
    refuseClosedThread(state, turn);
    if (index >= BOT_TURN_OUTCOME_LIMITS.forwardToThreadMaxItems) {
      throw new ThreadError('forward_limit', `At most ${BOT_TURN_OUTCOME_LIMITS.forwardToThreadMaxItems} forwards per Turn`);
    }
    const message = quotedMessage(state, forwardRef(turn, action.messageRef));
    const target = openThreadOf(state, action.threadId, turn.botId);
    if (target.id === turn.threadId) throw new ThreadError('thread_open', 'A forward goes to another thread');
    const id = forwardTurnId(message.ref, target.id);
    if (Object.hasOwn(state.turns, id)) return;
    if (rootBudgetExhausted(state, turn.root, rootBudget, now)) {
      throw new ThreadError('budget_exhausted', 'Root budget exhausted');
    }
    addTurn(state, { id, root: turn.root, source: 'forward', request: forwardRequest({ ...message, ...forwardAttribution(state, message) }, action.note, 'bot'), botId: turn.botId,
      threadId: target.id, authority: lowerAuthority(turn.authority ?? 'bot', message.author), forwardedFrom: message.ref });
  }));
}
/**
 * #2751 (ADR-057 §7): the `react` items of one outcome, applied at Turn end together with the other outcome actions.
 * Each item idempotently adds one RGI emoji grapheme from this Bot to a live human (owner `user`) input message of
 * `turn`'s own thread, subject to the per-Turn cap (`BOT_TURN_OUTCOME_LIMITS.reactMaxItems`) and the per-message cap
 * (`REACTION_MAX_PER_MESSAGE`).
 */
export function applyBotReact(state: Pick<ThreadActionState, 'threads' | 'reactions' | 'turns'>, turn: Turn, outcome: BotTurnOutcome, accept: ThreadAccept): void {
  outcome.react?.forEach((action, index) => accept('react', () => {
    refuseClosedThread(state, turn);
    if (index >= BOT_TURN_OUTCOME_LIMITS.reactMaxItems) {
      throw new ThreadError('reaction_limit', `At most ${BOT_TURN_OUTCOME_LIMITS.reactMaxItems} reactions per Turn`);
    }
    const emoji = reactionEmoji(action.emoji);
    const ref = reactRef(state, turn, action.messageRef);
    const key = reactionMessageKey(ref);
    const current = Object.hasOwn(state.reactions, key) ? state.reactions[key] : undefined;
    if (current?.includes(emoji)) return;
    if ((current?.length ?? 0) >= REACTION_MAX_PER_MESSAGE) {
      throw new ThreadError('reaction_limit', `At most ${REACTION_MAX_PER_MESSAGE} reactions per message`);
    }
    if (current) current.push(emoji);
    else state.reactions[key] = [emoji];
  }));
}
/**
 * D4b + Improvement #17 owner forward: the message goes to `threadId` of any Bot as a new root `user` Turn.
 * Its authority is the lower of the owner and the message's author, and the note has that authority too.
 * When `target.turnId` is supplied (from the command's request key / Receipt), repeated forwards of the same
 * message with a new note create new Turns instead of silently dropping the note!
 */
export function ownerForward(
  state: ThreadActionState,
  ref: MessageRef,
  target: { botId: string; threadId: string; note?: string; body?: QuotedBody; turnId?: string },
): string {
  const thread = openThreadOf(state, target.threadId, target.botId);
  if (target.note !== undefined && (typeof target.note !== 'string' || !target.note.trim())) throw new ThreadError('invalid_title', 'A forward note is not blank');
  const message = quotedMessage(state, ref, target.body);
  const id = target.turnId ?? forwardTurnId(message.ref, thread.id);
  if (Object.hasOwn(state.turns, id)) return id;
  const authority = lowerAuthority('owner', message.author);
  addTurn(state, { id, root: id, source: 'user', request: forwardRequest({ ...message, ...forwardAttribution(state, message) }, target.note, authority), botId: thread.botId, threadId: thread.id,
    authority, forwardedFrom: message.ref });
  return id;
}
/**
 * D7: the owner opens an `owner` thread. It starts no Turn: its first message goes through `input(..., { threadId })` like
 * every later one, so a thread can exist, close and reopen before any message runs. `requestId` makes it idempotent.
 */
export function openOwnerThread(state: Pick<ThreadsState, 'threads'>, botId: string,
  input: { requestId: string; title: string; provider?: string; providerFallback?: ThreadProviderFallback }, now: number): string {
  return addThread(state, { id: ownerThreadId(botId, input.requestId), botId, title: threadTitle(input.title), origin: 'owner', createdAt: now,
    ...(input.provider === undefined ? {} : { provider: input.provider }),
    ...(input.providerFallback === undefined ? {} : { providerFallback: input.providerFallback }) }).id;
}
/** D8: the thread of one Bot routine, opened when the routine is created. A sealed routine shows no prompt, so its title is fixed. */
export function addRoutineThread(state: Pick<ThreadsState, 'threads'>, botId: string, routineId: string, prompt: string | undefined, now: number): Thread {
  return addThread(state, { id: routineThreadId(botId, routineId), botId, title: prompt === undefined ? 'Routine' : cutTitle(prompt), origin: 'routine', createdAt: now });
}
/** The K4 facts that `closeThread` reads. */
export interface CloseFacts {
  intent(turnId: string): IntentFact | undefined;
  /** The Turn's K4 intent was submitted or has attempt evidence: it runs to its end (D4a). */
  submitted(turnId: string): boolean;
}
/**
 * D4a: closes a thread and disposes of what is open in it. Queued Turns go through cancel disposal: one with no K4
 * intent ends `cancelled` here, and one whose intent was not submitted is in `cancel` for the Host's K4 cancel. A Turn
 * already running finishes. Pending cards expire, the external action of a confirmed card ends as cancelled (ADR-058 D4),
 * open questions close, and the thread's open batch is discarded. `main` refuses, and so does a routine thread whose routine
 * is open (`routineOpen`). A closed thread is a no-op.
 */
export function closeThread(state: ThreadActionState, threadId: string, now: number, facts: CloseFacts, publish: Publish, routineOpen: boolean): { cancel: string[] } {
  const thread = threadOf(state, threadId);
  if (thread.origin === 'main') throw new ThreadError('main_thread', 'The main thread never closes');
  if (thread.state === 'closed') return { cancel: [] };
  if (thread.origin === 'routine' && routineOpen) throw new ThreadError('routine_open', 'End the routine before its thread closes');
  thread.state = 'closed'; thread.closedAt = now;
  delete thread.reopened;
  delete thread.review;
  delete thread.untold;
  discardThreadBatch(state, threadId);
  const inThread = (turnId: string) => Object.hasOwn(state.turns, turnId) && state.turns[turnId]!.threadId === threadId;
  const cancel: string[] = [];
  const waitingTurnIds: string[] = [];
  for (const turn of Object.values(state.turns)) {
    if (turn.threadId !== threadId || turn.conclusion) continue;
    const intent = facts.intent(turn.id);
    // K4 can conclude an intent from a server event or its own timer before K8 syncs the Turn; its session still
    // belongs to this close.
    if (intent && (intent.conclusion || facts.submitted(turn.id))) { waitingTurnIds.push(turn.id); continue; }
    if (intent) { cancel.push(turn.id); continue; }
    turn.status = 'failed'; turn.conclusion = 'cancelled'; turn.cancelReason = 'cancelled';
    stampTurnEnded(state, turn, now, { unstartedCancel: true });
    releaseRootBudget(state, turn.root, turn.id);
    delete turn.blockedReason;
    publish(`bot-turn:${turn.id}`, json({ owner: turn.botId, ...turn }));
    turn.reported = true;
  }
  for (const card of Object.values(state.cards)) {
    if (!inThread(card.turnId)) continue;
    if (card.state === 'pending') card.state = 'expired';
    else if (cardCallDue(card) || cardRunning(card)) {
      cancelCardRun(card, now);
      card.threadClosed = true;
    }
  }
  if (state.pendingCards) {
    for (const pending of Object.values(state.pendingCards)) {
      if (pending.threadId === threadId) delete state.pendingCards[pending.id];
    }
    if (Object.keys(state.pendingCards).length === 0) delete state.pendingCards;
  }
  for (const question of Object.values(state.questions)) if (question.answer === undefined && inThread(question.turnId)) question.closed = true;
  // ADR-057 D7: the session moves to a durable cleanup intent (session unpin + git worktree cleanup), so a closed thread
  // holds none. If a Turn is still running, the intent waits for it to conclude; otherwise it is ready now.
  // The K8 sequence keeps a close, a reopen and a close at the same time apart.
  const cleanupId = hash(['thread-cleanup', threadId, now, ++state.sequence]);
  const session = thread.session ? { ...thread.session } : undefined;
  delete thread.session;
  const cleanups = state.threadCleanups ??= {};
  if (!waitingTurnIds.length) {
    const cleanup: ThreadCleanupIntent = {
      id: cleanupId, botId: thread.botId, threadId, closedAt: now,
      ...(session ? { session } : {}), waitingTurnIds: [], status: 'ready', readyAt: now,
    };
    cleanups[cleanupId] = cleanup;
    publish(`thread-cleanup:${cleanupId}`, json({ owner: thread.botId, ...cleanup }));
  } else {
    cleanups[cleanupId] = {
      id: cleanupId, botId: thread.botId, threadId, closedAt: now,
      ...(session ? { session } : {}), waitingTurnIds, status: 'waiting_turn',
    };
  }
  return { cancel };
}
/**
 * ADR-057 D7: promotes `waiting_turn` cleanup intents to `ready` once every running Turn has concluded. The session of a
 * Turn that ends after the close was already routed to its intent (`recordThreadSession`), never to the thread.
 */
export function settleThreadCleanups(
  state: Pick<ThreadActionState, 'turns' | 'threadCleanups'>,
  now: number,
  publish: Publish,
): ThreadCleanupIntent[] {
  const promoted: ThreadCleanupIntent[] = [];
  for (const cleanup of Object.values(state.threadCleanups ?? {})) {
    if (cleanup.status !== 'waiting_turn') continue;
    if (cleanup.waitingTurnIds.some(id => state.turns[id] && !state.turns[id]!.conclusion)) continue;
    cleanup.status = 'ready';
    cleanup.readyAt = now;
    publish(`thread-cleanup:${cleanup.id}`, json({ owner: cleanup.botId, ...cleanup }));
    promoted.push(cleanup);
  }
  return promoted;
}
/**
 * ADR-057 D4 / D7: records the runtime session that a Turn ended with. The session of a Turn that a close was still waiting
 * for goes to that close's cleanup intent only, so a reopened thread never resumes it; any other binds its open thread.
 */
export function recordThreadSession(state: Pick<ThreadsState, 'threads' | 'threadCleanups'>, turn: Pick<Turn, 'id' | 'threadId'>,
  session: ThreadSession): void {
  const cleanup = closeWaitingOn(state, turn.id);
  if (cleanup) { cleanup.session = session; return; }
  const thread = turn.threadId === undefined ? undefined : state.threads[turn.threadId];
  if (thread?.state === 'open') thread.session = session;
}
/** ADR-057 D7: durable post-close cleanup intents ready for the Host/daemon layer to unpin sessions and remove worktrees. */
export function readyThreadCleanups(state: Pick<ThreadsState, 'threadCleanups'>): ThreadCleanupIntent[] {
  return Object.values(state.threadCleanups ?? {}).filter(cleanup => cleanup.status === 'ready');
}
/** ADR-057 D7: removes a completed cleanup intent once the Host/daemon layer has unpinned and cleaned its worktree. */
export function completeThreadCleanup(state: Pick<ThreadsState, 'threadCleanups'>, cleanupId: string): boolean {
  if (!state.threadCleanups || !Object.hasOwn(state.threadCleanups, cleanupId)) return false;
  delete state.threadCleanups[cleanupId];
  return true;
}
/** ADR-057 D9 / D11: owner command renaming any non-`main` thread. */
export function renameThread(state: Pick<ThreadsState, 'threads'>, threadId: string, title: string): Thread {
  const thread = threadOf(state, threadId);
  if (thread.origin === 'main') throw new ThreadError('main_thread', 'The main thread cannot be renamed');
  thread.title = threadTitle(title);
  return thread;
}
/** ADR-057 D9: thread origins eligible for 7-day idle auto-close (`main` and `routine` never auto-close). */
const AUTO_CLOSE_ORIGINS: ReadonlySet<ThreadOrigin> = new Set(['owner', 'bot']);
const DAY_MS = 86_400_000;

/** ADR-057 D9: shared by the owner inbox and its compare-and-apply command. Park never changes thread status. */
export function threadReview(
  thread: Thread, status: ThreadStatus, endedAt: number | undefined,
): { parked: boolean; endSeq: number; dueAt: number | null } | undefined {
  if (thread.state !== 'open' || !AUTO_CLOSE_ORIGINS.has(thread.origin) || thread.id !== status.threadId) return undefined;
  if (thread.review?.kind === 'park') return { parked: true, endSeq: thread.review.endSeq, dueAt: null };
  if (status.status !== 'ready_for_review' || status.reason?.kind !== 'reply' || endedAt === undefined) return undefined;
  const endSeq = status.reason.seq;
  const dueAt = thread.review?.endSeq === endSeq ? thread.review.until : endedAt + 3 * DAY_MS;
  return { parked: false, endSeq, dueAt };
}

export function applyThreadReview(
  state: ThreadActionState, threadId: string, viewer: string, endSeq: number,
  action: 'close' | 'park' | 'later' | 'resume', now: number,
): boolean {
  const thread = threadOf(state, threadId);
  const status = threadStatus(thread, stateThreadFacts(state, threadId, { viewer }));
  const endedAt = status.reason?.kind === 'reply' ? state.turns[status.reason.turnId]?.endedAt : undefined;
  const entry = threadReview(thread, status, endedAt);
  if (!entry || entry.endSeq !== endSeq || entry.parked !== (action === 'resume')
    || (entry.dueAt !== null && entry.dueAt > now)) return false;
  switch (action) {
    case 'park': thread.review = { kind: 'park', endSeq }; break;
    case 'later': thread.review = { kind: 'later', endSeq, until: now + DAY_MS }; break;
    case 'resume': delete thread.review; thread.idleFrom = now; break;
    case 'close': break; // The caller runs the ordinary close in this transaction.
    default: return false;
  }
  return true;
}

function idleAutoCloseAt(
  state: StateThreadFactsSlice,
  thread: Thread,
  statusOf?: (thread: Thread) => ThreadStatus,
): number | undefined {
  if (thread.state !== 'open' || thread.review?.kind === 'park' || !AUTO_CLOSE_ORIGINS.has(thread.origin)) return undefined;
  const status = statusOf ? statusOf(thread) : threadStatus(thread, stateThreadFacts(state, thread.id));
  if (status.status !== 'idle') return undefined;
  const ended = latestEndedTurn(Object.values(state.turns).filter(turn => turn.threadId === thread.id));
  return ended?.endedAt === undefined ? undefined : Math.max(ended.endedAt, thread.idleFrom ?? 0) + THREAD_AUTO_CLOSE_MS;
}
/** ADR-057 D9: times at which currently `idle` `owner`/`bot` threads reach 7-day auto-close. */
export function autoCloseDue(
  state: StateThreadFactsSlice,
  statusOf?: (thread: Thread) => ThreadStatus,
): number[] {
  const times: number[] = [];
  for (const thread of Object.values(state.threads)) {
    const at = idleAutoCloseAt(state, thread, statusOf);
    if (at !== undefined) times.push(at);
  }
  return times;
}
/**
 * ADR-057 D9: auto-closes open `owner`/`bot` threads that have been `idle` for 7 days (`THREAD_AUTO_CLOSE_MS`),
 * counted from the later of their latest Turn's `endedAt` and `idleFrom`, routing every close through the D7 `closeThread`
 * disposal.
 */
export function autoCloseIdleThreads(
  state: ThreadActionState,
  facts: CloseFacts,
  now: number,
  publish: Publish,
  statusOf?: (thread: Thread) => ThreadStatus,
): { closed: string[]; cancel: string[] } {
  const closed: string[] = [];
  const cancel: string[] = [];
  for (const thread of Object.values(state.threads)) {
    const dueAt = idleAutoCloseAt(state, thread, statusOf);
    if (dueAt === undefined || dueAt > now) continue;
    const disposed = closeThread(state, thread.id, now, facts, publish, false);
    closed.push(thread.id);
    cancel.push(...disposed.cancel);
  }
  return { closed, cancel };
}
/**
 * D4a / D4 / D9: `reopenThread` restores only the thread. A real closed -> open transition restarts its idle clock and marks
 * its next offer fresh with `sessionReset: 'reopen'`; reopening an open thread changes nothing.
 */
export function reopenThread(state: Pick<ThreadsState, 'threads'>, threadId: string, now: number): Thread {
  const thread = threadOf(state, threadId);
  if (thread.state === 'closed') { thread.state = 'open'; delete thread.closedAt; thread.idleFrom = now; thread.reopened = true; }
  return thread;
}
/**
 * Settled #16: clears the main thread's remembered context without deleting messages or threads.
 * Unstarted queued turns stay in `waitingTurnIds`; a running turn finishes without resuming its session.
 */
export function clearMainThreadContext(
  state: Pick<ThreadActionState, 'threads' | 'turns'>,
  threadId: string,
  now: number,
): Thread {
  const thread = threadOf(state, threadId);
  if (thread.origin !== 'main') throw new ThreadError('not_main_thread', 'ClearContext is allowed only on the main thread');
  const waitingTurnIds = Object.values(state.turns)
    .filter((turn) => turn.threadId === threadId && !turn.conclusion && turn.status !== 'processing')
    .map((turn) => turn.id);
  thread.cleared = { at: now, afterOrdinal: thread.lastTurnOrdinal, waitingTurnIds };
  delete thread.session;
  delete thread.sessionSlot;
  return thread;
}

/**
 * D6 + Improvement #9: records the owner's last viewed position of a thread. When `viewedTurnId` is passed,
 * records up to that Turn's `endSeq` so a concurrent newer result is not falsely marked viewed.
 * A view that takes the thread from `ready_for_review` to `idle` starts its idle clock (D9).
 */
export function markThreadViewed(
  state: Pick<ThreadActionState, 'threads' | 'threadViews' | 'sequence'> & StateThreadFactsSlice,
  threadId: string,
  viewer: string,
  now: number,
  viewedTurnId?: string,
): number {
  const thread = threadOf(state, threadId);
  const before = threadStatus(thread, stateThreadFacts(state, threadId)).status;
  const targetSeq = viewedTurnId !== undefined
    ? (state.turns[viewedTurnId]?.threadId === threadId ? state.turns[viewedTurnId]?.endSeq : undefined) ?? state.sequence
    : state.sequence;
  const prior = state.threadViews[threadId]?.[viewer] ?? -1;
  const nextSeq = Math.max(prior, targetSeq);
  (state.threadViews[threadId] ??= {})[viewer] = nextSeq;
  if (before === 'ready_for_review' && threadStatus(thread, stateThreadFacts(state, threadId)).status === 'idle') thread.idleFrom = now;
  return nextSeq;
}
