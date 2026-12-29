/** The threads as the window shows them, over real files. The test plays the device. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ThreadId, botId, turnId } from '@byok-sdk/bot-collaboration/next';
import { asksOf } from '@byok-sdk/bot-collaboration/next/rules';
import { BotsStage, greeting } from '../../test/bots-stage.test-support.ts';
import { groupThreads } from '../threads/project.ts';
import { OWNER, type RunningTurn, checkThread, mainThread } from './contract.ts';

const BOT = botId('writer');
const MAIN = mainThread(BOT);
const HOUR = 60 * 60_000;

let stage: BotsStage;
beforeEach(async () => {
  stage = await BotsStage.open(deps => [greeting(['acme/greet'])(deps)]);
  await stage.bot();
});
afterEach(() => stage.dispose());

/** What the window shows of a thread now. */
async function shown(thread: ThreadId) {
  const { threads } = await stage.board().current();
  const summary = threads.get(thread);
  if (summary === undefined) throw new Error(`The window does not show ${thread}`);
  return summary;
}

describe('a thread', () => {
  it('works, has a result until the owner saw it, and then only the note of the Bot', async () => {
    const thread = await stage.thread('work');
    expect(await shown(thread)).toMatchObject({ botId: BOT, origin: 'owner', title: 'work', state: 'open', status: 'idle', approvals: [] });
    await stage.say(thread, 'Write');
    await stage.running(thread);
    expect(await shown(thread)).toMatchObject({ status: 'working', provider: 'claude:opus' });

    const { turn, end } = await stage.finish(thread, { result: { status_note: 'Half is written' } });
    expect(await shown(thread)).toMatchObject({ status: 'ready_for_review', reviewSeq: end?.at, at: end?.at });
    await stage.host.command({ intent: { kind: 'view_thread', thread, result: turn.id } });
    const after = await shown(thread);
    expect(after).toMatchObject({ status: 'idle', note: 'Half is written' });
    expect(after).not.toHaveProperty('reviewSeq');
    await stage.host.command({ intent: { kind: 'close_thread', thread } });
    expect(await shown(thread)).toMatchObject({ state: 'closed', status: 'resolved' });
  });

  it('needs the owner for a question, with its options and the time until it answers itself', async () => {
    const thread = await stage.thread('work');
    await stage.say(thread, 'Write');
    const { end } = await stage.finish(thread, { result: { ask_user: {
      question: 'Go on?', answerKind: 'single_choice', recommended: 'y', undoable: true, expires: { default: 'n', minutes: 5 },
      options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No', consequence: 'It stays as it is' }],
    } } });
    expect(await shown(thread)).toMatchObject({ status: 'needs_you', reason: {
      kind: 'question', question: 'Go on?', choice: {
        options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No', consequence: 'It stays as it is' }],
        recommended: 'y', undoable: true, expiresAt: (end?.at ?? 0) + 5 * 60_000, default: 'n',
      },
    } });
  });

  it('needs the owner for a card, and works while the approved action runs', async () => {
    let done = () => {};
    const waits = new Promise<void>(resolve => { done = resolve; });
    await stage.dispose();
    stage = await BotsStage.open(deps => [greeting(['acme/greet'], { ran: () => waits })(deps)]);
    await stage.bot();
    const thread = await stage.thread('work');
    await stage.say(thread, 'Greet Ada');
    await stage.finish(thread, { result: { confirmable_action: [{ action: 'acme/greet', summary: 'Greet Ada', draft: { who: 'Ada' } }] } });
    const [ask] = asksOf(await stage.state(thread));
    if (ask?.kind !== 'card') throw new Error('The Bot proposed nothing');
    expect(await shown(thread)).toMatchObject({ status: 'needs_you', reason: { kind: 'card', cardId: ask.card, summary: 'Greet Ada', undoability: 'unknown' } });

    const card = await stage.host.turns.bots.card(stage.host.tenant, ask.card);
    await stage.host.command({
      intent: { kind: 'decide_card', card: ask.card, new: turnId('after'), by: OWNER, shown: card?.digest ?? '', verdict: 'approve' },
    });
    expect(await shown(thread)).toMatchObject({ status: 'working', reason: { kind: 'action', target: 'acme/greet' } });
    done();
    await stage.advance();
    expect((await shown(thread)).reason).toBeUndefined();
  });

  it('needs the owner while its agent asks for a tool, and shows how far it is, also after a restart', async () => {
    const thread = await stage.thread('work');
    await stage.say(thread, 'Write');
    const { attempt } = await stage.running(thread);
    stage.live.set(attempt, { todo: { done: 1, total: 3 }, approvals: [{ approvalId: 'a1', undoability: 'unknown', summary: 'rm -r build' }] });
    expect(await shown(thread)).toMatchObject({
      status: 'needs_you', reason: { kind: 'tool_approval', taskId: attempt, approvalId: 'a1' }, progress: { done: 1, total: 3 },
      approvals: [{ taskId: attempt, approvalId: 'a1', summary: 'rm -r build' }],
    });
    stage.live.set(attempt, { todo: { done: 2, total: 3 } });
    expect(await shown(thread)).toMatchObject({ status: 'working', approvals: [] });
    await stage.finish(thread);
    stage.live.clear();
    await stage.restart();
    expect(await shown(thread)).toMatchObject({ status: 'ready_for_review', progress: { done: 2, total: 3 } });
  });

  it('says why its turn failed, or why the next one cannot start', async () => {
    const thread = await stage.thread('work');
    const failed = await stage.say(thread, 'Write');
    await stage.running(thread);
    await stage.fail(thread, { class: 'process_failed' }, 'the runtime ended');
    expect(await shown(thread)).toMatchObject({
      status: 'needs_you', reason: { kind: 'failed', turnId: failed, conclusion: 'failed', failureClass: 'process_failed', reason: 'the runtime ended' },
    });
    const declined = await stage.say(thread, 'Again');
    await stage.decline(thread);
    expect(await shown(thread)).toMatchObject({ status: 'needs_you', reason: { kind: 'failed', turnId: declined, conclusion: 'declined' } });

    await stage.bot('writer', { model: 'gone' });
    await stage.say(MAIN, 'Hello');
    await stage.advance();
    expect(await shown(MAIN)).toMatchObject({ status: 'needs_you', reason: { kind: 'blocked', code: 'model_unavailable' } });
  });

  it('waits for the quota of its model until the vendor gives new quota', async () => {
    const thread = await stage.thread('work', 'claude:opus');
    await stage.say(thread, 'Write');
    await stage.running(thread);
    const resetsAt = new Date(stage.now + HOUR).toISOString();
    await stage.fail(thread, { class: 'quota', scope: 'model', resetsAt });
    expect(await shown(thread)).toMatchObject({ status: 'needs_you', reason: { kind: 'provider_exhausted', provider: 'claude:opus', resetsAt, scope: 'model' } });
    await stage.say(thread, 'Again');
    await stage.advance();
    expect(await shown(thread)).toMatchObject({ status: 'needs_you', reason: { kind: 'provider_exhausted', provider: 'claude:opus', resetsAt } });
    await stage.advance(HOUR);
    await stage.changed();
    await stage.running(thread);
    expect(await shown(thread)).toMatchObject({ status: 'working' });
  });

  it('waits when all places of the Bot are taken', async () => {
    const threads: ThreadId[] = [];
    for (let count = 1; count <= 9; count += 1) {
      const thread = await stage.thread(`work${count}`);
      await stage.say(thread, 'Write');
      threads.push(thread);
    }
    await stage.advance();
    const all = await Promise.all(threads.map(shown));
    expect(all.filter(({ status }) => status === 'working')).toHaveLength(8);
    expect(all.filter(({ status }) => status === 'waiting')).toMatchObject([{ reason: { kind: 'concurrency_full', scope: 'bot' } }]);
  });

  it('knows the thread in which the Bot opened it, and why the Bot chose its model', async () => {
    await stage.say(MAIN, 'Write a report');
    await stage.finish(MAIN, { result: { open_thread: [{ localId: 'a', title: 'Report', request: 'Write it', provider: 'codex:sol', reason: 'It is long' }] } });
    const { threads } = await stage.board().current();
    expect([...threads.values()].find(({ title }) => title === 'Report')).toMatchObject({
      origin: 'bot', provider: 'codex:sol', providerReason: 'It is long', parent: { threadId: MAIN, title: null },
    });
    expect(threads.get(MAIN)).toMatchObject({ origin: 'main', title: null, unread: true });
  });

  it('that looks for conflicts shows only when it needs the owner', async () => {
    const check = checkThread(BOT);
    await stage.thread(check);
    await stage.say(check, 'Compare');
    await stage.running(check);
    expect((await stage.board().current()).threads.has(check)).toBe(false);
    await stage.finish(check, { result: { ask_user: { question: 'Which one?', answerKind: 'text' } } });
    expect(await shown(check)).toMatchObject({ status: 'needs_you', reason: { kind: 'question', question: 'Which one?' } });
  });
});

it('gives the newest picture also when it was asked before the last one was ready', async () => {
  const board = stage.board();
  const early = board.current();
  await stage.thread('work');
  expect((await board.current()).threads.has('work')).toBe(true);
  await early;
});

it('puts the threads that need the owner first, and the newest one first in each group', async () => {
  const [older, newer, busy] = [await stage.thread('older'), await stage.thread('newer'), await stage.thread('busy')];
  for (const thread of [older, newer]) {
    await stage.say(thread, 'Write');
    await stage.finish(thread, { result: { ask_user: { question: 'Go on?', answerKind: 'text' } } });
  }
  await stage.say(busy, 'Write');
  await stage.running(busy);
  const { threads } = await stage.board().current();
  expect(groupThreads([...threads.values()], { omitIdle: true }).map(({ status, threads: members }) => [status, members.map(({ id }) => id)])).toEqual([
    ['needs_you', ['newer', 'older']], ['working', ['busy']],
  ]);
});

describe('the board that follows the Host', () => {
  it('tells of a change once, tells the turns that ended before, and knows what runs', async () => {
    const turn = await stage.say(MAIN, 'Hello');
    await stage.running(MAIN);
    const told: string[] = [];
    stage.turnLog.onEnded(async ended => { told.push(ended.view.turn.id); });
    let running: ReadonlyMap<string, RunningTurn> = new Map();
    const board = stage.board({ live: { of: () => ({ approvals: [], todo: null }), follow: now => { running = now; } } });
    const pictures: string[] = [];
    board.onChanged(({ threads }) => pictures.push(threads.get(MAIN)?.status ?? 'none'));
    await board.start();
    try {
      expect([...running.values()]).toMatchObject([{ bot: BOT, thread: MAIN, turn, ordinal: 1 }]);
      expect(pictures).toEqual(['working']);
      board.nudge();
      await stage.finish(MAIN);
      await vi.waitFor(() => { expect(running.size).toBe(0); });
      expect(pictures.at(-1)).toBe('idle');
      expect(told).toContain(turn);
      const before = pictures.length;
      board.nudge();
      await new Promise(resolve => { setTimeout(resolve, 300); });
      expect(pictures).toHaveLength(before);
    } finally {
      await board.close();
    }
  });

  it('starts a blocked turn when the computer takes its model again', async () => {
    const thread = await stage.thread('work', 'claude:opus');
    await stage.changed({ missing: ['claude'] });
    await stage.say(thread, 'Write');
    await stage.advance();
    expect(await stage.block(thread)).toEqual({ kind: 'no_offer', reason: 'model_unavailable' });
    const board = stage.board();
    await board.start();
    try {
      Object.assign(stage.settings, { missing: [] });
      board.nudge();
      await vi.waitFor(async () => { expect(await stage.block(thread)).toBeNull(); });
    } finally {
      await board.close();
    }
  });

  it('starts a turn when the Host hears that the computer runs its model, also after the app knew it', async () => {
    await stage.bot(BOT, { model: 'agy' });
    await stage.greets(['agy']);
    await stage.say(MAIN, 'Write');
    await stage.advance();
    expect(await stage.block()).toEqual({ kind: 'no_offer', reason: 'tool_authorization_unsupported' });
    await stage.changed({ runsWithoutAsking: true });
    await stage.advance();
    expect(await stage.block()).toMatchObject({ kind: 'no_offer', reason: expect.stringContaining('does not advertise') });
    // The board begins with what the app knows, so only the greeting is news.
    const board = stage.board();
    stage.onNudge = () => board.nudge();
    await board.start();
    try {
      await stage.greets();
      await vi.waitFor(async () => { expect((await stage.state()).running).not.toBeNull(); });
    } finally {
      await board.close();
    }
  });
});
