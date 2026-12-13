import { measure } from './windows-timing.test-support';
let timing: ReturnType<typeof measure>;
import { afterEach, expect, it, vi, describe } from 'vitest';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { hash, taskId } from '@byok-sdk/server/execution-core';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { openLTestHost, type LTestHost } from './l-test-host.test-support';
import { BotCollaboration } from './host';
import { botLedgerOptions } from './compaction';
import { stateOf } from './model';
import { addRoutineThread } from './rules/thread-actions';
import { createDefinition } from './routines';
import { occurrenceView, routineVectors, routineView, type RoutineSubject } from './routine-vectors.test-support';

// #793 D2f-1: the routine vectors on the K8 L Host. Only the Bot Host and its K4 core read the test clock.
const opened: Array<{ fixture: LTestHost; bot: BotCollaboration }> = [];
afterEach(async () => { timing?.close(); timing = undefined;
  for (const { fixture, bot } of opened.splice(0).reverse()) { await bot.close(); await fixture.close(); }
});

async function ledgerSubject(): Promise<RoutineSubject> {
  let clock = Date.now(), bot: BotCollaboration | undefined;
  const fixture = await openLTestHost({ deviceCredentials: new InMemoryDeviceCredentialBackend(),
    ledgerOptions: botLedgerOptions, consume: (wake, signal) => bot!.consume(wake, signal) });
  bot = new BotCollaboration(fixture.server, fixture.ledger, { ...testProviderOptions(), botId: 'main', execution: template(fixture.deviceId), connector: { start: () => {} },
    now: () => clock, dreaming: false });
  opened.push({ fixture, bot });
  if (expect.getState().currentTestName?.includes('at most eight')) timing = measure('routine');
  // Test fixture: the cases create routines through the Main Bot's outcomes (#1229).
  fixture.ledger.transaction(s => { stateOf(s.application).team.bots.main!.autonomy = 'auto'; });
  const host = bot, ledger = () => fixture.ledger.snapshot();
  const intentOf = (key: string) => ledger().intents[hash(key)];
  return {
    now: () => clock,
    at: now => { clock = now; },
    change: edit => { fixture.ledger.transaction(s => { edit(stateOf(s.application)); }); },
    retire: turnId => { fixture.ledger.transaction((_, rows) => rows.retire('turn', turnId)); },
    addRoutine: async (owner, schedule) => {
      const definition = createDefinition(Object.values(ledger().routines), owner, taskId(`seed:${owner}`, 0), 0,
        { localId: 'new_routine_1', schedule, prompt: 'Daily report' }, 'bot');
      fixture.ledger.transaction(s => { addRoutineThread(stateOf(s.application), owner, definition.id, 'Daily report', 0); });
      await host.core.addRoutine(definition);
      return definition.id;
    },
    input: (key, request) => host.input(key, request, { threadId: host.mainThreadId() }),
    start: async turnId => {
      // K4 must see the device claim before the clock moves, or the wait limit expires the Turn.
      timing?.begin();
      await vi.waitFor(async () => {
        const taskId = intentOf(turnId)!.taskId;
        const attempt = await fixture.server.tasks.attempt(taskId);
        // During admission the daemon needs this same event loop. Each full Host pass
        // rewrites the growing SQLite ledger even when the offer has not changed.
        if (attempt?.status !== 'offered') {
          const before = performance.now(); await host.drain(); timing?.drain(before);
        }
        const started = ledger().executions[taskId]?.started;
        expect(started, [attempt?.status, attempt?.terminalCause].filter(Boolean).join(': ')).toBe(true);
      }, { timeout: 10_000 });
      timing?.done();
    },
    finish: async (turnId, document) => {
      await vi.waitFor(() => expect(fixture.adapter.sessions.has(intentOf(turnId)!.taskId)).toBe(true), { timeout: 10_000 });
      await fixture.adapter.sessions.get(intentOf(turnId)!.taskId)!.finish(document);
      timing?.begin();
      await vi.waitFor(async () => {
        // K4 settles the intent on the terminal event. Then flush the resulting K8 work.
        expect(intentOf(turnId)!.conclusion).toBeDefined();
        const before = performance.now(); await host.drain(); timing?.drain(before);
      }, { timeout: 10_000 });
      timing?.done();
    },
    fire: async id => {
      const next = ledger().routines[hash(id)]!.next!;
      await host.consume({ wakeId: `delivery:${next.dedupKey}`, dedupKey: next.dedupKey, availableAt: next.availableAt, deliveredAt: clock, delivery: 1 },
        new AbortController().signal);
    },
    sync: () => host.drain(),
    cancelTurn: async turnId => {
      const result = await host.cancelTurn(turnId);
      if ('drainError' in result) {
        // The cancel verb committed; other work failed in the same drain and remains pending for retry, so do not reject.
        console.error('Cancellation committed; drain failed. Failed jobs remain pending for retry on the next drain.', result.drainError);
      }
    },
    update: action => host.updateRoutine('main', action),
    lifecycle: (id, value) => host.setRoutineLifecycle('main', id, value),
    end: id => host.endRoutine(id),
    routine: id => { const row = ledger().routines[hash(id)]; return row && routineView(row); },
    reserved: async id => (await fixture.server.wakes.pending()).filter(wake => wake.dedupKey.startsWith(`${id}:`)).map(wake => wake.availableAt),
    occurrences: id => {
      const state = ledger();
      return Object.values(state.occurrences).filter(row => row.routineId === id).sort((a, b) => a.trigger.plannedAt - b.trigger.plannedAt)
        .map(row => occurrenceView(row, row.intentId === undefined ? undefined : state.intents[row.intentId]));
    },
    intent: key => {
      const state = ledger(), row = state.intents[hash(key)];
      return row && { key: row.key, source: row.source, waitUntil: row.waitUntil, retryUntil: row.retryUntil ?? null, conclusion: row.conclusion ?? null,
        tried: row.attempts > 0, instruction: row.execution.payload.instruction as string };
    },
    state: () => host.snapshot(),
  };
}
it.each([new Error('Host job failed'), undefined])('reports a committed routine cancellation drain error (%s)', async drainError => {
  const subject = await ledgerSubject(), host = opened.at(-1)!.bot;
  const cancel = vi.spyOn(host, 'cancelTurn').mockResolvedValueOnce({ turnId: 'cancelled-turn', result: 'cancelled', drainError });
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(subject.cancelTurn('cancelled-turn')).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]![1]).toBe(drainError);
  } finally { cancel.mockRestore(); report.mockRestore(); }
});

routineVectors({ describe, it, expect }, 'L BotCollaboration', ledgerSubject);
