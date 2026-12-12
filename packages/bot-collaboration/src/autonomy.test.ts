import { afterEach, expect, it, vi } from 'vitest';
import { openTeam, seedBots, type TestTeam } from './__tests__/team.test-support';
import { botRoutines } from './routines';

let fixture: TestTeam;
afterEach(async () => { await fixture?.close(); });
const host = () => fixture.host;
async function running(id: string) {
  let drained = false;
  await vi.waitFor(async () => {
    if (!drained) { await host().drain(); drained = true; }
    expect(fixture.adapter.sessions.has(host().core.intent(id)!.taskId)).toBe(true);
  }, { timeout: 5000 });
  return fixture.adapter.sessions.get(host().core.intent(id)!.taskId)!;
}
async function finish(id: string, document: unknown = {}) {
  await (await running(id)).finish(document);
  await vi.waitFor(async () => { await host().drain(); expect(host().snapshot().turns[id]?.status).toBe('succeeded'); }, { timeout: 5000 });
}
async function createTeam() {
  seedBots(fixture, [1, 2, 3].map(i => ({ id: `bot-${i}`, name: `Bot ${i}`, role: 'Reviewer', persona: `Persona ${i}`, model: 'default' })));
  const profiles = Object.values(host().snapshot().team.bots).filter(bot => bot.id !== 'main');
  await vi.waitFor(async () => {
    await host().drain();
    for (const profile of profiles) expect(host().snapshot().team.bots[profile.id]?.readyRevision).toBe(host().snapshot().team.bots[profile.id]?.revision);
  }, { timeout: 5000 });
  return { profiles };
}
const routine = (prompt: string) => ({ localId: 'new_routine_1', schedule: { hour: 9, minute: 0, tz: 'UTC' }, prompt });
const projections = () => Object.values(fixture.ledger.snapshot().outbox).filter(row => row.kind === 'projection');

it('starts a new Bot in auto (ADR-057 D10); switching to observe records autonomous actions without replaying on switch back', async () => {
  fixture = await openTeam();
  expect(host().autonomy('main')).toBe('auto');
  await host().setBotAutonomy('main', 'observe');
  expect(host().autonomy('main')).toBe('observe');
  const root = await host().input('routine', 'Create my daily routine and a thread', { threadId: host().mainThreadId() });
  // In observe: create_routine is recorded as would-do, while owner-input open_thread creates directly (ADR-057 D10).
  await finish(root, {
    create_routine: [routine('Daily report')],
    open_thread: [{ localId: 'new_thread_1', title: 'Direct task', request: 'Do it now', provider: 'default', reason: 'default' }],
  });
  const taskId = host().core.intent(root)!.taskId;
  expect(host().wouldDoRecords('main')).toEqual([expect.objectContaining({ botId: 'main', taskId, action: 'create_routine', index: 0, detail: routine('Daily report') })]);
  expect(host().threads('main').some(thread => thread.title === 'Direct task' && thread.origin === 'bot')).toBe(true);
  expect(botRoutines(Object.values(fixture.ledger.snapshot().routines))).toEqual([]);
  expect(Object.values(fixture.ledger.snapshot().outbox).filter(row => row.kind === 'schedule' || row.kind === 'cancel-wake')).toEqual([]);
  // The Host UI feed: one projection per would-do row.
  expect(projections()).toContainEqual(expect.objectContaining({ id: expect.stringMatching(/^would-do:/), value: expect.objectContaining({ action: 'create_routine' }) }));
  await host().setBotAutonomy('main', 'auto');
  expect(host().autonomy('main')).toBe('auto');
  expect(projections()).toContainEqual(expect.objectContaining({ id: expect.stringMatching(/^bot-autonomy:main:/), value: expect.objectContaining({ autonomy: 'auto' }) }));
  // Switching does not replay the observe record.
  expect(host().wouldDoRecords()).toHaveLength(1);
  expect(botRoutines(Object.values(fixture.ledger.snapshot().routines))).toEqual([]);
  const next = await host().input('routine-2', 'Create another routine', { threadId: host().mainThreadId() });
  await finish(next, { create_routine: [routine('Weekly report')] });
  expect(botRoutines(Object.values(fixture.ledger.snapshot().routines)).map(row => row.definition.prompt)).toEqual(['Weekly report']);
  expect(host().wouldDoRecords()).toHaveLength(1);
});

it('lets only the owner switch a Bot, and refuses an unknown Bot', async () => {
  fixture = await openTeam({ mainAutonomy: 'observe' });
  await expect(host().setBotAutonomy('main', 'auto', { id: 'intruder', kind: 'human' })).rejects.toThrow('not_owner');
  await expect(host().setBotAutonomy('main', 'auto', { id: '', kind: 'human' })).rejects.toThrow('unverified_sender');
  await expect(host().setBotAutonomy('missing', 'auto')).rejects.toThrow('archived or absent');
  expect(() => host().autonomy('missing')).toThrow('Bot not found');
  expect(host().autonomy('main')).toBe('observe');
});

it('creates new Bots in auto; when switched to observe, create_routine on main is recorded instead of applied', async () => {
  fixture = await openTeam();
  const { profiles } = await createTeam();
  const reviewer = profiles.find(profile => host().snapshot().team.bots[profile.id]?.mainBot === false)!;
  for (const profile of profiles) expect(profile.autonomy).toBe('auto');
  await host().setBotAutonomy(reviewer.id, 'observe');
  const root = await host().input('reviewer-observe', 'Plan a routine', { threadId: host().mainThreadId(reviewer.id) });
  const taskId = host().core.intent(root)!.taskId;
  await finish(root, { create_routine: [routine('Reviewer report')] });
  expect(host().wouldDoRecords(reviewer.id)).toEqual([
    expect.objectContaining({ taskId, action: 'create_routine', detail: routine('Reviewer report') }),
  ]);
  expect(botRoutines(Object.values(fixture.ledger.snapshot().routines))).toEqual([]);
  // In auto the same Bot applies its next outcome.
  await host().setBotAutonomy(reviewer.id, 'auto');
  expect(host().wouldDoRecords(reviewer.id)).toHaveLength(1);
  const again = await host().input('reviewer-auto', 'Plan again', { threadId: host().mainThreadId(reviewer.id) });
  await finish(again, { create_routine: [routine('Applied report')] });
  expect(botRoutines(Object.values(fixture.ledger.snapshot().routines)).map(row => row.definition.prompt)).toEqual(['Applied report']);
  expect(host().wouldDoRecords(reviewer.id)).toHaveLength(1);
});

it('keeps messageEgress, confirmable_action and ask_user outside the autonomy gate', async () => {
  fixture = await openTeam({ routeMessages: true, mainAutonomy: 'observe' });
  const work = await host().openThread('main', { requestId: 'effects', title: 'Effects' });
  const root = await host().input('effects', 'Send and ask', { threadId: work });
  await finish(root, { confirmable_action: [{ action: 'send_message', summary: 'Send', draft: { text: 'Hello' } }],
    ask_user: { question: 'Go on?', answerKind: 'text' } });
  expect(Object.values(host().snapshot().cards)).toHaveLength(1);
  expect(Object.values(host().snapshot().questions)).toHaveLength(1);
  expect(host().wouldDoRecords()).toEqual([]);
});