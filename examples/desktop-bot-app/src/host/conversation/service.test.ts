/** What the owner sees and does, over real files. The test plays the window and the device. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ThreadId, botId, threadId } from '@byok-sdk/bot-collaboration';
import { asksOf } from '@byok-sdk/bot-collaboration/rules';
import { MOST_RESIDENT_BYTES } from '@byok-sdk/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotsStage, greeting } from '../../test/bots-stage.test-support.ts';
import { seedReport, testCaller } from '../../test/report-store.test-support.ts';
import { type CardFace, mainThread } from '../bots/contract.ts';
import { runWithBridgeCallerOrigin } from '../connect/caller-origin.ts';
import { DEFAULT_GENUI_RUNTIME } from '../genui/config.ts';
import { FINANCE_GENUI_RUNTIME } from '../genui/finance-assembly.ts';
import { INSTALL_PLUGIN_ACTION } from '../plugins/creator-protocol.ts';
import { writeRenderedWidget } from '../widgets/service.ts';
import { ConversationService } from './service.ts';
import type { ConversationItem } from './view.ts';

const [BOT, OTHER] = [botId('writer'), botId('reader')];
const MAIN = mainThread(BOT);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let stage: BotsStage;
let service: ConversationService;
let homes: string;
/** What the owner sees of the cards of the actions `greet`, `acme/greet` and `install_plugin`. */
let face: CardFace | null;

beforeEach(async () => {
  homes = await mkdtemp(path.join(tmpdir(), 'desktop-homes-'));
  face = { subject: { kind: 'secret', name: 'KEY' }, undoability: 'undoable' };
  stage = await BotsStage.open(deps => ['greet', 'acme/greet', INSTALL_PLUGIN_ACTION].map(name => ({ ...greeting([name])(deps), face: () => face })));
  open();
  await stage.bot();
});
afterEach(async () => {
  service.close();
  await stage.dispose();
  await rm(homes, { recursive: true, force: true });
});

function open(more: Partial<ConstructorParameters<typeof ConversationService>[0]> = {}): void {
  const { host, store, bots: { roster, product, actions } } = stage;
  service = new ConversationService({
    host, store, roster, product, board: stage.board(), groups: actions.groups, genui: DEFAULT_GENUI_RUNTIME, isWatchHit: () => false, onDraft: () => {}, changed: () => {},
    brand: { roles: [] }, providers: () => [], agentHomes: homes, checkToolsets: () => undefined, newBotDefaults: () => ({ toolsets: [], skills: [] }),
    models: () => [{ id: 'claude', label: 'Claude Code', runtime: 'claude', keyProfile: false, mcpToolsets: true, skills: true, resources: true }],
    hasResources: () => false, archived: async () => {}, deviceName: 'mac', topicNeedsYou: async () => [], ...more,
  });
}

const send = (text: string, thread: string = MAIN, bot: string = BOT, actionId = text) => service.send({ actionId, botId: bot, threadId: thread, text });
async function chat(thread: ThreadId = MAIN, bot: string = BOT) {
  const { thread: view } = await service.view({ botId: bot, threadId: thread });
  if (view === undefined) throw new Error(`The window does not show ${thread}`);
  return view;
}
const rows = async (thread?: ThreadId, bot?: string): Promise<readonly ConversationItem[]> => (await chat(thread, bot)).items;
const railOf = async (bot: string = BOT) => (await service.view({ botId: null, threadId: null })).bots.find(({ id }) => id === bot);
const refused = (code: string) => ({ code: 'invalid_params', message: expect.stringMatching(new RegExp(`^${code}: `, 'u')) });

describe('a chat', () => {
  it('shows a message, the work, the answer with the next messages, and the same in the rail', async () => {
    const { turnId } = await send('How was the quarter?');
    const { attempt } = await stage.running(MAIN);
    expect(await chat()).toMatchObject({
      items: [{ kind: 'input', key: `i${turnId}/0`, text: 'How was the quarter?', forwardable: true, reactions: [] }, { kind: 'working', turnId, taskId: attempt }],
      cancellable: [turnId],
    });
    expect(await railOf()).toMatchObject({ state: 'working', last: { kind: 'input', text: 'How was the quarter?' } });

    await stage.finish(MAIN, { text: 'Revenue rose 62%.\n\n<!-- next: Compare with AMD | Show the cash -->' });
    expect(await chat()).toMatchObject({
      items: [{ kind: 'input' }, { kind: 'reply', key: `a${turnId}`, text: 'Revenue rose 62%.', suggestions: ['Compare with AMD', 'Show the cash'], forwardable: true }],
      cancellable: [],
    });
    expect(await railOf()).toMatchObject({ state: 'idle', last: { kind: 'reply', text: 'Revenue rose 62%.' } });
  });

  it('folds what stands above the last clear', async () => {
    await send('Old');
    await stage.finish(MAIN);
    await service.clear({ actionId: 'clear', botId: BOT, threadId: MAIN });
    expect(await railOf()).toMatchObject({ last: { kind: 'clear' } });
    await send('New');
    expect((await rows()).map(row => [row.kind, 'folded' in row ? row.folded : null])).toEqual([
      ['input', true], ['reply', true], ['clear', null], ['input', false], ['working', null],
    ]);
  });

  it('shows how a turn ended that has no answer', async () => {
    const { turnId } = await send('Write');
    await stage.fail(MAIN, { class: 'process_failed' }, 'the runtime ended');
    expect((await rows()).at(-1)).toMatchObject({ kind: 'ended', end: { turnId, conclusion: 'failed', reason: 'the runtime ended' } });
    const other = await send('Again');
    expect(await service.cancel({ turnId: other.turnId })).toEqual({ turnId: other.turnId, result: 'cancelled' });
    expect((await rows()).at(-1)).toMatchObject({ kind: 'ended', end: { conclusion: 'cancelled' } });

    const hidden = await send('Work behind the scenes');
    const reason = 'pi_background_unavailable: Pi cannot do this here';
    await stage.running(MAIN);
    await stage.fail(MAIN, { class: 'process_failed' }, reason);
    expect((await rows()).at(-1)).toMatchObject({ kind: 'ended', end: { turnId: hidden.turnId, conclusion: 'failed', reason, backgroundUnavailable: true } });

    const declined = await send('Read this');
    await stage.decline(MAIN, 'coordinator_unsupported');
    expect((await rows()).at(-1)).toMatchObject({ kind: 'ended', end: { turnId: declined.turnId, conclusion: 'declined', reason: 'coordinator_unsupported' } });
  });

  it('shows a question with its answer, of the owner or of the time', async () => {
    const ask = async (text: string) => {
      await send(text);
      return stage.finish(MAIN, { result: { ask_user: {
        question: 'Deploy now?', answerKind: 'single_choice', recommended: 'no', undoable: false, expires: { minutes: 15, default: 'no' },
        options: [{ id: 'yes', label: 'Yes', consequence: 'Pushes live' }, { id: 'no', label: 'No' }],
      } } });
    };
    const { end } = await ask('First');
    const [question] = (await rows()).filter(({ kind }) => kind === 'question');
    expect(question).toMatchObject({
      question: {
        question: 'Deploy now?', answerKind: 'single_choice', recommended: 'no', undoable: false, expires: { minutes: 15, default: 'no' },
        options: [{ id: 'yes', label: 'Yes', consequence: 'Pushes live' }, { id: 'no', label: 'No' }],
      },
      expiresAt: (end?.at ?? 0) + 15 * MINUTE,
    });
    expect(question).not.toHaveProperty('answer');
    expect(await railOf()).toMatchObject({ state: 'waiting' });
    const answer = (value: string) => service.act({ botId: BOT, itemKey: question?.key, action: 'answer', actionKey: 'k', values: { answer: value } });
    await expect(answer('maybe')).rejects.toMatchObject(refused('invalid_answer'));
    await answer('yes');
    expect((await rows()).find(({ kind }) => kind === 'question')).toMatchObject({ answer: 'yes', answeredBy: 'owner' });
    await stage.finish(MAIN);

    await ask('Second');
    await stage.advance(15 * MINUTE);
    expect((await rows()).findLast(({ kind }) => kind === 'question')).toMatchObject({ answer: 'no', answeredBy: 'expiry' });
  });

  it('is there also for an old thread that the list has left out', async () => {
    const old = await stage.thread('old');
    for (let count = 0; count < 200; count += 1) {
      stage.clock.advance(1);
      await stage.thread(`t${count}`);
    }
    expect((await service.view({ botId: BOT, threadId: null })).bot?.groups[0]).toMatchObject({ status: 'idle', total: 201 });
    expect((await chat(old)).thread).toMatchObject({ id: old, title: 'old' });
    expect((await service.view({ botId: BOT, threadId: 'nothing' })).thread).toBeUndefined();
    expect((await service.view({ botId: BOT, threadId: mainThread(OTHER) })).thread).toBeUndefined();
  });
});

describe('a thread', () => {
  it('takes a message once, and says why it takes none', async () => {
    const { threadId: thread } = await service.openThread({ requestId: 'open', botId: BOT, title: 'Work' });
    expect(await service.openThread({ requestId: 'open', botId: BOT, title: 'Work' })).toEqual({ threadId: thread });
    const first = await send('Write', thread);
    expect(await send('Write', thread)).toEqual(first);
    await stage.bot(OTHER);
    await expect(send('Hi', thread, OTHER)).rejects.toMatchObject(refused('thread_bot_mismatch'));
    await expect(send('Hi', 'nothing')).rejects.toMatchObject(refused('thread_not_found'));
    await expect(service.openThread({ requestId: 'long', botId: BOT, title: 'x'.repeat(81) })).rejects.toMatchObject(refused('invalid_title'));
    await expect(service.openThread({ requestId: 'gone', botId: BOT, title: 'Work', provider: 'gone' })).rejects.toMatchObject(refused('provider_unavailable'));
    await expect(service.closeThread({ threadId: MAIN })).rejects.toMatchObject(refused('main_thread'));
    await service.closeThread({ threadId: thread });
    await expect(send('More', thread)).rejects.toMatchObject(refused('thread_closed'));
    await expect(service.openThread({ requestId: 'nobody', botId: 'nobody', title: 'Work' })).rejects.toThrow('Unknown Bot nobody');
  });

  it('is opened with its first message in one step, and once', async () => {
    const request = { requestId: 'plan', botId: BOT, newThreadTitle: 'Plans', text: 'Plan it', send: true };
    const prepared = await service.prepare(request);
    expect(await rows(threadId(prepared.threadId))).toMatchObject([{ kind: 'input', text: 'Plan it' }, { kind: 'working', turnId: prepared.turnId }]);
    expect(await service.prepare(request)).toEqual(prepared);
  });

  it('goes on with its turn after a clear, and the turn reaches nothing from before it', async () => {
    service.close();
    open({ genui: FINANCE_GENUI_RUNTIME });
    await send('Draw');
    const { attempt, offer: { agentRef } } = await stage.running(MAIN);
    const caller = async () => (await stage.callers.running(attempt, agentRef))!;
    const draw = async (replaces?: `w${number}`) =>
      writeRenderedWidget(stage.store, await caller(), { component: 'progress', props: { label: 'Work', value: 1 }, ...(replaces === undefined ? {} : { replaces }) });
    const { widgetId, reportId } = seedReport(stage.store, await caller());
    stage.clock.advance(1);
    await service.clear({ actionId: 'clear', botId: BOT, threadId: MAIN });
    stage.clock.advance(1);

    expect(await draw(widgetId)).toMatchObject({ ok: false, failure: { error: 'WIDGET_NOT_FOUND' } });
    expect(stage.store.widgetSource(BOT, widgetId, (await caller()).clearedAt)).toMatchObject({ folded: true });
    expect(stage.store.visibleReport(await caller(), reportId)).toBeUndefined();
    expect(await draw()).toEqual({ ok: true, value: { id: 'w2', rev: 1 } });
    expect(await draw('w2')).toEqual({ ok: true, value: { id: 'w2', rev: 2 } });
    const drawn = (await rows()).flatMap(row => row.kind === 'widget' || row.kind === 'report' ? [[row.key, row.folded]] : []);
    expect(Object.fromEntries(drawn)).toEqual({ w1: true, r1: true, w2: false });

    await stage.finish(MAIN, { text: 'Drawn.' });
    expect((await rows()).find(({ kind }) => kind === 'reply')).toMatchObject({ text: 'Drawn.', folded: true });
  });

  it('that is not the main one takes no clear', async () => {
    const { threadId: thread } = await service.openThread({ requestId: 'open', botId: BOT, title: 'Work' });
    await expect(service.clear({ actionId: 'clear', botId: BOT, threadId: thread })).rejects.toMatchObject(refused('not_main_thread'));
  });

  it('gets the words of the owner and of a Bot along with his note, once for each press', async () => {
    await stage.bot(OTHER);
    const { turnId } = await send('Look at this');
    await stage.finish(MAIN, { text: 'BYD leads.\n<!-- next: More -->' });
    const forward = (actionId: string, itemKey: string, note?: string) =>
      service.forward({ actionId, botId: BOT, threadId: MAIN, itemKey, toBotId: OTHER, toThreadId: mainThread(OTHER), ...(note === undefined ? {} : { note }) });
    const sent = await forward('first', `a${turnId}`, 'Check it');
    expect(await forward('first', `a${turnId}`, 'Check it')).toEqual(sent);
    const again = await forward('again', `a${turnId}`, 'Check it');
    expect(again).not.toEqual(sent);
    await forward('other', `i${turnId}/0`);
    const from = { botId: BOT, threadId: MAIN, title: null };
    expect((await rows(mainThread(OTHER), OTHER)).filter(({ kind }) => kind === 'prompt')).toMatchObject([
      { key: `p${sent.turnId}`, origin: 'forward', text: 'BYD leads.', forward: { author: 'bot', from, note: 'Check it' } },
      { key: `p${again.turnId}`, origin: 'forward', text: 'BYD leads.', forward: { author: 'bot', from, note: 'Check it' } },
      { origin: 'forward', text: 'Look at this', forward: { author: 'owner', from } },
    ]);
    for (const itemKey of [`i${turnId}/1`, 'inothing/0', 'w1', '']) await expect(forward(`no ${itemKey}`, itemKey)).rejects.toMatchObject({ code: 'invalid_params' });
    expect((await chat()).forwardTargets).toEqual([{ botId: OTHER, threadId: mainThread(OTHER), title: null }]);
  });

  it('that a Bot opened shows its task, stands under the answer, and reports to the main thread', async () => {
    await send('Compare the makers');
    await stage.finish(MAIN, { result: { open_thread: [{ localId: 'a', title: 'Makers', request: 'Compare three', provider: 'claude:opus', reason: 'It is long' }] } });
    const receipt = (await rows()).at(-1);
    if (receipt?.kind !== 'threads') throw new Error('No thread stands under the answer');
    const [thread] = receipt.threads;
    if (thread === undefined) throw new Error('The answer names no thread');
    expect(thread).toMatchObject({ title: 'Makers', origin: 'bot' });
    expect(await rows(threadId(thread.id))).toMatchObject([{ kind: 'prompt', origin: 'thread_open', text: 'Compare three' }, { kind: 'working' }]);
    await stage.finish(threadId(thread.id), { text: 'BYD leads.' });
    await stage.advance(MINUTE);
    expect((await rows()).find(({ kind }) => kind === 'prompt')).toMatchObject({
      origin: 'thread_report', text: 'BYD leads.', reports: [{ threadId: thread.id, title: 'Makers', status: 'ready_for_review', summary: 'BYD leads.' }],
    });
  });

  it('asks what to do with a result that nobody looked at, until the owner parks it', async () => {
    const thread = await stage.thread('work');
    await send('Write', thread);
    const { end } = await stage.finish(thread);
    const inbox = async () => {
      const { reviews, nextReviewAt } = await service.view({ botId: null, threadId: null });
      return { reviews, nextReviewAt };
    };
    expect(await inbox()).toEqual({ reviews: undefined, nextReviewAt: (end?.at ?? 0) + 3 * DAY });
    await stage.advance(3 * DAY);
    const row = { threadId: thread, botId: BOT, title: 'work', endSeq: end?.at };
    expect(await inbox()).toEqual({ reviews: [{ ...row, parked: false }], nextReviewAt: undefined });
    const review = (action: string, endSeq = end?.at) => service.reviewThread({ threadId: thread, endSeq, action });
    expect(await review('park', (end?.at ?? 0) - 1)).toBe(false);
    expect(await review('park')).toBe(true);
    expect((await inbox()).reviews).toEqual([{ ...row, parked: true }]);
    expect(await review('resume')).toBe(true);
    expect((await inbox()).reviews).toEqual([{ ...row, parked: false }]);
    expect(await review('close')).toBe(true);
    expect((await inbox()).reviews).toBeUndefined();
  });
});

describe('a new Bot', () => {
  const WRITER = { id: BOT, name: 'Writer', role: 'Writes', persona: 'Be short.', model: 'claude' };
  const save = (more: object, checkSkills: Parameters<ConversationService['saveBot']>[1] = () => undefined) => service.saveBot({ ...WRITER, ...more }, checkSkills);

  it('is saved only when all of it has the right form', async () => {
    service.close();
    open({ brand: { roles: [{ id: 'editor' }] } });
    const before = stage.store.bots();
    const seventeen = Array.from({ length: 17 }, (_, index) => `tool-${index}`);
    for (const wrong of [
      { id: 'new' }, { id: 'new', autonomy: 'manual' }, { persona: 5 }, { toolsets: seventeen, toolsetsRevision: '1' }, { toolsets: ['a'] },
      { skills: ['review', 'review'], skillsRevision: '1' }, { skills: [] }, { preset: '' }, { preset: 'nobody' }, { preset: 42 }, { preset: 'editor\uD800' },
    ]) await expect(save(wrong), JSON.stringify(wrong)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(save({ model: 'gone' })).rejects.toThrow('Unavailable model: gone');
    await expect(save({ id: 'new', autonomy: 'auto', model: 'gone' })).rejects.toThrow('Unavailable model: gone');
    expect(stage.store.bots()).toEqual(before);

    expect(await save({ id: 'new', persona: '', autonomy: 'observe', toolsets: seventeen.slice(1), toolsetsRevision: '1' })).toBeNull();
    expect(stage.store.bot('new')).toMatchObject({ persona: '', toolsets: seventeen.slice(1).sort() });
  });

  it('keeps the role that it was made from when the owner edits it, also when the app does not offer that role any more', async () => {
    service.close();
    open({ brand: { roles: [{ id: 'editor' }] } });
    await save({ id: 'new', autonomy: 'observe', preset: 'editor' });
    service.close();
    open({ brand: { roles: [] } });
    expect(await save({ id: 'new', name: 'Lead' })).toBeNull();
    expect(await railOf('new')).toMatchObject({ name: 'Lead', preset: 'editor' });
    expect((await railOf())?.preset).toBeUndefined();
  });

  it('that was archived before the Host knew it can still be looked at, and does not work', async () => {
    stage.store.saveBot({ ...WRITER, id: 'old' });
    stage.store.archiveBot('old');
    await stage.restart();
    service.close();
    open();
    expect((await service.view({ botId: 'old', threadId: null })).thread).toMatchObject({ botId: 'old', items: [] });
    await expect(service.send({ actionId: 'a', botId: 'old', threadId: mainThread(botId('old')), text: 'Hello' })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(stage.errors).toEqual([]);
  });

  it('can be edited while its model is gone', async () => {
    service.close();
    open({ models: () => [] });
    expect(await save({ name: 'Lead' })).toBeNull();
    expect(await railOf()).toMatchObject({ name: 'Lead' });
  });

  it('gets only a model that can use its tools, its skills and its folders', async () => {
    const plain = { id: 'claude', label: 'Claude Code', runtime: 'claude', keyProfile: false, mcpToolsets: false, skills: false, resources: false };
    service.close();
    open({ models: () => [plain], hasResources: () => true });
    expect(await save({ toolsets: ['docs'], toolsetsRevision: '1' })).toMatchObject({ ok: false, code: 'mcp_toolset_model_unsupported' });
    expect(await save({ skills: ['review'], skillsRevision: '1' })).toMatchObject({ ok: false, code: 'skill_model_unsupported' });
    expect(await save({})).toMatchObject({ ok: false, code: 'resource_model_unsupported' });
    service.close();
    open();
    const unknown = { ok: false, code: 'skill_not_verified', ids: ['review'], message: 'review is not verified' } as const;
    expect(await save({ skills: ['review'], skillsRevision: '1' }, () => unknown)).toEqual(unknown);
  });

  it('shows the files of its memory, and no other file', async () => {
    await expect(service.memory({ botId: 'nobody' })).rejects.toThrow('Unknown Bot nobody');
    expect(await service.memory({ botId: BOT })).toMatchObject({ resident: null, notes: null, lastDream: null });
    await expect(service.memoryFile({ botId: BOT })).rejects.toMatchObject({ code: 'method_failed' });
    const home = path.join(homes, BOT);
    await mkdir(path.join(home, 'notes', 'people'), { recursive: true });
    await writeFile(path.join(home, 'MEMORY.md'), 'm'.repeat(100));
    await writeFile(path.join(home, 'notes', 'people', 'ada.md'), 'a'.repeat(20));
    expect(await service.memory({ botId: BOT })).toMatchObject({
      resident: { byteCount: 100, overLimit: false, text: 'm'.repeat(100) }, notes: { count: 1, bytes: 20, files: [{ name: 'people/ada.md', bytes: 20 }] },
    });
    expect((await service.memory({ botId: BOT, note: 'people/ada.md' })).note).toEqual({ name: 'people/ada.md', text: 'a'.repeat(20) });
    for (const note of ['../MEMORY.md', 'missing.md']) await expect(service.memory({ botId: BOT, note })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await service.memoryFile({ botId: BOT })).toEqual({ path: path.join(home, 'MEMORY.md') });
    await writeFile(path.join(home, 'MEMORY.md'), 'm'.repeat(MOST_RESIDENT_BYTES + 1));
    expect((await service.memory({ botId: BOT })).resident).toMatchObject({ byteCount: MOST_RESIDENT_BYTES + 1, overLimit: true });
  });

  it('can have its nights as soon as it is saved, and keeps their time while they are off', async () => {
    const save = { id: 'new', name: 'New', role: 'Reads', persona: '', model: 'claude', autonomy: 'observe' };
    await service.saveBot(save, () => undefined);
    const usual = await service.memory({ botId: 'new' });
    expect(usual).toMatchObject({ schedule: { on: false, hour: 3, minute: 0 }, lastDream: null, nextDream: null });
    const set = (on: boolean, hour = 4) => service.setDreaming({ botId: 'new', on, hour, minute: 30, timeZone: 'UTC' });
    expect(await set(true)).toMatchObject({ schedule: { on: true, hour: 4, minute: 30, tz: 'UTC' }, nextDream: expect.any(String) });
    expect(await set(false)).toMatchObject({ schedule: { on: false, hour: 4, minute: 30, tz: 'UTC' }, nextDream: null });
    await expect(set(true, 24)).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('shows its last words in the rail and not its night', async () => {
    await send('Hello');
    await stage.finish(MAIN, { text: 'Hi.' });
    const at = new Date(stage.now + 60 * MINUTE);
    await service.setDreaming({ botId: BOT, on: true, hour: at.getUTCHours(), minute: at.getUTCMinutes(), timeZone: 'UTC' });
    await stage.advance(60 * MINUTE);
    await stage.finish(MAIN, { text: 'Tidied one page.' });
    expect(await service.memory({ botId: BOT })).toMatchObject({ lastDream: { outcome: 'succeeded', report: 'Tidied one page.' } });
    expect((await rows()).map(({ kind }) => kind)).toEqual(['input', 'reply']);
    expect(await railOf()).toMatchObject({ last: { kind: 'reply', text: 'Hi.' } });
  });
});

describe('a card', () => {
  /** The Bot proposes the action, and the window shows its card. */
  async function proposed(action: string): Promise<string> {
    await stage.thread(action);
    await send(`Do ${action}`, action);
    await stage.finish(threadId(action), { result: { confirmable_action: [{ action, summary: 'Greet Ada', draft: { who: 'Ada' } }] } });
    const ask = asksOf(await stage.state(threadId(action))).at(-1);
    if (ask?.kind !== 'card') throw new Error('The Bot proposed nothing');
    return ask.card;
  }
  const decide = (cardId: string, more: object = {}) => service.decideCard({ cardId, decision: 'confirmed', ...more });
  const fromPhone = (work: () => Promise<unknown>) => runWithBridgeCallerOrigin('phone', work);
  const phaseOf = async (cardId: string, action: string) => {
    const row = (await rows(threadId(action))).find(({ key }) => key === `k${cardId}`);
    return row?.kind === 'card' ? row.phase : undefined;
  };

  it('of a plugin or of an extension waits for the owner at this computer, whatever a phone says', async () => {
    for (const action of [INSTALL_PLUGIN_ACTION, 'acme/greet']) {
      if (action === 'acme/greet') {
        face = { subject: { kind: 'extension', extensionId: 'acme', action, title: 'Greet', target: 'Ada', fields: [], risk: 'low' }, undoability: 'undoable' };
      }
      const card = await proposed(action);
      for (const decision of ['confirmed', 'rejected']) {
        await expect(fromPhone(() => decide(card, { decision }))).rejects.toMatchObject({ setupHint: 'desktop' });
      }
      expect(await phaseOf(card, action)).toBe('pending');
      await decide(card);
      await stage.advance();
      expect(await phaseOf(card, action)).toBe('succeeded');
    }
  });

  it('of the app itself can be decided on the phone, and only once', async () => {
    const card = await proposed('greet');
    await expect(fromPhone(() => decide(card, { always: true }))).rejects.toMatchObject(refused('standing_rule_action_not_allowed'));
    await fromPhone(() => decide(card, { decision: 'rejected' }));
    expect(await phaseOf(card, 'greet')).toBe('rejected');
    await expect(decide(card)).rejects.toMatchObject(refused('card_decided'));
    await expect(service.cancelCard({ cardId: card })).rejects.toMatchObject(refused('card_not_running'));
    await expect(decide('nothing')).rejects.toMatchObject(refused('card_not_found'));
  });

  it('cannot be confirmed while the owner does not see what it does', async () => {
    const card = await proposed('greet');
    face = null;
    await expect(decide(card)).rejects.toMatchObject(refused('card_action_unknown'));
    await decide(card, { decision: 'rejected' });
  });

  it('of a plugin whose folder is gone cannot be confirmed', async () => {
    const card = await proposed(INSTALL_PLUGIN_ACTION);
    face = { subject: { kind: 'plugin_install', gone: true }, undoability: 'not-undoable' };
    await expect(decide(card)).rejects.toMatchObject(refused('card_preview_invalid'));
    expect(await phaseOf(card, INSTALL_PLUGIN_ACTION)).toBe('pending');
  });
});

describe('a button of a widget', () => {
  it('sends one message, also when the app closed before the Host had it', async () => {
    const { turnId } = await send('Ask me');
    const written = writeRenderedWidget(stage.store, testCaller(BOT, turnId, { source: 'answer' }), {
      component: 'choice', props: { mode: 'single', prompt: 'Which?', options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], submit: { actionId: 'choose', label: 'Choose' } },
    });
    if (!written.ok) throw new Error(written.failure.reason);
    await stage.finish(MAIN);
    const press = { botId: BOT, widgetId: written.value.id, action: 'choose', actionKey: 'press', values: { choice: 'a' } };
    stage.store.recordWidgetAction(press);
    service.close();
    await stage.restart();
    open();
    await service.resendPresses();
    const inputs = (await rows()).filter(({ kind }) => kind === 'input');
    expect(inputs.at(-1)).toMatchObject({ text: 'Widget action "Choose" ("choose")\nPrompt: "Which?"\nSelected "Alpha" ("a")' });
    const again = await service.act({ botId: BOT, itemKey: written.value.id, action: 'choose', actionKey: 'press', values: { choice: 'a' } });
    expect(inputs.at(-1)?.key).toBe(`i${again?.turnId}/0`);
    expect(await rows()).toContainEqual(expect.objectContaining({ key: written.value.id, acceptedActions: ['choose'], shown: { as: 'action' } }));
  });

  it('can be pressed again when the thread took no message', async () => {
    const thread = await stage.thread('work');
    const { turnId } = await send('Ask me', thread);
    const written = writeRenderedWidget(stage.store, testCaller(BOT, turnId, { source: 'answer', thread }), {
      component: 'choice', props: { mode: 'single', prompt: 'Which?', options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], submit: { actionId: 'choose', label: 'Choose' } },
    });
    if (!written.ok) throw new Error(written.failure.reason);
    const { value: { id } } = written;
    await stage.finish(thread);
    await service.closeThread({ threadId: thread });
    const press = (actionKey: string) => service.act({ botId: BOT, itemKey: id, action: 'choose', actionKey, values: { choice: 'a' } });
    await expect(press('one')).rejects.toMatchObject(refused('thread_closed'));
    await service.reopenThread({ threadId: thread });
    expect(await press('two')).toEqual({ turnId: expect.any(String) });
  });
});
