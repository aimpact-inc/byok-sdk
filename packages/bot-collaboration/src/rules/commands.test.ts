import { expect, it } from 'vitest';
import { commandBots, decideCommand, MissingPortError, type Command, type CommandPorts, type CommandScopeState, type CommandState } from './commands';
import { mainThreadId } from './threads';

/** A plain state slice: two Bots, a question and a card of Bot `b`. */
function state(): CommandScopeState {
  return {
    turns: { t: { botId: 'b' }, orphan: { botId: 'gone' } },
    questions: { q: { id: 'q', turnId: 't' }, lost: { id: 'lost', turnId: 'missing' } },
    cards: { c: { turnId: 't' } },
    threads: { [mainThreadId('a')]: { id: mainThreadId('a'), botId: 'a' }, [mainThreadId('b')]: { id: mainThreadId('b'), botId: 'b' } },
    team: { bots: { a: { archived: false }, b: { archived: false } } },
  } as unknown as CommandScopeState;
}

it('names the Bots on whose devices each new command would create work', () => {
  const cases: Array<[Command, string[]]> = [
    [{ kind: 'input', threadId: mainThreadId('a'), key: 'k', request: 'hi', sender: 'owner' }, ['a']],
    [{ kind: 'receive', inbound: 'owner_input', key: 'k', botId: 'b', request: 'hi', sender: 'owner' }, ['b']],
    // An answer and a decided card add a Turn for the Bot of the question's or card's Turn.
    [{ kind: 'answer', questionId: 'q', answer: 'yes' }, ['b']],
    [{ kind: 'decide', cardId: 'c', decision: 'confirmed' }, ['b']],
  ];
  for (const [command, bots] of cases) expect(commandBots(state(), command), command.kind).toEqual(bots);
});

it('names no Bot for an unknown or prototype id, nor for a command that creates no new work', () => {
  const none: Command[] = [
    { kind: 'input', threadId: mainThreadId('missing'), key: 'k', request: 'hi', sender: 'owner' },
    { kind: 'input', threadId: mainThreadId('__proto__'), key: 'k', request: 'hi', sender: 'owner' },
    { kind: 'input', threadId: '__proto__', key: 'k', request: 'hi', sender: 'owner' },
    { kind: 'answer', questionId: 'missing', answer: 'yes' },
    { kind: 'answer', questionId: 'lost', answer: 'yes' },
    { kind: 'answer', questionId: 'constructor', answer: 'yes' },
    { kind: 'decide', cardId: 'missing', decision: 'rejected' },
    { kind: 'decide', cardId: 'toString', decision: 'rejected' },
    { kind: 'outcome', turnId: 't', taskId: 'task', document: {} },
    { kind: 'cancel_turn', turnId: 't' },
    { kind: 'set_main_bot', botId: 'a', mainBot: true },
  ];
  for (const command of none) expect(commandBots(state(), command), JSON.stringify(command)).toEqual([]);
  // A Turn whose Bot is gone names none.
  const slice = state();
  (slice.questions as Record<string, unknown>).q = { id: 'q', turnId: 'orphan' };
  expect(commandBots(slice, { kind: 'answer', questionId: 'q', answer: 'yes' })).toEqual([]);
});

it('refuses an outcome with a typed missing_port error when the Host passes no outcome port, and changes no state', () => {
  const slice = state() as unknown as CommandState, before = structuredClone(slice), out: unknown[] = [];
  const error = (() => {
    try { decideCommand(slice, { kind: 'outcome', turnId: 't', taskId: 'task', document: {} }, { now: () => 0, publish: () => {} }, row => out.push(row)); }
    catch (thrown) { return thrown; }
  })();
  expect(error).toBeInstanceOf(MissingPortError);
  expect(error).toMatchObject({ code: 'missing_port', kind: 'outcome', name: 'MissingPortError', message: 'The Host has no port for outcome' });
  expect(slice).toEqual(before);
  expect(out).toEqual([]);
});
