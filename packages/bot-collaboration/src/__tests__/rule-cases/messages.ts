/** Which turn a message of the owner gets, and until when more messages join it. */
import { personId, turnId } from '../../ids.js';
import {
  type Bot, type Coalesce, DEFAULT_COALESCE, DIRECT_OWNER, type Decision, type Receipt, Refused, type Thread, UnfitError, decideOnce,
  joinableTurn, toCoalesce, turnImages,
} from '../../rules/index.js';
import { mustAsk, orRefused, refusalWords, theOne, threadWhile, written } from '../support/asked.js';
import {
  type BatchRow, type Compare, type Comparison, type InputRow, type NotPorted, type Recorded, type State, type Table, type TurnRow, rowOf, rowsOf,
  words,
} from '../support/recorded.js';
import { type CoalesceRow, batchTurn, coalesceOf, messageOf, newBot } from '../support/rows.js';

function policy({ args: [given, context], result, error }: Recorded<readonly [Partial<CoalesceRow>, number], CoalesceRow>): Comparison {
  return {
    recorded: () => {
      if (error === undefined) return words(result.windowMs, result.maxItems, result.maxBytes);
      const field = (['windowMs', 'maxItems', 'maxBytes'] as const).find(name => error.includes(name));
      return `${field === 'maxItems' ? 'maxMessages' : field} is out of range`;
    },
    here: () => {
      const { windowMs = DEFAULT_COALESCE.windowMs, maxItems = DEFAULT_COALESCE.maxMessages, maxBytes = DEFAULT_COALESCE.maxBytes } = given;
      try {
        const made = toCoalesce({ windowMs, maxMessages: maxItems, maxBytes }, context);
        return words(made.windowMs, made.maxMessages, made.maxBytes);
      } catch (unfit) {
        if (unfit instanceof UnfitError) return unfit.message;
        throw unfit;
      }
    },
  };
}

type Input = Pick<InputRow, 'id' | 'key' | 'request' | 'sender' | 'images'>;

interface Sending {
  readonly state: State;
  readonly bot?: Bot;
  readonly thread: Thread;
  readonly input: Input;
  readonly coalesce: Coalesce | null;
  /** The turn that an earlier request with the same key made, when the state does not hold its message. */
  readonly earlier?: { readonly request: string };
}

/** One more message, as the request that its key names. */
export function send({ state, bot = newBot(), thread, input, coalesce, earlier }: Sending, now: number): Decision | Refused {
  const joinable = joinableTurn(thread, now);
  const batch = joinable === null ? undefined : rowsOf(state.inputBatches).find(({ id }) => id === joinable);
  const known = state.inputs?.[input.id];
  const first = known ?? earlier;
  const receipt: Receipt | null = first
    ? {
      key: input.key,
      answer: { digest: digestOf(first), reply: { kind: 'turn', turn: turnId(known?.batchId ?? input.id) }, at: now, lookAt: now + 1 },
    }
    : null;
  return orRefused(() => decideOnce({ key: input.key, digest: digestOf(input), receipt }, {
    kind: 'send',
    bot,
    thread,
    joinable: batch ? batchTurn(state, batch) : null,
    new: turnId(input.id),
    sender: personId(input.sender),
    audience: DIRECT_OWNER,
    message: messageOf(input, now),
    coalesce,
  }, now));
}

function digestOf({ request }: { readonly request: string }): string {
  return JSON.stringify(request);
}

/** The turn that answers the message. */
export function turnOf(answer: Decision): string {
  const { reply } = answer;
  if (reply.kind !== 'turn') throw new Error(`a message got the reply ${reply.kind}`);
  return reply.turn;
}

interface AdmitArgs {
  readonly input: InputRow;
  readonly now: number;
  readonly policy?: CoalesceRow | null;
  readonly given: { readonly bot?: { readonly busy: boolean } | null; readonly turn?: Pick<TurnRow, 'request'> & { readonly request: string } };
}

function admit({ args, before, after, result, error }: Recorded<AdmitArgs, { readonly id: string }>): Comparison | NotPorted {
  const { input, now, given } = args;
  const isCollecting = ({ batchId = '' }: InputRow) => before.inputBatches?.[batchId]?.state === 'open';
  if ([input, ...rowsOf(before.inputs).filter(isCollecting)].some(({ authority }) => authority === 'bot')) {
    return { notPorted: 'a message with the authority of a Bot' };
  }
  const name = (turn: string) => turn === input.id ? 'own' : 'earlier';
  return {
    recorded: () => {
      if (error !== undefined) return error;
      const batch = after.inputBatches?.[result.id];
      const isRepeated = before.inputs?.[input.id] !== undefined || given.turn !== undefined;
      const messages = isRepeated ? 0 : batch?.inputIds.length ?? 1;
      const images = isRepeated ? 0 : input.images?.length ?? 0;
      return words(name(result.id), messages, batch?.state === 'open' && now < batch.sealAt, 'images', images);
    },
    here: () => {
      // A repeated request comes without the facts of the Bot.
      const thread = threadWhile(given.bot?.busy !== false, before, input.threadId);
      const answer = send({ state: before, thread, input, coalesce: coalesceOf(args.policy), ...(given.turn ? { earlier: given.turn } : {}) }, now);
      if (answer instanceof Refused) return refusalWords(answer.refusal);
      const turn = turnOf(answer);
      if (error === undefined && result.id !== input.id && ![input.id, result.id].includes(turn)) throw new Error(`the message went to ${turn}`);
      const [made] = written(answer, 'turn');
      const messages = made?.source.kind === 'owner' ? made.source.messages.length : 0;
      const canJoin = joinableTurn(written(answer, 'thread')[0] ?? thread, now) === turn;
      return words(name(turn), messages, canJoin, 'images', made ? turnImages(made).length : 0);
    },
  };
}

/** `open` when one more short message would join this batch, `sealed` when it would get its own turn, or the refusal. */
function joining(sending: Omit<Sending, 'input'>, batch: BatchRow, now: number): string {
  const { sender } = rowOf(sending.state.inputs, batch.inputIds[0] ?? '');
  const answer = send({ ...sending, input: { id: 'probe', key: 'probe', request: '', sender } }, now);
  if (answer instanceof Refused) return refusalWords(answer.refusal);
  return turnOf(answer) === batch.id ? 'open' : 'sealed';
}

function openBatches(state: State): readonly BatchRow[] {
  return rowsOf(state.inputBatches).filter(batch => batch.state === 'open');
}

interface SealArgs {
  readonly now: number;
  readonly policy?: CoalesceRow | null;
  readonly bots: Table<{ readonly busy: boolean; readonly archived: boolean } | null>;
}

/** The reasons that hold here too. A row does not say which one it was, but an archived Bot refuses the message. */
const SEALED: Table<string> = { idle: 'sealed', window: 'sealed', policy_off: 'sealed', archived: 'bot_archived' };

function sealDue({ args: { now, bots, policy: limits }, before, after }: Recorded<SealArgs>): Comparison {
  return {
    recorded: () => words(openBatches(before).map(({ id }) => {
      const reason = rowOf(after.inputBatches, id).sealReason ?? 'open';
      return SEALED[reason] ?? reason;
    })),
    here: () => words(openBatches(before).map(batch => {
      // A Bot without facts is gone.
      const { busy, archived } = bots[batch.id] ?? { busy: true, archived: true };
      const thread = threadWhile(busy, before, batch.threadId);
      const bot = newBot(archived ? 'archived' : 'active');
      return joining({ state: before, thread, bot, coalesce: coalesceOf(limits) }, batch, now);
    })),
  };
}

function sealAtBoundary({ args, before, after }: Recorded<{ readonly thread: string }>): Comparison {
  const now = 1300;
  const coalesce = coalesceOf({ windowMs: 60_000, maxItems: 16, maxBytes: 8192 });
  return {
    recorded: () => words(openBatches(before).map(({ id }) => rowOf(after.inputBatches, id).state)),
    here: () => words(openBatches(before).map(batch => {
      const thread = threadWhile(true, before, batch.threadId);
      const event = () => theOne(mustAsk({
        kind: 'trigger', bot: newBot(), thread, new: turnId('event'), request: '', authority: 'owner', audience: DIRECT_OWNER,
      }, now), 'thread');
      return joining({ state: before, thread: batch.threadId === args.thread ? event() : thread, coalesce }, batch, now);
    })),
  };
}

/** A cancel can name a turn, or a message that the turn took. */
function cancelBatch({ args, before, after, result }: Recorded<{ readonly id: string }, { readonly id: string }>): Comparison {
  const now = 1300;
  return {
    recorded: () => words(result.id, openBatches(after).length),
    here: () => {
      // The receipt of a message names its turn.
      const turn = before.inputs?.[args.id]?.batchId ?? args.id;
      const left = openBatches(before).filter(batch => {
        const thread = threadWhile(true, before, batch.threadId);
        const answer = mustAsk({ kind: 'cancel_turn', thread, roots: [], turn: turnId(turn), end: null }, now);
        return joinableTurn(written(answer, 'thread')[0] ?? thread, now) !== null;
      });
      return words(turn, left.length);
    },
  };
}

export const MESSAGES: Table<Compare> = {
  coalescePolicy: policy,
  admitUserInput: admit,
  sealDueBatches: sealDue,
  sealAtBoundary,
  sealBatchForCancel: cancelBatch,
};
