/** The commands of the owner that go through one door in the recording. */
import { turnId } from '../../ids.js';
import { Refused } from '../../rules/index.js';
import { mustAsk, refusalWords, theOne } from '../support/asked.js';
import { type Compare, type Comparison, type Recorded, type Table, rowOf, words } from '../support/recorded.js';
import { threadOf } from '../support/rows.js';
import { type CardCommand, commandCard } from './cards.js';
import { send, turnOf } from './messages.js';
import { type AnswerCommand, answerQuestion } from './questions.js';
import { lastWords, renameThread } from './threads.js';

type OwnerCommand =
  | { readonly kind: 'rename_thread'; readonly threadId: string; readonly title: string }
  | { readonly kind: 'cancel_turn'; readonly turnId: string }
  | { readonly kind: 'input'; readonly threadId: string; readonly key: string; readonly request: string; readonly sender: string }
  | CardCommand
  | AnswerCommand;

interface Disposition { readonly outcome: 'accepted' | 'refused'; readonly value?: unknown }

type CommandCase<Command> = Recorded<{ readonly command: Command; readonly now: number }, { readonly disposition: Disposition }>;

function command(recorded: CommandCase<OwnerCommand>): Comparison {
  const { args: { command: wanted, now }, before, after, result, error } = recorded;
  switch (wanted.kind) {
    case 'rename_thread': return renameThread(recorded, wanted.threadId, wanted.title);
    case 'cancel_turn': {
      const { turnId: id } = wanted;
      const thread = rowOf(before.turns, id).threadId;
      return {
        recorded: () => words(rowOf(after.turns, id).conclusion, lastWords(threadOf(after, thread).last, [id])),
        here: () => {
          const answer = mustAsk({ kind: 'cancel_turn', thread: threadOf(before, thread), roots: [], turn: turnId(id), end: null }, 0);
          return words(theOne(answer, 'turn_end').ending.kind, lastWords(theOne(answer, 'thread').last, [id]));
        },
      };
    }
    case 'input': {
      const made = () => String(result.disposition.value);
      return {
        recorded: () => error ?? made(),
        here: () => {
          const input = { ...wanted, id: error === undefined ? made() : 'new' };
          const answer = send({ state: before, thread: threadOf(before, wanted.threadId), input, coalesce: null }, now);
          return answer instanceof Refused ? refusalWords(answer.refusal) : turnOf(answer);
        },
      };
    }
    case 'decide':
    case 'cancel_card':
      return commandCard(recorded, wanted, now, error === undefined && result.disposition.outcome === 'accepted');
    case 'answer': return answerQuestion(recorded, wanted, now);
  }
}

export const COMMANDS: Table<Compare> = { commitCommand: command };
