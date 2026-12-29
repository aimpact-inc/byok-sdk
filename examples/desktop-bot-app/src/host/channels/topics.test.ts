/** Topics of channels over the real Bots and files. The test plays the device, so nothing is started. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ThreadId, type TurnView, botId, threadId } from '@byok-sdk/bot-collaboration/next';
import { asksOf } from '@byok-sdk/bot-collaboration/next/rules';
import { type Answer, BotsStage } from '../../test/bots-stage.test-support.ts';
import { type Board, type BotsHost, type DecidedApproval, type EndedTurn, OWNER, checkThread, mainThread, topicThread } from '../bots/contract.ts';
import type { ThreadSummary } from '../threads/project.ts';
import { TOPIC_STALE_DAYS, TopicService } from './service.ts';
import { topicFileRecorder } from './touched-files.ts';
import type { ChannelSummary, ChannelView, SimilarTopic, TopicView } from './view.ts';

const DAY = 24 * 60 * 60_000;
const WRITER = botId('writer');
const READER = botId('reader');
const [AL, BOB, CHARLOTTE] = [botId('al'), botId('bob'), botId('charlotte')];

let stage: BotsStage;
let topics: TopicService;
/** What the board says about threads, beside what their rows say. */
let shown: Map<string, ThreadSummary>;
let decide: (decided: DecidedApproval) => void;
let actions = 0;

beforeEach(async () => {
  stage = await BotsStage.open();
  await stage.bot('writer', { name: 'Writer' });
  // The oldest Bot is the Main Bot.
  stage.clock.advance(1);
  await stage.bot('reader', { name: 'Reader', role: 'Checks sources' });
  shown = new Map();
  topics = service();
  await save('desk');
});
afterEach(async () => {
  await topics.close();
  await stage.dispose();
  expect(stage.errors).toEqual([]);
});

function service(host: BotsHost = stage.host): TopicService {
  const board: Board = {
    current: async () => ({ bots: new Map(), threads: shown, statusOf: () => undefined }),
    onChanged: () => {},
    nudge: () => {},
  };
  return new TopicService({
    store: stage.store, host, board, turnLog: stage.turnLog, spend: stage.bots.product.spending,
    live: { onDecided: listener => { decide = listener; } }, changed: () => {},
  });
}

/** The app ends and starts again over the same files. */
async function restart(): Promise<void> {
  await topics.close();
  await stage.restart();
  topics = service();
}

const save = (id: string, announcement = '') => topics.handlers['channel.save']({ id, name: `Channel ${id}`, announcement });
const list = async (): Promise<ChannelSummary[]> => topics.handlers['channel.list'](undefined);
const view = async (channelId = 'desk'): Promise<ChannelView> => topics.handlers['channel.view']({ channelId });
const topic = async (topicId: string): Promise<TopicView> => topics.handlers['channel.topic']({ topicId });
const similar = async (text: string): Promise<SimilarTopic[]> => topics.handlers['channel.similar']({ channelId: 'desk', text });
const archive = async (topicId: string) => topics.handlers['channel.archiveTopic']({ topicId });
const pin = async (topicId: string) => topics.handlers['channel.pinTopic']({ topicId, pinned: true });
const budget = async (topicId: string, tokens: number | null) => topics.handlers['topic.setBudget']({ topicId, budget: tokens });
const refused = (call: () => unknown) => expect(Promise.resolve().then(call)).rejects;

async function post(text: string, { mentions = [], ...to }: { mentions?: readonly string[]; topicId?: string; channelId?: string; actionId?: string } = {}) {
  const at = to.topicId === undefined ? { channelId: 'desk' } : {};
  const { topicId } = await topics.handlers['channel.post']({ actionId: `p${actions += 1}`, ...at, ...to, text, mentions });
  return topicId;
}

const instruction = async (topicId: string, bot = WRITER) => (await stage.running(topicThread(topicId, bot))).offer.instruction;
const answers = (topicId: string, bot = WRITER, answer: Answer = {}): Promise<TurnView> => stage.finish(topicThread(topicId, bot), answer);
/** Whether the Bot has work in the topic. */
async function hasWork(topicId: string, bot: string): Promise<boolean> {
  await stage.advance();
  const thread = await stage.host.turns.bots.thread(stage.host.tenant, topicThread(topicId, botId(bot)));
  return thread?.state.kind === 'open' && (thread.running !== null || thread.state.queue.length > 0);
}
async function answer(thread: ThreadId, text: string): Promise<void> {
  const ask = asksOf(await stage.state(thread)).find(({ kind }) => kind === 'question');
  if (ask?.kind !== 'question') throw new Error('Nothing is asked');
  await stage.host.command({ intent: { kind: 'answer', by: OWNER, question: ask.question, new: `answer-${ask.question}` as never, answer: text } });
}
const kinds = ({ items }: TopicView) => items.map(item => item.kind);

it('gives a pinned topic to a third Bot when two have worked, after their summary', async () => {
  await stage.bot('dora', { name: 'Dora' });
  const id = await post('Release checklist', { mentions: [WRITER, READER] });
  await pin(id);
  await answers(id, WRITER, { text: 'Checks are green.' });
  await answers(id, READER, { text: 'Docs are ready.' });
  expect(await hasWork(id, 'dora')).toBe(false);
  await answers(id, WRITER, { text: 'Green and ready.' });
  const asked = await instruction(id, botId('dora'));
  expect(asked).toContain('- Writer: Green and ready.');
  expect(asked).toContain('- Reader: Docs are ready.');

  // Nobody is left who could look at it with fresh eyes.
  const all = await post('Everybody', { mentions: [WRITER, READER, 'dora'] });
  await pin(all);
  for (const bot of [READER, botId('dora'), WRITER]) await answers(all, bot);
  await answers(all, WRITER, { text: 'All of us agree.' });
  expect(kinds(await topic(all)).at(-1)).toBe('reply');
  expect(kinds(await topic(all))).not.toContain('verify');
});

describe('a topic', () => {
  it('is a conversation of its own, beside other topics and the main chat', async () => {
    await stage.say(mainThread(WRITER), 'Chat words');
    await stage.finish(mainThread(WRITER), { text: 'Chat answer', session: 'chat' });
    const one = await post('Alpha words');
    const two = await post('Beta words');
    expect(await instruction(one)).not.toMatch(/Chat|Beta/u);
    expect(await instruction(two)).not.toMatch(/Chat|Alpha/u);
    await answers(one, WRITER, { text: 'Alpha answer', session: 'one' });
    await answers(two, WRITER, { text: 'Beta answer', session: 'two' });

    await post('Go on', { topicId: one });
    const { offer } = await stage.running(topicThread(one, WRITER));
    expect(offer.session).toEqual({ mode: 'resume', sessionRef: 'one' });
    expect(offer.instruction).not.toMatch(/Chat|Beta/u);
    await stage.say(mainThread(WRITER), 'More chat');
    expect((await stage.running(mainThread(WRITER))).offer.session).toEqual({ mode: 'resume', sessionRef: 'chat' });
    expect(kinds(await topic(two))).toEqual(['post', 'reply']);
  });

  it('begins with the Main Bot when the post names nobody, and shows what was said', async () => {
    await save('desk', 'Be brief.');
    const id = await post('What happened today? #markets', { actionId: 'first' });
    expect(await post('What happened today? #markets', { actionId: 'first' })).toBe(id);
    await refused(() => post('Something else', { actionId: 'first' })).toMatchObject({ name: 'StoreConflictError' });

    const asked = await instruction(id);
    expect(asked).toContain('Channel "Channel desk", topic "What happened today? #markets"');
    expect(asked).toContain('Channel announcement: Be brief.');
    expect(asked).toContain('as the Main Bot');
    expect(asked).toContain('- Reader: Checks sources');
    expect((await topic(id)).workers).toMatchObject([{ botId: WRITER, calledBy: 'user', status: 'working' }]);
    await answers(id, WRITER, { text: 'Markets were calm.\n\n<!-- next: Check bond yields -->' });

    expect((await view()).topics).toMatchObject([{
      id, tags: ['markets'], toMain: true, replies: 1, unread: true, bots: [WRITER], status: 'ready_for_review',
      latest: { from: WRITER, text: 'Markets were calm.' },
    }]);
    expect(await list()).toMatchObject([{ id: 'desk', topics: 1, unread: true }]);
    expect((await topic(id)).items).toMatchObject([{ kind: 'post', mentioned: false }, { kind: 'reply', botId: WRITER, text: 'Markets were calm.' }]);
    // Now the owner has read it, also in the thread.
    expect(await list()).toMatchObject([{ unread: false }]);
    expect((await stage.state(topicThread(id, WRITER))).last?.seen).toBe(true);
  });

  it('gives a post that names nobody to the Bots that work on it already', async () => {
    const id = await post('Start', { mentions: [READER] });
    await answers(id, READER);
    await post('Go on', { topicId: id });
    expect(await instruction(id, READER)).toContain('You are working this topic.');
    expect(await hasWork(id, WRITER)).toBe(false);
  });

  it('goes on after its thread has closed by itself', async () => {
    const id = await post('Start');
    await answers(id);
    await topic(id);
    await stage.advance(8 * DAY);
    expect((await stage.state(topicThread(id, WRITER))).state.kind).toBe('closed');
    expect((await topic(id)).topic.status).toBe('ready_for_review');
    await post('Still there?', { topicId: id });
    expect(await instruction(id)).toContain('Still there?');
  });

  it('refuses a post for an unknown Bot, for two places and with an id that is too long', async () => {
    await refused(() => post('Hello', { mentions: ['nobody'] })).toMatchObject({ code: 'invalid_params' });
    await refused(() => post('Hello', { channelId: 'desk', topicId: 'topic-x' })).toMatchObject({ code: 'invalid_params' });
    await refused(() => post('Hello', { actionId: 'x'.repeat(65) })).toMatchObject({ code: 'invalid_params' });
    await refused(() => post('Hello', { topicId: 'topic-x' })).toMatchObject({ name: 'StoreConflictError' });
    expect((await view()).topics).toEqual([]);
  });
});

describe('a call of another Bot', () => {
  it('passes the answer on with the word of a Bot, and with what the other one has not seen', async () => {
    const id = await post('What happened today?');
    await answers(id, WRITER, { text: 'Markets were calm. @Reader please check the sources.' });
    const { offer } = await stage.running(topicThread(id, READER));
    expect(offer.instruction).toContain('# Reply of a Bot, passed on to you (data)\n"Markets were calm. @Reader please check the sources."');
    expect(offer.instruction).toContain('Writer called you by name in its reply');
    expect(offer.instruction).toContain('- Owner: What happened today?');
    const { turns: { bots }, tenant } = stage.host;
    const running = (await stage.state(topicThread(id, READER))).running;
    expect((await bots.turn(tenant, running!.turn))?.authority).toBe('bot');
    const now = await topic(id);
    expect(kinds(now)).toEqual(['post', 'reply', 'call']);
    expect(now.workers.map(({ botId: bot, calledBy }) => [bot, calledBy])).toEqual([[WRITER, 'user'], [READER, WRITER]]);
  });

  it('is made once, also when the end of the turn is heard again after a restart', async () => {
    const id = await post('Start');
    let fails = true;
    const heard: EndedTurn[] = [];
    stage.turnLog.onEnded(async ended => {
      heard.push(ended);
      if (fails) throw new Error('the app ended here');
    });
    await answers(id, WRITER, { text: 'Over to @Reader.' });
    expect(stage.errors.splice(0)).not.toEqual([]);
    fails = false;
    await restart();
    await topics.recover();
    await stage.advance();
    expect(heard.length).toBeGreaterThan(0);
    expect(stage.store.loggedTurns(topicThread(id, WRITER), 0)).toHaveLength(1);
    expect(kinds(await topic(id))).toEqual(['post', 'reply', 'call']);
    const { items } = await stage.host.views.turns(stage.host.tenant, OWNER, topicThread(id, READER), 'newest');
    expect(items).toHaveLength(1);
  });

  it('reaches two Bots for each post of the owner, in the order in which they are named', async () => {
    for (const [id, name] of [[AL, 'Al'], [BOB, 'Bob'], [CHARLOTTE, 'Charlotte']] as const) await stage.bot(id, { name });
    const id = await post('Check everything');
    await answers(id, WRITER, { text: 'Looping in @Al, @Bob, and @Charlotte.' });
    expect((await topic(id)).items.filter(item => item.kind === 'call')).toMatchObject([{ botId: WRITER, targets: [AL, BOB] }]);
    expect(await hasWork(id, CHARLOTTE)).toBe(false);
    // Nothing is left, also not for the Bots that were called.
    await answers(id, AL, { text: 'Over to @Charlotte.' });
    expect(await hasWork(id, CHARLOTTE)).toBe(false);

    await post('Second round', { topicId: id, mentions: [AL] });
    await answers(id, AL, { text: 'Now @Charlotte.' });
    expect(await instruction(id, CHARLOTTE)).toContain('Now @Charlotte.');
  });

  it('does not reach a Bot that got the name later', async () => {
    const id = await post('Start');
    await answers(id, WRITER, { text: 'I would ask @Dora.' });
    await stage.bot('dora', { name: 'Dora' });
    await post('Go on', { topicId: id });
    await answers(id);
    expect(await hasWork(id, 'dora')).toBe(false);
  });
});

describe('a post', () => {
  it('that no Bot has got yet is sent at the next start, and only once', async () => {
    const id = await post('Start');
    await answers(id);
    stage.store.recordTopicPost({ actionId: 'lost', author: 'user', topicId: id, text: 'Anything else?', mentions: [READER], targets: [READER], tags: [] });
    await restart();
    await topics.recover();
    expect(stage.store.undeliveredTopicPosts()).toEqual([]);
    expect(await instruction(id, READER)).toContain('Anything else?');
    // As if the app had ended after the send and before it wrote that down.
    await topics.recover();
    const { items } = await stage.host.views.turns(stage.host.tenant, OWNER, topicThread(id, READER), 'newest');
    expect(items).toHaveLength(1);
  });

  it('keeps its Bots when the window sends it again', async () => {
    const id = await post('Start', { actionId: 'again' });
    await answers(id);
    await stage.bots.roster.archive(WRITER);
    expect((await view()).mainBotId).toBe(READER);
    expect(await post('Start', { actionId: 'again' })).toBe(id);
    expect(await hasWork(id, READER)).toBe(false);
  });
});

describe('the budget of a topic', () => {
  it('shows what all Bots have used, asks the owner at 80 %, and holds everything back at 100 %', async () => {
    const id = await post('Quarterly brief');
    await budget(id, 1_000);
    expect((await stage.running(topicThread(id, WRITER))).offer.instruction).toContain('Quarterly brief');
    await answers(id, WRITER, { text: 'Draft done. @Reader please verify.', tokens: 799 });
    expect((await topic(id)).topic.budget).toEqual({ limit: 1_000, spent: 799, unit: 'tokens' });
    expect(await topics.needsYou()).toEqual([]);

    await answers(id, READER, { text: 'Verified.', tokens: 1 });
    expect((await topic(id)).topic).toMatchObject({ budget: { spent: 800 }, status: 'needs_you', reason: { kind: 'budget' } });
    expect(await topics.needsYou()).toMatchObject([{ topicId: id, budget: { limit: 1_000, spent: 800 } }]);
    // The work goes on, with no more than what is left.
    await answers(id, WRITER, { text: 'Summary.', tokens: 0 });
    await post('Go deeper', { topicId: id, mentions: [READER] });
    expect(await stage.bots.product.place(stage.host.tenant, await stage.state(topicThread(id, READER)))).toMatchObject({ place: { limits: { tokens: 200 } } });
    expect(await instruction(id, READER)).toContain('Go deeper');
    await answers(id, READER, { text: 'Deeper. @Writer', tokens: 200 });
    expect((await topic(id)).topic).toMatchObject({ budget: { spent: 1_000 }, status: 'needs_you', reason: { kind: 'budget' } });
    expect(await topics.needsYou()).toMatchObject([{ topicId: id, channelName: 'Channel desk', title: 'Quarterly brief', budget: { limit: 1_000, spent: 1_000 } }]);
    // The call of the Writer and the next post of the owner both wait.
    await post('One more thing', { topicId: id, mentions: [WRITER] });
    expect(await hasWork(id, WRITER)).toBe(false);
    expect(stage.store.undeliveredTopicPosts()).toHaveLength(2);

    await budget(id, 5_000);
    expect((await topic(id)).topic.reason).toBeUndefined();
    expect(stage.store.undeliveredTopicPosts()).toEqual([]);
    expect(await topics.needsYou()).toEqual([]);
    expect(await instruction(id, WRITER)).toContain('Deeper. @Writer');
    await answers(id, WRITER, { tokens: 1 });
    expect(await instruction(id, WRITER)).toContain('One more thing');
  });

  it('counts each topic for itself, and none without a budget', async () => {
    const [one, two] = [await post('One'), await post('Two')];
    await budget(one, 100);
    await answers(two, WRITER, { tokens: 1_000 });
    await answers(one, WRITER, { tokens: 10 });
    expect((await topic(one)).topic).toMatchObject({ budget: { spent: 10 }, status: 'ready_for_review' });
    expect((await topic(two)).topic).toMatchObject({ budget: null, status: 'ready_for_review' });
  });
});

describe('a question of a Bot in a topic', () => {
  const choice = {
    question: 'Deploy target?', answerKind: 'single_choice', recommended: 'staging', undoable: true,
    options: [{ id: 'staging', label: 'Staging', consequence: 'No risk' }, { id: 'prod', label: 'Production', consequence: 'Live traffic' }],
  };

  it('needs the owner only there, and his answer goes on in the topic and can lead to a call', async () => {
    const [quiet, asks] = [await post('Quiet'), await post('Asks')];
    await answers(quiet);
    await answers(asks, WRITER, { text: 'Need a word.', result: { ask_user: { question: 'Which region?', answerKind: 'text' } } });
    const desk = await view();
    expect(desk.topics.map(({ id, status }) => [id, status])).toEqual([[asks, 'needs_you'], [quiet, 'ready_for_review']]);
    expect(desk.bots).toEqual([{ botId: WRITER, topics: 2, needsYou: 1 }]);
    // The window opens this thread for the answer.
    const thread = topicThread(asks, WRITER);
    expect((await topic(asks)).workers).toMatchObject([{ threads: [{ threadId: thread, status: 'needs_you' }] }]);

    await answer(thread, 'APAC');
    await answers(asks, WRITER, { text: 'APAC covered. @Reader please verify.' });
    expect((await topic(asks)).items).toMatchObject([
      { kind: 'post' }, { kind: 'reply', text: 'Need a word.' }, { kind: 'reply', text: 'APAC covered. @Reader please verify.' }, { kind: 'call', targets: [READER] },
    ]);
    expect(await instruction(asks, READER)).toContain('APAC covered.');
  });

  it('stays as a decision of the topic, with the tools that the owner allowed', async () => {
    const [id, other] = [await post('Plan the release'), await post('Other')];
    const thread = topicThread(id, WRITER);
    await answers(id, WRITER, { result: { ask_user: choice } });
    await answer(thread, 'staging');
    const running = await stage.running(thread);
    const { turn } = await stage.host.views.locate(stage.host.tenant, OWNER, { attempt: running.attempt as never });
    const allowed = { bot: WRITER, thread, turn, approvalId: 'a1', kind: 'approve', question: 'Run the dry run', at: stage.now } as const;
    decide(allowed);
    decide(allowed);
    decide({ ...allowed, thread: mainThread(WRITER), approvalId: 'a2' });

    const expected = [
      { kind: 'choice', botId: WRITER, question: 'Deploy target?', answer: 'Staging', consequence: 'No risk', by: 'owner' },
      { kind: 'approve', botId: WRITER, question: 'Run the dry run', answer: 'approve', by: 'owner' },
    ];
    expect((await topic(id)).decisions).toMatchObject(expected);
    expect((await topic(id)).decisions).toHaveLength(2);
    expect((await topic(other)).decisions).toEqual([]);
    await restart();
    expect((await topic(id)).decisions).toMatchObject(expected);
  });
});

describe('the summary and the check', () => {
  it('asks the first Bot for one summary when several have answered', async () => {
    const id = await post('Research', { mentions: [WRITER, READER] });
    await answers(id, READER, { text: 'Sources are fine.\n\n<!-- next: More -->' });
    expect(kinds(await topic(id))).not.toContain('synthesis');
    await answers(id, WRITER, { text: 'Text is fine.' });
    const asked = await instruction(id, WRITER);
    expect(asked).toContain('# Request that the Bot planned');
    expect(asked).toContain('- Reader: Sources are fine.');
    expect(asked).not.toContain('<!-- next:');
    // A name in the summary calls nobody, and the summary leads to no other one.
    await answers(id, WRITER, { text: 'All fine, says @Reader.' });
    expect(await hasWork(id, READER)).toBe(false);
    expect(await hasWork(id, WRITER)).toBe(false);
    expect(kinds(await topic(id)).filter(kind => kind === 'synthesis' || kind === 'call')).toEqual(['synthesis']);

    await post('And now?', { topicId: id });
    await answers(id, READER);
    await answers(id, WRITER);
    expect(await instruction(id, WRITER)).toContain('Write one short summary');
  });

  it('lets a Bot that did not work on a pinned topic check its result once', async () => {
    const id = await post('Write the memo', { mentions: [READER] });
    await answers(id, READER, { text: 'The memo.' });
    expect(await hasWork(id, WRITER)).toBe(false);
    await pin(id);
    const asked = await instruction(id, WRITER);
    expect(asked).toContain('The owner pinned this topic.');
    expect(asked).toContain('Post of the owner: Write the memo');
    expect(asked).toContain('- Reader: The memo.');
    await answers(id, WRITER, { text: 'It holds. @Reader' });
    expect(await hasWork(id, READER)).toBe(false);
    expect(await hasWork(id, WRITER)).toBe(false);
    const now = await topic(id);
    expect(kinds(now)).toEqual(['post', 'reply', 'verify', 'reply']);
    expect(now.workers.map(({ botId: bot, calledBy }) => [bot, calledBy])).toEqual([[READER, 'user'], [WRITER, 'host']]);
  });
});

it('writes down which files the Bots of a topic touch, and those of no other work', async () => {
  const id = await post('Fix the login');
  const { attempt } = await stage.running(topicThread(id, WRITER));
  await stage.say(mainThread(WRITER), 'Hello');
  const chat = await stage.running(mainThread(WRITER));
  const record = topicFileRecorder({ host: stage.host, store: stage.store });
  record(chat.attempt, ['chat.ts']);
  record('no-such-task', ['lost.ts']);
  record(attempt, ['src/login.ts']);
  await vi.waitFor(() => expect(stage.store.topicFiles(id).map(file => file.path)).toEqual(['src/login.ts']));
});

describe('the end of a topic', () => {
  it('stops its work and takes no post any more, and leaves other topics alone', async () => {
    const [one, two] = [await post('One'), await post('Two')];
    await stage.running(topicThread(one, WRITER));
    await pin(one);
    const ends = archive(one);
    await refused(() => post('Too late', { topicId: one })).toMatchObject({ message: expect.stringContaining('is archiving') });
    await ends;
    expect((await stage.state(topicThread(one, WRITER))).state.kind).toBe('closed');
    expect((await stage.state(topicThread(two, WRITER))).state.kind).toBe('open');
    expect((await view()).topics).toMatchObject([{ id: two }, { id: one, archived: true, pinned: false, status: 'resolved' }]);
    await refused(() => post('Hello?', { topicId: one })).toMatchObject({ name: 'StoreConflictError' });

    await topics.handlers['channel.archive']({ id: 'desk' });
    expect((await stage.state(topicThread(two, WRITER))).state.kind).toBe('closed');
    expect(await list()).toEqual([]);
    await refused(() => post('Hello?')).toMatchObject({ name: 'StoreConflictError' });
  });

  it('comes at the second try when a thread could not be closed, and the channel can be used until then', async () => {
    let refuse = () => {};
    let closing: Promise<never> | null = new Promise((_, reject) => { refuse = () => reject(new Error('not now')); });
    await topics.close();
    topics = service({
      ...stage.host, command: call => (closing !== null && call.intent.kind === 'close_thread' ? closing : stage.host.command(call)),
    });
    const id = await post('One');
    const both = Promise.allSettled([1, 2].map(async () => topics.handlers['channel.archive']({ id: 'desk' })));
    await refused(() => pin(id)).toMatchObject({ message: expect.stringContaining('is archiving') });
    await refused(() => save('desk', 'New')).toMatchObject({ message: expect.stringContaining('is archiving') });
    refuse();
    for (const run of await both) expect(run).toMatchObject({ status: 'rejected', reason: { message: 'not now' } });
    await post('Go on', { topicId: id });
    closing = null;
    await topics.handlers['channel.archive']({ id: 'desk' });
    expect((await stage.state(topicThread(id, WRITER))).state.kind).toBe('closed');
    expect(stage.store.topic(id).archived).toBe(true);
  });

  it('comes by itself after 14 quiet days, but not for a pinned topic and one that needs the owner', async () => {
    const read = await post('Read');
    await answers(read);
    const pinned = await post('Pinned', { mentions: [WRITER, READER] });
    const asks = await post('Asks');
    await answers(asks, WRITER, { result: { ask_user: { question: 'Still needed?', answerKind: 'text' } } });
    stage.store.pinTopic(pinned, true);
    stage.clock.advance((TOPIC_STALE_DAYS - 1) * DAY);
    expect(await topics.sweepStaleTopics()).toEqual([]);
    stage.clock.advance(2 * DAY);
    expect(await topics.sweepStaleTopics()).toEqual([read]);
    expect((await view()).topics.filter(row => !row.archived).map(row => row.id).sort()).toEqual([asks, pinned].sort());
  });
});

it('marks where the owner stopped reading', async () => {
  const id = await post('Track the rollout');
  await answers(id);
  expect((await topic(id)).lastSeenAt).toBeNull();
  expect((await topic(id)).lastSeenAt).toBeNull();
  stage.clock.advance(1_000);
  await post('Any risks?', { topicId: id });
  const asked = stage.store.topicPosts(id).at(-1)!.at;
  stage.clock.advance(1_000);
  await answers(id);
  expect((await topic(id)).lastSeenAt).toBe(asked);
  expect((await topic(id)).lastSeenAt).toBeNull();
});

it('finds topics that are like a new post, also archived ones', async () => {
  const old = await post('港股财报季复盘清单');
  await archive(old);
  const live = await post('港股财报季复盘\n补充行业对比');
  const english = await post('Desktop release checklist\nRun build and tests');
  expect(await similar('港股 财报季 复盘清单')).toMatchObject([
    { topicId: old, title: '港股财报季复盘清单', archived: true }, { topicId: live, title: '港股财报季复盘', archived: false },
  ]);
  expect((await similar('desktop release checklist run build and tests')).map(row => row.topicId)).toEqual([english]);
  expect(await similar('短词')).toEqual([]);
  await refused(() => topics.handlers['channel.similar']({ channelId: 'missing', text: 'desktop release checklist' })).toMatchObject({ name: 'StoreConflictError' });
  await refused(() => topics.handlers['channel.similar']({ channelId: 'desk', text: 42 })).toMatchObject({ code: 'invalid_params' });
});

describe('the check for conflicts', () => {
  const check = checkThread(WRITER);

  it('gives the active topics to the Main Bot in a thread of its own, once for each activity', async () => {
    const one = await post('Rewrite the login', { mentions: [READER] });
    expect(await topics.checkConflicts()).toEqual({ checked: false, activeTopics: 1 });
    await answers(one, READER, { text: 'Login uses tokens.' });
    await post('Move to cookies', { mentions: [READER] });
    stage.store.recordTopicFiles(one, ['src/login.ts']);
    shown.set('x', { reason: { kind: 'provider_exhausted', provider: 'claude', resetsAt: '2030-01-01T00:00:00.000Z' } } as ThreadSummary);

    expect(await topics.checkConflicts()).toEqual({ checked: true, activeTopics: 2 });
    const { offer: { instruction: asked } } = await stage.running(check);
    expect(asked).toContain('# Request that the Bot planned');
    for (const text of ['Rewrite the login', 'Move to cookies', 'src/login.ts', 'Login uses tokens.', 'claude: exhausted until 2030-01-01T00:00:00.000Z']) {
      expect(asked).toContain(text);
    }
    expect(await topics.checkConflicts()).toEqual({ checked: false, activeTopics: 0 });
    await stage.finish(check, { text: 'OK' });
    expect((await stage.state(check)).last?.seen).toBe(true);
    expect((await view()).topics.map(row => row.replies)).toEqual([0, 1]);
    expect(await topics.checkConflicts()).toEqual({ checked: false, activeTopics: 0 });

    // A conflict is a question to the owner.
    stage.clock.advance(1_000);
    await post('Go on', { topicId: one, mentions: [READER] });
    await post('Third');
    expect(await topics.checkConflicts()).toMatchObject({ checked: true });
    await stage.finish(check, { result: { ask_user: { question: 'Which one goes first?', answerKind: 'text' } } });
    expect((await stage.host.views.thread(stage.host.tenant, OWNER, check)).status.kind).toBe('needs_you');
  });
});

it('leaves threads alone that belong to no topic', async () => {
  await stage.say(mainThread(WRITER), 'Hello');
  await stage.finish(mainThread(WRITER), { text: 'Hello @Reader' });
  await stage.thread('topic');
  await stage.say(threadId('topic'), 'Hello');
  await stage.finish(threadId('topic'), { text: 'Hello @Reader' });
  expect((await stage.state(mainThread(READER))).turns).toBe(0);
});
