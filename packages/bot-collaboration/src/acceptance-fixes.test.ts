import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { hash } from '@byok-sdk/server/execution-core';
import { openTeam, seedBots, updateBotInLedger, type TestTeam } from './__tests__/team.test-support';
import { projectionRequestId } from './team';
import { stateOf } from './model';

let fixture: TestTeam;
afterEach(async () => { await fixture?.close(); });
const host = () => fixture.host;
async function running(id: string) {
  await vi.waitFor(async () => {
    await host().drain();
    expect(fixture.adapter.sessions.has(host().core.intent(id)!.taskId)).toBe(true);
  }, { timeout: 5000 });
  return fixture.adapter.sessions.get(host().core.intent(id)!.taskId)!;
}
async function finish(id: string, document: unknown = {}) {
  await (await running(id)).finish(document);
  await vi.waitFor(async () => { await host().drain(); expect(host().snapshot().turns[id]?.status).toBe('succeeded'); }, { timeout: 5000 });
}
async function offered(id: string) {
  const offer = await fixture.server.tasks.offer(host().core.intent(id)!.taskId);
  if (!offer || !('instruction' in offer.payload) || typeof offer.payload.instruction !== 'string') throw new Error('Missing textual Agent offer');
  return { ...offer.payload, instruction: offer.payload.instruction };
}
async function context(id: string) {
  return JSON.parse((await offered(id)).instruction.split('ContextPack:\n')[1]!) as { rejectedActions: Array<{ botId: string; reason: string }> };
}
async function setup() {
  fixture = await openTeam();
  const ids = seedBots(fixture, [1, 2].map(i => ({ id: `bot-${i}`, name: `Bot ${i}`, role: 'Member', persona: `Persona ${i}`, model: 'default' })));
  const bots = Object.values(host().snapshot().team.bots).filter(b => b.id !== 'main');
  await vi.waitFor(async () => { await host().drain(); expect(bots.every(b => host().snapshot().team.bots[b.id]?.readyRevision === '1')).toBe(true); }, { timeout: 5000 });
  return { bots };
}

it('keeps real outcome refusals private to their originating Bot', async () => {
  const { bots } = await setup();
  const refusal = await host().input('private-main', 'Add a note', { threadId: host().mainThreadId() });
  fixture.ledger.transaction(s => { stateOf(s.application).team.notes = Array.from({ length: 20 }, (_, i) => ({ id: `note-${i}`, text: 'Note' })); });
  await finish(refusal, { team_note: { text: 'One more' } });
  const memberThread = await host().openThread(bots[0]!.id, { requestId: 'work', title: 'Work' });
  const memberRefusal = await host().input('private-member', 'Ask once', { threadId: memberThread });
  fixture.ledger.transaction(s => {
    const budget = stateOf(s.application).budgets[memberRefusal]!;
    budget.continuation = 4;
    budget.threadContinuations = { [memberThread]: 4 };
  });
  await finish(memberRefusal, { continue_thread: { request: 'continue' } });
  expect(host().snapshot().rejected).toEqual(expect.arrayContaining([
    expect.objectContaining({ botId: 'main', reason: 'Team note limit is 20' }),
    expect.objectContaining({ botId: bots[0]!.id, reason: 'Continuation budget is 4' }),
  ]));
  const member = await host().input('member-context', 'Read my own refusals', { threadId: memberThread });
  expect((await context(member)).rejectedActions).toEqual([expect.objectContaining({ botId: bots[0]!.id, reason: 'Continuation budget is 4' })]);
  expect((await offered(member)).instruction).not.toContain('Team note limit is 20');
  await finish(member);
  const main = await host().input('main-context', 'Read my own refusals', { threadId: host().mainThreadId() });
  expect((await context(main)).rejectedActions).toEqual([expect.objectContaining({ botId: 'main', reason: 'Team note limit is 20' })]);
  expect((await offered(main)).instruction).not.toContain('Continuation budget is 4');
  await finish(main);
});

it('offers the team note to the owner Main Bot', async () => {
  await setup();
  const ordinary = await host().input('main-ordinary', 'Manage through my own conversation', { threadId: host().mainThreadId() });
  const ordinaryKeys = Object.keys(host().snapshot().schemas[ordinary]!.properties!);
  expect(ordinaryKeys).toEqual(expect.arrayContaining(['team_note']));
  for (const removed of ['create_bot', 'update_bot', 'delete_bot']) expect(ordinaryKeys).not.toContain(removed);
  await finish(ordinary);
});

it('publishes a real conflicting persona failure, persists it, and recovers queued work with an owner retry', async () => {
  const { bots } = await setup();
  const bot = bots[0]!;
  const projection = { schemaVersion: 'bot-profile.v1', name: bot.name, role: bot.role, persona: 'Device-side revision two', model: bot.model };
  const payload = { requestId: projectionRequestId(['device-side-profile', bot.id]), agentRef: { agentId: bot.id, profileRevision: '2' },
    projectionHash: `sha256:${hash(projection)}`, projection };
  await fixture.server.enqueueAgentHomeProjection({ deviceId: fixture.deviceId, payload });
  await vi.waitFor(async () => expect(await fixture.server.readAgentHomeProjection(fixture.deviceId, payload.agentRef, payload.requestId))
    .toMatchObject({ status: 'applied' }), { timeout: 5000 });
  updateBotInLedger(fixture, { botId: bot.id, persona: 'Owner desired persona' });
  await vi.waitFor(async () => {
    await host().drain();
    expect(host().snapshot().team.homeOperations.find(o => o.botId === bot.id && o.request.payload.agentRef.profileRevision === '2'))
      .toMatchObject({ status: 'failed', error: 'conflict' });
  }, { timeout: 5000 });
  const queued = await host().input('waiting-persona', 'Resume after the persona is confirmed', { threadId: host().mainThreadId(bot.id) });
  expect(host().core.intent(queued)).toBeUndefined();
  expect(host().snapshot().turns[queued]).toMatchObject({ status: 'queued', profileFailure: { revision: '2', reason: 'conflict' } });
  expect(Object.values(fixture.ledger.snapshot().outbox)).toContainEqual(expect.objectContaining({ kind: 'projection',
    value: expect.objectContaining({ owner: bot.id, reason: 'conflict', recoverable: true }) }));
  await fixture.reopen();
  expect(host().snapshot().turns[queued]?.profileFailure?.reason).toBe('conflict');
  await host().retryPersona(bot.id);
  await fixture.reopen();
  await vi.waitFor(async () => {
    await host().drain();
    expect(host().snapshot().team.bots[bot.id]).toMatchObject({ revision: '3', readyRevision: '3' });
    expect(host().core.intent(queued)?.execution.payload.agentRef.profileRevision).toBe('3');
  }, { timeout: 5000 });
  expect(host().snapshot().turns[queued]).not.toHaveProperty('profileFailure');
  expect(host().snapshot().team.homeOperations.find(o => o.botId === bot.id && o.request.payload.agentRef.profileRevision === '2'))
    .toMatchObject({ status: 'failed', error: 'conflict' });
  expect(await readFile(join(fixture.root, 'homes', 'agents', bot.id, 'AGENTS.md'), 'utf8')).toBe('Owner desired persona');
  await finish(queued);
  await expect(host().retryPersona(bot.id)).rejects.toThrow('No failed persona delivery');
});
