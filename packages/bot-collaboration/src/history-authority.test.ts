import { measure } from './windows-timing.test-support';
let timing: ReturnType<typeof measure>;
import { afterEach, expect, it, vi } from 'vitest';
import { canonical, hash } from '@byok-sdk/server/execution-core';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { BotCollaboration } from './host';
import type { ContextTurn } from './schema';
import { mainThreadId } from './rules/threads';
import { botLedgerOptions } from './compaction';
import { waitForTurnEnd } from '../../../scripts/testing/host-turn';

let fixture: TestHost | undefined, bot: BotCollaboration | undefined;
afterEach(async () => { timing?.close(); timing = undefined; await bot?.close(); await fixture?.close(); bot = fixture = undefined; });

const INJECTED: ContextTurn[] = [
  { id: 'cloud-1', root: 'cloud-1', threadId: mainThreadId('main'), source: 'user', request: 'Injected earlier request', status: 'succeeded', conclusion: 'succeeded', outcomeSummary: [] },
  { id: 'cloud-2', root: 'cloud-2', threadId: mainThreadId('main'), source: 'user', request: 'Injected later request', status: 'succeeded', outcomeSummary: ['ask_user'], reply: 'Injected reply text' },
];
/** Real SQLite HostLedger, embedded server, HTTP and daemon. The history authority is a scripted function. */
const PACKED = INJECTED.map(({ id, root, source, request, status, conclusion, outcomeSummary, reply }) => ({
  lines: [{ speaker: source, text: request }, ...(reply === undefined ? [] : [{ speaker: 'bot', text: reply }])],
  meta: { id, root, status, ...(conclusion === undefined ? {} : { conclusion }), outcomeSummary } }));
async function open(history: (input: { botId: string; turnId: string }) => Promise<readonly ContextTurn[]>, historyTimeoutMs?: number) {
  fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions, consume: (wake, signal) => bot!.consume(wake, signal) });
  bot = new BotCollaboration(fixture.server, fixture.ledger, { ...testProviderOptions(), botId: 'main', connector: { start: () => {} }, execution: template(fixture.deviceId), history, historyTimeoutMs, dreaming: false });
  return { fixture, bot };
}
function contextOf(host: BotCollaboration, turnId: string): { history: { recent: unknown[] } } {
  const instruction = host.core.intent(turnId)!.execution.payload.instruction;
  if (typeof instruction !== 'string') throw new Error('Expected an inline instruction');
  return JSON.parse(instruction.slice(instruction.indexOf('\nContextPack:\n') + '\nContextPack:\n'.length)) as { history: { recent: unknown[] } };
}

it('#606 acceptance 4: the ContextPack has the injected history, and the collaboration state stores none of it', async ({ signal }) => {
  const reads: Array<{ botId: string; turnId: string }> = [];
  const { fixture, bot } = await open(async input => { reads.push(input); return INJECTED; });
  timing = measure('history', fixture.daemon);
  const first = await bot.input('k1', 'First', { threadId: bot.mainThreadId() });
  expect(reads).toEqual([{ botId: 'main', threadId: mainThreadId('main'), turnId: first }]);
  expect(contextOf(bot, first).history.recent).toEqual(PACKED);
  expect(bot.snapshot().turns[first]!.historyDigest).toBe(hash(canonical(INJECTED)));
  // #1318: the digest covers the reply text.
  expect(bot.snapshot().turns[first]!.historyDigest).not.toBe(hash(canonical(INJECTED.map(({ reply: _reply, ...row }) => row))));
  const stored = JSON.stringify(bot.snapshot());
  for (const row of INJECTED) {
    expect(stored).not.toContain(row.request);
    expect(stored).not.toContain(row.id);
  }
  expect(stored).not.toContain('Injected reply text');
  // input() dispatched the Turn. Keep both event waits inside the original deadlines
  // so polling never makes a full Host pass compete with the daemon.
  const taskId = bot.core.intent(first)!.taskId;
  timing?.begin();
  const session = await vi.waitFor(async () => {
    const started = await fixture.adapter.whenStarted(taskId);
    expect(fixture.adapter.sessions.has(taskId)).toBe(true);
    return started;
  });
  timing?.done();
  timing?.begin();
  const submitted = session.finish({});
  await vi.waitFor(async () => {
    await submitted;
    await waitForTurnEnd(bot, first, signal);
    expect(bot.snapshot().turns[first]!.status).toBe('succeeded');
  });
  timing?.done();
  // The device's own earlier Turn is not history in this mode: only the authority's rows are.
  const second = await bot.input('k2', 'Second', { threadId: bot.mainThreadId() });
  expect(contextOf(bot, second).history.recent.map(row => (row as { meta: { id: string } }).meta.id)).toEqual(['cloud-1', 'cloud-2']);
});

it('leaves a Turn queued while its history read fails or returns another shape, and freezes it after a good read', async () => {
  // The timer can read again at any time, so each answer holds until the test changes it.
  let mode: 'offline' | 'bad' | 'badReply' | 'good' = 'offline';
  const { bot } = await open(async () => {
    if (mode === 'offline') throw new Error('authority offline');
    return (mode === 'bad' ? [{ id: 'bad' }] : mode === 'badReply' ? [INJECTED[0], { ...INJECTED[1], reply: 1 }] : INJECTED) as readonly ContextTurn[];
  });
  const turnId = await bot.input('k1', 'First', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(turnId)).toBeUndefined();
  expect(bot.snapshot().turns[turnId]).toMatchObject({ status: 'queued' });
  for (const bad of ['bad', 'badReply'] as const) {
    mode = bad;
    await bot.drain();
    expect(bot.core.intent(turnId)).toBeUndefined();
  }
  mode = 'good';
  await bot.drain();
  expect(contextOf(bot, turnId).history.recent).toEqual(PACKED);
});

it('counts a history read still open after historyTimeoutMs as failed, so the Turn stays queued and the Host keeps working', async () => {
  let stall = true;
  const { bot } = await open(async () => stall ? new Promise<never>(() => {}) : INJECTED, 50);
  const turnId = await bot.input('k1', 'First', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(turnId)).toBeUndefined();
  expect(bot.snapshot().turns[turnId]).toMatchObject({ status: 'queued' });
  // The exclusive queue is free: another input still commits while the authority stalls.
  const other = await bot.input('k2', 'Second', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(other)).toBeUndefined();
  stall = false;
  await bot.drain();
  expect(contextOf(bot, turnId).history.recent).toEqual(PACKED);
});

it('refuses a history timeout outside 1 ms to 2^31 - 1 ms', async () => {
  fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions, consume: (wake, signal) => bot!.consume(wake, signal) });
  for (const historyTimeoutMs of [0, 2_147_483_648, 1.5]) {
    expect(() => new BotCollaboration(fixture!.server, fixture!.ledger, { ...testProviderOptions(), botId: 'main', connector: { start: () => {} }, execution: template(fixture!.deviceId),
      historyTimeoutMs })).toThrow(/Invalid history timeout|nonnegative safe integer/);
  }
});
