import { afterEach, expect, it, vi } from 'vitest';
import { openTeam, seedBots, type TestTeam } from './__tests__/team.test-support';
import type { BotProfile } from './team-model';

let fixture: TestTeam;
afterEach(async () => { await fixture?.close(); vi.restoreAllMocks(); });
const host = () => fixture.host;
async function running(id: string) {
  await host().drain();
  return fixture.adapter.whenStarted(host().core.intent(id)!.taskId);
}
async function finish(id: string, document: unknown = {}) {
  await (await running(id)).finish(document);
  await vi.waitFor(async () => { await host().drain(); expect(host().snapshot().turns[id]?.status).toBe('succeeded'); }, { timeout: 5000 });
}
/** Two ready Bots on the one device of the fixture, so their Agent FIFOs share its slots. */
async function twoBots(): Promise<[BotProfile, BotProfile]> {
  seedBots(fixture, [1, 2, 3].map(i => ({ id: `bot-${i}`, name: `Bot ${i}`, role: 'Reviewer', persona: `Persona ${i}`, model: 'default' })));
  const profiles = Object.values(host().snapshot().team.bots).filter(bot => bot.id !== 'main');
  await vi.waitFor(async () => {
    await host().drain();
    for (const profile of profiles) expect(host().snapshot().team.bots[profile.id]?.readyRevision).toBe(host().snapshot().team.bots[profile.id]?.revision);
  }, { timeout: 5000 });
  return [profiles[0]!, profiles[1]!];
}
/** Opens an executor thread on `botId` and submits `request` into it. */
async function openExecutorTurn(botId: string, request: string, key: string) {
  const threadId = await host().openThread(botId, { requestId: key, title: request });
  return host().input(key, request, { threadId });
}

it('keeps separate executor readers in flight across restart while the next main Turn waits for its writer', async () => {
  fixture = await openTeam();
  const [b] = await twoBots();
  const busy = await host().input('busy', 'Long work', { threadId: host().mainThreadId(b.id) });
  await running(busy);
  const first = await openExecutorTurn(b.id, 'One', 'ask-1');
  const second = await openExecutorTurn(b.id, 'Two', 'ask-2');
  expect(first).not.toBe(second);
  await running(first);
  await running(second);
  const keys = [busy, first, second];
  const before = keys.map(key => host().core.intent(key)!.taskId);
  const urgent = await host().input('urgent', 'Now, please', { threadId: host().mainThreadId(b.id) });
  expect(host().core.intent(urgent)?.phase).toBe('queued');

  await fixture.reopen();
  expect(keys.map(key => host().core.intent(key)!.taskId)).toEqual(before);
  expect(host().core.intent(urgent)?.phase).toBe('queued');
  await finish(busy);
  await running(urgent);
  await finish(urgent);
  await finish(first);
  await finish(second);
});

it('seals a main input batch after its writer settles while a separate executor reader is running', async () => {
  fixture = await openTeam({ bot: { coalesce: { windowMs: 60_000 } } });
  const [b] = await twoBots();
  const busy = await host().input('busy', 'Long work', { threadId: host().mainThreadId(b.id) });
  await running(busy);
  const request = await openExecutorTurn(b.id, 'One', 'ask-1');
  await running(request);
  const one = await host().input('one', 'First message', { threadId: host().mainThreadId(b.id) });
  const two = await host().input('two', 'Second message', { threadId: host().mainThreadId(b.id) });
  expect(two).toBe(one);
  expect(host().snapshot().inputBatches![one]).toMatchObject({ state: 'open' });
  expect(host().core.intent(one)).toBeUndefined();

  await finish(busy);
  await running(one);
  expect(host().core.intent(request)?.phase).toBe('inflight');
  expect(host().snapshot().inputBatches![one]).toMatchObject({ state: 'sealed', sealReason: 'idle' });
  expect(host().snapshot().turns[one]).toMatchObject({ source: 'user' });
  expect(host().snapshot().turns[one]!.inputIds).toHaveLength(2);
  await finish(one);
  await finish(request);
});

it('reserves one device slot for main work and never cancels a submitted execution to free one', async () => {
  fixture = await openTeam({ bot: { deviceConcurrency: 2 } });
  const [b, c] = await twoBots();
  await host().setBotAutonomy('main', 'auto');
  // B's own work takes one of the two slots.
  const busy = await host().input('busy', 'Long work', { threadId: host().mainThreadId(b.id) });
  await running(busy);
  // C's executor thread Turn is non-main work: with one slot free and one reserved for main, it must wait.
  const request = await openExecutorTurn(c.id, 'Check the totals', 'ask-c');
  expect(host().core.intent(request)).toBeUndefined();
  // Main work may take the last slot, and the held executor Turn is not cancelled.
  const urgent = await host().input('urgent', 'Now, please', { threadId: host().mainThreadId(c.id) });
  await running(urgent);
  expect(host().core.intent(request)).toBeUndefined();
  // One slot frees, but the other is still occupied: the executor Turn keeps waiting.
  await finish(urgent);
  await host().drain();
  expect(host().core.intent(request)).toBeUndefined();
  // With the device idle the held executor Turn starts; no submitted execution was cancelled.
  await finish(busy);
  await running(request);
  await finish(request);
});
