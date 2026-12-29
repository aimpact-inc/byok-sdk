import { describe, expect, it } from 'vitest';
import { cardId, threadId, turnId } from '../ids.js';
import { UnfitError } from '../rules/decision.js';
import type { Turn } from '../rules/turn.js';
import { mail, offerOf, ownerTurn, said, turnOf } from './__tests__/fixtures.js';
import { type Asked, type Opening, name, readAnswer } from './index.js';

const turn = ownerTurn(said('one'), said('two'));
const read = (role: 'main' | 'worker', document: unknown, of: Turn = turn): Asked => readAnswer(of, offerOf({ role }), document);
const schedule = { minute: 0, hour: 9, tz: 'UTC' };

describe('a result', () => {
  it('asks for nothing when there is none', () => {
    const nothing = { note: null, question: null, proposals: [], deeds: [], unfit: [] };
    expect(read('main', undefined)).toEqual(nothing);
    expect(read('main', {})).toEqual(nothing);
    // A night has no result.
    expect(readAnswer(turn, offerOf({ role: 'dream' }), undefined)).toEqual(nothing);
  });

  it('gets its names from the Host, the same ones each time', () => {
    const open = { localId: 'a', title: 'Work', request: 'do it', provider: 'p', reason: 'fast' };
    const document = {
      status_note: 'busy',
      message_thread: [{ threadId: 'a', text: 'more' }, { threadId: 'old', text: 'more' }],
      open_thread: [open],
      retitle_thread: [{ threadId: 'old', title: 'New' }],
    };
    const { note, deeds } = read('main', document);
    expect(note).toBe('busy');
    expect(deeds.map(({ kind }) => kind)).toEqual(['open', 'rename', 'message', 'message']);
    const [opened, renamed, toNew, toOld] = deeds;
    if (opened?.kind !== 'open' || renamed?.kind !== 'rename' || toNew?.kind !== 'message' || toOld?.kind !== 'message') throw new Error('other deeds');
    expect(toNew.thread).toBe(opened.thread);
    expect(opened.thread).not.toBe('a');
    expect([renamed.thread, toOld.thread]).toEqual(['old', 'old']);
    expect(new Set([opened.turn, toNew.turn, toOld.turn]).size).toBe(3);
    // The device sends a result again when it lost the answer.
    expect(read('main', document).deeds).toEqual(deeds);
  });

  it('is done in an order in which each thing is there before it is used', () => {
    const { deeds } = read('main', {
      react: [{ messageRef: '1', emoji: '👍' }],
      message_thread: [{ threadId: 'x', text: 'more' }],
      forward_to_thread: [{ messageRef: '1', threadId: 'x' }],
      retarget_thread: [{ threadId: 'x', provider: 'p', reason: 'fast' }],
      retitle_thread: [{ threadId: 'x', title: 'X' }],
      create_routine: [{ localId: 'r', schedule, prompt: 'look' }],
      update_routine: [{ routineId: 'u', prompt: 'look twice' }],
      cancel_routine: [{ routineId: 'c' }],
      open_thread: [{ localId: 'a', title: 'A', request: 'do it', provider: 'p', reason: 'fast' }],
    });
    expect(deeds.map(deed => deed.kind === 'edit_routine' ? deed.edit.kind : deed.kind))
      .toEqual(['open', 'end', 'change', 'plan', 'rename', 'retarget', 'forward', 'react', 'message']);
    expect(deeds[2]).toEqual({ kind: 'edit_routine', thread: 'u', edit: { kind: 'change', schedule: null, prompt: 'look twice' } });
    expect(deeds[3]).toMatchObject({ schedule, prompt: 'look' });
  });

  it('lets a thread go on with its own work only', () => {
    expect(read('worker', { continue_thread: { request: 'more' } }).deeds).toEqual([{ kind: 'continue', turn: turnId(name('turn', 'continue', 0)), request: 'more' }]);
  });
});

describe('a question', () => {
  const choice = {
    question: 'Go on?', answerKind: 'single_choice', undoable: true, recommended: 'y',
    options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No', consequence: '-' }], expires: { minutes: 5, default: 'n' },
  };

  it('keeps its choice', () => {
    expect(read('worker', { ask_user: choice }).question).toMatchObject({
      kind: 'question',
      text: 'Go on?',
      answers: {
        kind: 'choice', recommended: 'y', undoable: true, default: { option: 'n', afterMs: 300_000 },
        options: [{ id: 'y', label: 'Yes', consequence: null }, { id: 'n', label: 'No', consequence: '-' }],
      },
    });
    expect(read('main', { ask_user: { question: 'Who?', answerKind: 'text' } }).question).toMatchObject({ text: 'Who?', answers: { kind: 'text' } });
  });

  it.each([
    ['recommends no option', { ...choice, recommended: 'x' }],
    ['has a default that is no option', { ...choice, expires: { minutes: 5, default: 'x' } }],
    ['has two options with one id', { ...choice, options: [choice.options[0], choice.options[0]] }],
    ['does not wait long enough', { ...choice, expires: { minutes: 4, default: 'n' } }],
    ['has one option', { ...choice, options: [choice.options[0]] }],
    ['is blank', { question: ' ', answerKind: 'text' }],
  ])('is refused when it %s', (_, ask) => {
    expect(() => read('worker', { ask_user: ask })).toThrow(UnfitError);
  });
});

describe('a message', () => {
  const document = {
    react: [{ messageRef: '2', emoji: '👍' }, { messageRef: '3', emoji: '👍' }],
    forward_to_thread: [{ messageRef: '0', threadId: 'work' }, { messageRef: '1', threadId: 'work', note: 'today' }],
  };

  it('is named by its number in the turn', () => {
    const { deeds, unfit } = read('main', document);
    expect(deeds).toEqual([
      { kind: 'forward', thread: threadId('work'), turn: turnId(name('turn', 'forward', 1)), message: 'id of one', note: 'today' },
      { kind: 'react', turn: turnId('turn'), message: 'id of two', emoji: '👍' },
    ]);
    const why = 'the owner sent no message with this number in this turn';
    expect(unfit.map(line => JSON.parse(line) as unknown)).toEqual([{ messageRef: '0', why }, { messageRef: '3', why }]);
  });

  it('is not there in a turn that the owner did not write', () => {
    const { deeds, unfit } = read('main', document, turnOf({ kind: 'event', request: 'x' }));
    expect(deeds).toEqual([]);
    expect(unfit).toHaveLength(4);
  });
});

describe('a proposal', () => {
  // Blank text can have a meaning for the action.
  const draft = { text: 'é ', n: 1.5, list: [' '] };
  const item = { action: 'mail/send', account: 'a', summary: 'Send it', draft };
  const rule = { action: 'mail/send', account: 'a', reason: 'often' };

  it('names its account and keeps its draft', () => {
    expect(read('worker', { confirmable_action: [item], propose_rule: rule }).proposals).toEqual([
      { id: cardId(name('turn', 'action', 0)), action: 'mail/send', account: 'a', what: { kind: 'action', summary: 'Send it', draft: JSON.stringify(draft) } },
      { id: cardId(name('turn', 'rule', 0)), action: 'mail/send', account: 'a', what: { kind: 'rule', reason: 'often' } },
    ]);
  });

  it('has no account when the action needs none', () => {
    const { account: _account, ...plain } = item;
    const offer = offerOf({ actions: [{ ...mail, hasAccount: false }] });
    expect(readAnswer(turn, offer, { confirmable_action: [plain] }).proposals).toMatchObject([{ account: null }]);
    expect(() => readAnswer(turn, offer, { confirmable_action: [item] })).toThrow(UnfitError);
  });

  it.each<[string, Partial<Opening>, unknown]>([
    ['nobody knows where it happens', {}, { confirmable_action: [{ ...item, account: undefined }] }],
    ['the main thread makes it', { role: 'main' }, { confirmable_action: [item] }],
    ['the action is not offered', {}, { confirmable_action: [{ ...item, action: 'mail/delete' }] }],
    ['there are two of them', {}, { confirmable_action: [item, item] }],
    ['the action has to be asked about each time', { actions: [{ ...mail, isRepeatable: false }] }, { propose_rule: rule }],
  ])('is refused when %s', (_, change, document) => {
    expect(() => readAnswer(turn, offerOf(change), JSON.parse(JSON.stringify(document)))).toThrow(UnfitError);
  });
});

describe('a refused result', () => {
  const open = { localId: 'a', title: 'Work', request: 'do it', provider: 'p', reason: 'fast' };
  const long = 'x'.repeat(161);

  it.each<[string, 'main' | 'worker', unknown]>([
    ['is no object', 'main', 'text'],
    ['has a field that nobody offered', 'main', { working_state: { goal: 'x' } }],
    ['directs others from a thread that works', 'worker', { message_thread: [{ threadId: 'a', text: 'more' }] }],
    ['goes on with the work of the main thread', 'main', { continue_thread: { request: 'more' } }],
    ['opens five threads', 'main', { open_thread: ['a', 'b', 'c', 'd', 'e'].map(localId => ({ ...open, localId })) }],
    ['opens two threads under one name', 'main', { open_thread: [open, open] }],
    ['has a title that is too long', 'main', { open_thread: [{ ...open, title: 'x'.repeat(81) }] }],
    ['has a blank title', 'main', { retitle_thread: [{ threadId: 'a', title: ' ' }] }],
    ['has a word for an emoji', 'main', { react: [{ messageRef: '1', emoji: 'ok' }] }],
    ['reacts four times', 'main', { react: ['👍', '👎', '🎉', '👀'].map(emoji => ({ messageRef: '1', emoji })) }],
    ['forwards a message twice to one thread', 'main', { forward_to_thread: [{ messageRef: '1', threadId: 'a' }, { messageRef: '1', threadId: 'a' }] }],
    ['changes nothing of a routine', 'main', { update_routine: [{ routineId: 'r' }] }],
    ['plans the 31st of April', 'main', { create_routine: [{ localId: 'r', prompt: 'x', schedule: { ...schedule, dayOfMonth: 31, month: 4 } }] }],
    ['plans in no time zone', 'main', { create_routine: [{ localId: 'r', prompt: 'x', schedule: { ...schedule, tz: 'bad/zone' } }] }],
    ['has an id that is too long for the contract', 'main', { retitle_thread: [{ threadId: long, title: 'x' }] }],
    // The contract takes both.
    ['has an id that is too long for a thread', 'main', { retitle_thread: [{ threadId: long.slice(0, 129), title: 'x' }] }],
    ['has an id with a character that no id has', 'main', { cancel_routine: [{ routineId: 'a b' }] }],
  ])('%s', (_, role, document) => {
    expect(() => read(role, document)).toThrow(UnfitError);
  });

  it('comes from an offer that asked for none', () => {
    expect(() => readAnswer(turn, offerOf({ role: 'dream' }), {})).toThrow(UnfitError);
  });

  it('says where it breaks the contract, and does not repeat the words of the model', () => {
    expect(() => read('main', { react: [{ messageRef: '1', emoji: 'secret' }] })).toThrow('/react/0/emoji: Reaction must be one RGI emoji grapheme');
  });
});
