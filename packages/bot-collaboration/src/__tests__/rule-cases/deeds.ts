/** What a turn does by itself: it opens, directs, renames and goes on with threads, forwards and reacts. */
import { isDeepStrictEqual } from 'node:util';
import { canonical } from '@byok-sdk/kernel';
import { botId, questionId, threadId, turnId } from '../../ids.js';
import {
  type Bot, DEFAULT_LIMITS, DIRECT_OWNER, type Decision, type Deed, type Quote, type Reactions, type Source, type Thread, type Title, type Turn,
  UnfitError, isOpen, toTitle,
} from '../../rules/index.js';
import { endOfRun, endedWith, mustAsk, success, theOne, written } from '../support/asked.js';
import {
  type Compare, type Comparison, type NotPorted, type PolicyRow, type Recorded, type SaidRow, type State, type Table, type TurnRow, rowsOf, words,
} from '../support/recorded.js';
import { OWNER, messageOf, newBot, rootOf, rootWords, runningTurn, threadOf } from '../support/rows.js';
import { limitsOf } from './budgets.js';

interface Item {
  readonly threadId?: string;
  readonly title?: string;
  readonly provider?: string;
  readonly reason?: string;
  readonly request?: string;
  readonly text?: string;
  readonly messageRef?: string;
  readonly note?: string;
  readonly emoji?: string;
}

interface DeedArgs {
  readonly turn: Pick<TurnRow, 'id' | 'botId' | 'threadId' | 'root' | 'authority' | 'source'>;
  readonly items: readonly Item[];
  readonly said?: readonly SaidRow[];
  /** How many threads of the Bot are active. */
  readonly active: number;
  readonly providers: readonly string[];
  readonly autonomy?: Bot['mode'];
  readonly budget?: PolicyRow;
  readonly now?: number;
}

function deeds(recorded: Recorded<DeedArgs>): Comparison | NotPorted {
  const { rule, args, before, after } = recorded;
  const { notes = [] } = after;
  const newTurns = rowsOf(after.turns);
  if (args.budget?.maxCost !== undefined) return { notPorted: 'cost limits' };
  if (notes.includes('invalid_emoji')) return { notPorted: 'an emoji that is not one' };
  if (['applyOpenThread', 'applyMessageThread'].includes(rule) && newTurns.length === 0 && notes[0] === 'ok') {
    return { notPorted: 'a result that is applied twice' };
  }
  const wanted = args.items.map((item, place) => deedOf(rule, place, item, args.said ?? []));
  // Both sides show the threads that the decision writes, so both need it.
  const decided = once(() => decideDeeds(recorded, wanted.filter(deed => deed !== null)));
  if (rule === 'applyBotForward' && isDeepStrictEqual(notes, ['ok']) && newTurns.length === 0) {
    return {
      recorded: () => 'no second turn',
      here: () => written(decided(), 'turn').length > 0 ? 'a second turn' : 'no second turn',
    };
  }
  const nameOf = (id: string) => before.threads?.[id] === undefined ? 'new' : id;
  const shown = (thread: Thread) => {
    const { id, title, provider, providerReason, replaces, origin } = thread;
    return words('thread', nameOf(id), [title], provider, providerReason, replaces, origin.kind === 'bot', isOpen(thread));
  };
  return {
    recorded: () => {
      // The commit always writes the thread of the turn, and other threads only when they change.
      const isWritten = (id: string) => written(decided(), 'thread').some(thread => thread.id === id);
      const threads = Object.entries(after.threads ?? {})
        .filter(([id, row]) => nameOf(id) === 'new' || isWritten(id) || !isDeepStrictEqual(before.threads?.[id], row));
      return words(
        notes.map(note => NOT_DONE[note] ?? note),
        newTurns.map(turn => turnWords(
          nameOf(turn.threadId), turn, args.said ? framedWords(turn, args.said, args.items) : words([turn.request]),
        )).sort(),
        threads.map(([id]) => shown(threadOf(after, id))).sort(),
        rootWords(rootOf(args.turn.root, after.budget)),
        reactionWords(after),
      );
    },
    here: () => {
      const decision = decided();
      const { refused } = theOne(decision, 'turn_end');
      const became = wanted.map(deed => {
        if (deed === null) return 'not_valid';
        return refused.find(denied => denied.wanted.kind === 'deed' && isDeepStrictEqual(denied.wanted.deed, deed))?.why ?? 'ok';
      });
      return words(
        became,
        written(decision, 'turn').map(turn => turnWords(nameOf(turn.thread), turn, requestWords(turn.source))).sort(),
        written(decision, 'thread').map(shown).sort(),
        // The cases of `recordThreadTurnReport` are about the news.
        rootWords({ ...theOne(decision, 'root'), reports: null }),
        reactionWords(written(decision, 'reactions').reduce(withReactions, before)),
      );
    },
  };
}

function turnWords(thread: string, { ordinal, root, authority }: Pick<TurnRow, 'ordinal' | 'root' | 'authority'> | Turn, request: string): string {
  return words('turn', thread, ordinal, root, authority, request);
}

function once<Value>(make: () => Value): () => Value {
  let made: { readonly value: Value } | null = null;
  return () => (made ??= { value: make() }).value;
}

/** The end of the turn with these deeds. */
function decideDeeds({ args, before, after }: Recorded<DeedArgs>, given: readonly Deed[]): Decision {
  const { turn, said = [], now = 0 } = args;
  const ownSaid = said.find(({ id }) => id === turn.id);
  const by: Turn = {
    id: turnId(turn.id),
    thread: threadId(turn.threadId),
    root: turnId(turn.root),
    ordinal: 1,
    authority: turn.authority,
    audience: DIRECT_OWNER,
    source: ownSaid ? sourceOf(ownSaid) : sourceWithout(turn.source),
  };
  const threads = rowsOf(before.threads).map(row => {
    const thread = threadOf(before, row.id);
    return row.botId === turn.botId ? thread : { ...thread, bot: botId(row.botId) };
  });
  const own = threads.find(({ id }) => id === by.thread);
  if (!own) throw new Error('the case has no thread of the turn');
  // The case has the answer of the Host about the picked model only in the thread that got it.
  const opened = rowsOf(after.threads).filter(({ id }) => before.threads?.[id] === undefined);
  return mustAsk(endOfRun({ ...own, running: runningTurn(turn.id, turn.root) }, endedWith(success({ deeds: given })), {
    bot: { ...newBot(), mode: args.autonomy ?? 'auto' },
    root: rootOf(turn.root, before.budget),
    turn: by,
    reach: {
      threads,
      reacted: said.map(row => ({
        turn: { ...by, id: turnId(row.id), thread: threadId(row.threadId), source: sourceOf(row) }, reactions: reactionsIn(before, row.id),
      })),
      routines: [],
      openRoutines: null,
      active: args.active,
      providers: args.providers,
      replaces: opened.find(({ providerFallback }) => providerFallback !== undefined)?.providerFallback ?? null,
      limits: limitsOf(args.budget, DEFAULT_LIMITS),
    },
  }), now);
}

/** What a turn holds when the case has no messages of it. */
function sourceWithout(source: string): Source {
  switch (source) {
    case 'user': return { kind: 'owner', sender: OWNER, messages: [] };
    case 'answer': return { kind: 'answer', question: questionId('q') };
    default: return { kind: 'bot', thread: threadId('t'), turn: turnId('t'), request: '' };
  }
}

/** The messages of a turn, or what it quotes. */
export function sourceOf({ source, forwardedFrom, messages }: SaidRow): Source {
  if (forwardedFrom) {
    return { kind: 'forward', note: null, quote: { turn: turnId('t'), authority: 'bot', said: { kind: 'reply', bot: newBot().id, text: '' } } };
  }
  if (source !== 'user') return { kind: 'event', request: '' };
  return { kind: 'owner', sender: OWNER, messages: messages.map(({ id, text }) => messageOf({ key: id, request: text }, 0)) };
}

/** `null` for a deed that is not valid. */
function deedOf(rule: string, place: number, item: Item, said: readonly SaidRow[]): Deed | null {
  const { threadId: id = '', title = '', provider = '', reason = '', request = '', text = '', emoji = '' } = item;
  const { messageRef: message = '', note = null } = item;
  const turn = turnId(`new ${place}`);
  switch (rule) {
    case 'applyOpenThread': return ifTitle(title, valid => (
      { kind: 'open', thread: threadId(`new ${place}`), turn, title: valid, provider, reason, request }
    ));
    case 'applyRetitleThread': return ifTitle(title, valid => ({ kind: 'rename', thread: threadId(id), title: valid }));
    case 'applyRetargetThread': return { kind: 'retarget', thread: threadId(id), provider, reason };
    case 'applyMessageThread': return { kind: 'message', thread: threadId(id), turn, text };
    case 'applyContinueThread': return { kind: 'continue', turn, request };
    case 'applyBotForward': return { kind: 'forward', thread: threadId(id), turn, message, note };
    case 'applyBotReact': {
      const of = said.find(({ messages }) => messages.some(each => each.id === message));
      return { kind: 'react', turn: turnId(of?.id ?? 'nobody'), message, emoji };
    }
    default: throw new Error(`no deed for ${rule}`);
  }
}

function ifTitle(title: string, deed: (title: Title) => Deed): Deed | null {
  try {
    return deed(toTitle(title));
  } catch (unfit) {
    if (unfit instanceof UnfitError) return null;
    throw unfit;
  }
}

/** The words of the recording for a deed that was not done, as the words here. */
const NOT_DONE: Table<string> = {
  observed: 'only_observes',
  not_main_thread: 'only_main',
  'Coordinator main Turn cannot continue its thread': 'main_thread',
  thread_open: 'main_thread',
  thread_bot_mismatch: 'no_thread',
  provider_unavailable: 'no_provider',
  bot_active_thread_limit: 'too_many_threads',
  thread_budget_exhausted: 'limit_reached',
  thread_message_budget_exhausted: 'limit_reached',
  'Continuation budget is 4': 'limit_reached',
  'Root continuation budget is 16': 'limit_reached',
  forward_limit: 'limit_reached',
  reaction_limit: 'limit_reached',
  not_forwardable: 'no_message',
  not_reactable: 'no_message',
  invalid_title: 'not_valid',
};

function reactionsIn(state: State, turn: string): Reactions | null {
  const to = state.reactions?.[turn];
  return to ? { turn: turnId(turn), to: Object.entries(to).map(([message, emojis]) => ({ message, emojis })) } : null;
}

function withReactions(state: State, { turn, to }: Reactions): State {
  return { ...state, reactions: { ...state.reactions, [turn]: Object.fromEntries(to.map(({ message, emojis }) => [message, emojis])) } };
}

function reactionWords(state: State): string {
  return canonical(state.reactions ?? {});
}

function requestWords(source: Source): string {
  switch (source.kind) {
    case 'bot': return words([source.request]);
    case 'forward': return quoteWords(source.quote, source.note);
    default: throw new Error(`a deed made a turn of ${source.kind}`);
  }
}

export function quoteWords({ turn, said }: Quote, note: string | null): string {
  return said.kind === 'message'
    ? words(said.message.id, 'of', turn, [said.message.text], [note])
    : words('its reply of', turn, [said.text], [note]);
}

/** The same for a recorded turn, which has the texts in frames. Without one of them it throws. */
export function framedWords(turn: TurnRow, said: readonly SaidRow[], items: readonly Item[]): string {
  const { turnId: from = '', inputId } = turn.forwardedFrom ?? {};
  const message = said.filter(({ id }) => id === from).flatMap(({ messages }) => messages).find(({ id }) => id === inputId);
  const note = items.find(item => item.threadId === turn.threadId)?.note ?? null;
  if (!message) throw new Error('nobody said what the turn quotes');
  for (const text of [message.text, ...note === null ? [] : [note]]) {
    if (!turn.request?.includes(`\n${text}\n---`)) throw new Error(`the turn does not hold: ${text}`);
  }
  return words(message.id, 'of', from, [message.text], [note]);
}

export const DEEDS: Table<Compare> = {
  applyOpenThread: deeds,
  applyMessageThread: deeds,
  applyContinueThread: deeds,
  applyRetitleThread: deeds,
  applyRetargetThread: deeds,
  applyBotForward: deeds,
  applyBotReact: deeds,
};
