import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@byok-sdk/protocol';
import {
  hash,
  HostLedger,
  type ExecutionServer,
  type ExtensionRowMetrics,
} from '@byok-sdk/server/execution-core';
import { BotCollaboration } from '../host.js';
import { botLedgerOptions } from '../compaction.js';
import { addTurn, stateOf } from '../model.js';
import { template } from '../k4-fixtures.test-support.js';
import { testProviderOptions } from '../provider-options.test-support.js';
import { DEFAULT_CONFIRMABLE } from '../schema.js';
import { confirmableActionDigest, NO_ACCOUNT_TARGET } from '../rules/standing-rules.js';
import { recordThreadTurnReport, renderThreadReportSummary, flushThreadReports } from '../rules/mailbox.js';
import { mainThreadId } from '../rules/threads.js';
import { terminalSummaryText } from '../rules/terminal-facts.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  vi.restoreAllMocks();
});

function stubExecutionServer(): ExecutionServer {
  const offers = new Map<string, unknown>();
  return {
    executions: {
      submit: async (input: { readonly taskId: string }) => {
        offers.set(input.taskId, input);
        return { taskId: input.taskId, state: 'Queued' as const };
      },
    },
    tasks: {
      offer: async (taskId: string) => offers.get(taskId) as never,
      attempt: async () => undefined,
      deviceTerminal: async () => undefined,
      cancel: async () => ({ cancelled: true }),
    },
    wakes: {
      schedule: async () => ({ scheduled: true }),
      cancel: async () => ({ cancelled: true }),
    },
    agentHome: {
      enqueueProjection: async () => ({ accepted: true }),
      readProjection: async () => undefined,
    },
  } as unknown as ExecutionServer;
}

interface MetricSnapshot {
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly placesRead: number;
  readonly placesWritten: number;
  readonly fullTransactions: number;
}

async function runBenchmarkAtScale(completedHistoryCount: number, mode: 'sibling_threads' | 'same_thread') {
  const dir = mkdtempSync(join(tmpdir(), `k8-prod-bench-${mode}-${completedHistoryCount}-`));
  let nowMs = 1_000_000;
  const metrics: ExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
  const ledger = new HostLedger(join(dir, 'host.sqlite'), 'product:bench', {
    ...botLedgerOptions,
    rowMetrics: metrics,
  });
  const startedCards: string[] = [];
  const bot = new BotCollaboration(stubExecutionServer(), ledger, {
    ...testProviderOptions(),
    botId: 'main',
    execution: template('device'),
    now: () => nowMs,
    contextTurnLimit: 8,
    dreaming: false,
    connector: {
      start: (card) => { startedCards.push(card.id); },
    },
  });
  cleanups.push(async () => {
    await bot.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Create one open target thread where steady-state commands run.
  const targetThread = await bot.openThread('main', { requestId: 'target-work', title: 'Target Work' });

  // Populate genuine completed history rows in SQLite `extension_rows` (`k8.turn`, `k8.thread`,
  // `k8.card`, `k8.question`, `k8.command`, `k8.budget`, `k8.schema`, `k4.intent`, `k4.execution`)!
  ledger.transaction((s) => {
    const state = stateOf(s.application);
    for (let i = 0; i < completedHistoryCount; i++) {
      const thId = mode === 'same_thread' ? targetThread : `hist-thread-${i}`;
      if (mode === 'sibling_threads') {
        state.threads[thId] = {
          id: thId,
          botId: 'main',
          title: `Archived ${i}`,
          origin: 'owner',
          state: 'open',
          lastTurnOrdinal: 0,
          createdAt: 10_000 + i,
        };
      }
      const turnId = `hist-turn-${i}`;
      const turn = addTurn(state, {
        id: turnId,
        root: turnId,
        botId: 'main',
        threadId: thId,
        source: 'user',
        request: `Historical prompt ${i}`,
        authority: 'owner',
      });
      if (mode === 'sibling_threads') {
        state.threads[thId]!.state = 'closed';
        state.threads[thId]!.closedAt = 20_000 + i;
      }
      turn.status = 'succeeded';
      turn.conclusion = 'succeeded';
      turn.reported = true;
      turn.endSeq = ++state.sequence;
      turn.endedAt = 30_000 + i;
      state.threads[thId]!.last = {
        turnId,
        status: 'succeeded',
        conclusion: 'succeeded',
        endSeq: turn.endSeq,
        endedAt: turn.endedAt,
      };
      state.cards[`hist-card-${i}`] = {
        id: `hist-card-${i}`,
        turnId,
        action: { action: 'send_message', summary: `Sent ${i}`, draft: { text: `hi ${i}` } },
        actionDigest: confirmableActionDigest(DEFAULT_CONFIRMABLE[0]),
        target: NO_ACCOUNT_TARGET,
        state: 'confirmed',
        expiresAt: 40_000 + i,
        decidedAt: 31_000 + i,
        conclusion: 'succeeded',
        result: { ok: true },
        outcome: { kind: 'done', result: { ok: true } },
      };
      state.questions[`hist-q-${i}`] = {
        id: `hist-q-${i}`,
        turnId,
        value: { question: `Done ${i}?`, answerKind: 'text' },
        answer: 'yes',
        answeredBy: 'owner',
        answeredAt: 32_000 + i,
      };
      (state.commands ??= {})[`hist-cmd-${i}`] = {
        evidence: hash(['hist', i]),
        result: { revision: i + 1, disposition: { outcome: 'accepted', value: turnId }, outbox: [] },
        root: turnId,
      };
      state.schemas[turnId] = { type: 'object', properties: {} };
    }
    // Seed one pending card on targetThread for `decide` + `settleCard` benchmark.
    const originId = 'card-origin-turn';
    const origin = addTurn(state, {
      id: originId,
      root: originId,
      botId: 'main',
      threadId: targetThread,
      source: 'user',
      request: 'Prepare card',
      authority: 'owner',
    });
    origin.status = 'succeeded';
    origin.conclusion = 'succeeded';
    origin.reported = true;
    origin.endSeq = ++state.sequence;
    origin.endedAt = 50_000;
    state.threads[targetThread]!.last = {
      turnId: originId,
      status: 'succeeded',
      conclusion: 'succeeded',
      endSeq: origin.endSeq,
      endedAt: origin.endedAt,
    };
    state.cards['bench-card'] = {
      id: 'bench-card',
      turnId: originId,
      action: { action: 'send_message', summary: 'Send benchmark message', draft: { text: 'hello' } },
      actionDigest: confirmableActionDigest(DEFAULT_CONFIRMABLE[0]),
      target: NO_ACCOUNT_TARGET,
      state: 'pending',
      expiresAt: nowMs + 86_400_000,
    };
  });

  const totalExtensionRows = ledger.readRows(tx => {
    const row = tx.db.prepare('SELECT COUNT(*) AS n FROM extension_rows WHERE tenant_id = ?').get(tx.tenant) as { n: number };
    return Number(row.n);
  });

  const txSpy = vi.spyOn(ledger, 'transaction');
  const measure = async <T>(fn: () => Promise<T> | T): Promise<{ readonly value: T; readonly stat: MetricSnapshot }> => {
    metrics.rowsRead = 0;
    metrics.rowsWritten = 0;
    metrics.placesRead = 0;
    metrics.placesWritten = 0;
    metrics.checksRun = 0;
    txSpy.mockClear();
    const value = await fn();
    return {
      value,
      stat: {
        rowsRead: metrics.rowsRead,
        rowsWritten: metrics.rowsWritten,
        placesRead: metrics.placesRead,
        placesWritten: metrics.placesWritten,
        fullTransactions: txSpy.mock.calls.length,
      },
    };
  };

  nowMs += 1_000;
  const markViewed = (await measure(() => bot.markThreadViewed(targetThread))).stat;
  const renameThread = (await measure(() => bot.renameThread(targetThread, 'Target Work Renamed'))).stat;
  const allow = await measure(() => bot.allowRule({ scope: { scope: 'bot', botId: 'main' }, action: 'send_message' }));
  const standingRules = (await measure(() => bot.standingRules())).stat;
  const revokeRule = (await measure(() => bot.revokeRule(allow.value.id))).stat;
  const setAutonomy = (await measure(() => bot.setBotAutonomy('main', 'observe'))).stat;
  const clearContext = (await measure(() => bot.clearContext('main'))).stat;
  const setRootLimit = (await measure(() => bot.setRootLimit('card-origin-turn', { maxTokens: 5_000 }))).stat;
  const rootSpent = (await measure(() => bot.rootBudgetSpent('card-origin-turn'))).stat;
  const inputRoot = (await measure(() => bot.inputRoot('missing-key', { threadId: targetThread }))).stat;
  const decideCard = (await measure(() => bot.decide('bench-card', 'confirmed'))).stat;
  expect(startedCards).toEqual(['bench-card']);
  const settleCard = (await measure(() => bot.settleCard('bench-card', { result: { ok: true } }))).stat;
  const inputTurn = await measure(() => bot.input('bench-probe', 'Execute probe', { threadId: targetThread }));
  expect(typeof inputTurn.value).toBe('string');

  return {
    totalExtensionRows,
    stats: {
      markViewed,
      renameThread,
      allowRule: allow.stat,
      standingRules,
      revokeRule,
      setAutonomy,
      clearContext,
      setRootLimit,
      rootSpent,
      inputRoot,
      decideCard,
      settleCard,
      input: inputTurn.stat,
    },
  };
}

describe('GK4B-005: production BotCollaboration 10x-history constant row-read/write benchmark', () => {
  it('reads and writes the EXACT same number of SQLite rows at 1x vs 10x completed history across sibling threads', async () => {
    const at1x = await runBenchmarkAtScale(5, 'sibling_threads');
    const at10x = await runBenchmarkAtScale(50, 'sibling_threads');

    // Sanity check: SQLite genuinely stores ~10x more rows at 10x scale!
    expect(at10x.totalExtensionRows).toBeGreaterThan(at1x.totalExtensionRows * 5);

    // Every single hot production BotCollaboration command reads & writes the EXACT same row counts at 1x and 10x!
    expect(at10x.stats).toEqual(at1x.stats);

    // And ZERO full-state HostLedger.transaction() scans occurred across all 13 production commands!
    for (const [name, stat] of Object.entries(at10x.stats)) {
      expect(stat.fullTransactions, `${name} must not fall back to full HostLedger.transaction()`).toBe(0);
    }
  }, 30_000);

  it('reads and writes the EXACT same number of SQLite rows at 1x vs 10x completed turns on the SAME open thread (> contextTurnLimit)', async () => {
    const at1x = await runBenchmarkAtScale(25, 'same_thread');
    const at10x = await runBenchmarkAtScale(250, 'same_thread');

    expect(at10x.totalExtensionRows).toBeGreaterThan(at1x.totalExtensionRows * 6);
    expect(at10x.stats).toEqual(at1x.stats);
    for (const [name, stat] of Object.entries(at10x.stats)) {
      expect(stat.fullTransactions, `${name} must not fall back to full HostLedger.transaction()`).toBe(0);
    }
  }, 30_000);

  it('enforces 64-slot queue+openAsks on O(1) input, monotonic list keys after deletion, k8.note loading on row sync, and render-on-read terminal summaries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-audit-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'audit-tenant', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const server = stubExecutionServer();
    let now = 1_000_000;
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      connector: { start: () => {} },
    });
    cleanups.push(() => bot.close());

    // 1. O(1) input enforces combined 64-slot queue + openAsks limit (Settled #1/#6, Correction #20).
    const threadId = bot.mainThreadId();
    ledger.transaction(({ application }) => {
      const state = stateOf(application);
      const origin = addTurn(state, { id: 'origin-asks', root: 'origin-asks', botId: 'main', threadId, source: 'user', request: 'seed', authority: 'owner' });
      origin.status = 'succeeded';
      origin.conclusion = 'succeeded';
      origin.endSeq = ++state.sequence;
      origin.endedAt = now;
      for (let i = 0; i < 4; i++) {
        state.questions[`open-q-${i}`] = { id: `open-q-${i}`, turnId: origin.id, value: { question: `Q${i}?`, answerKind: 'text' } };
      }
      for (let i = 0; i < 60; i++) {
        addTurn(state, { id: `queued-${i}`, root: `queued-${i}`, botId: 'main', threadId, source: 'user', request: `msg ${i}`, authority: 'owner' });
      }
    });
    const fullTxSpy = vi.spyOn(ledger, 'transaction');
    await expect(bot.input('overflow-65', 'Too many queued+asks', { threadId })).rejects.toThrow(/queue_full/);
    expect(fullTxSpy).toHaveBeenCalledTimes(0);

    // 2. Monotonic list-key allocation after deleting an earlier k8.audit row (zero StoreConflictError).
    ledger.transaction(({ application }) => {
      const state = stateOf(application);
      state.audit.push('audit-0', 'audit-1', 'audit-2');
    });
    ledger.rowTransaction(tx => {
      tx.deleteRow('k8.audit', '0');
    });
    // Trigger O(1) appendK8AuditRow -> commitK8Slice after deleting earliest row '0'.
    await expect(bot.setBotAutonomy('main', 'observe', { id: 'unverified', kind: 'user', verified: false } as never)).rejects.toThrow(/unverified_sender/);
    const auditRows = ledger.readRows(tx => tx.places('k8.audit', 'ord', '', { limit: 100 }).map(p => ({
      key: p.key,
      body: JSON.parse(tx.loadRows([{ area: 'k8.audit', key: p.key }]).get(`k8.audit\0${p.key}`)!.value) as string,
    })));
    expect(auditRows.map(r => r.body)).toEqual(['audit-1', 'audit-2', expect.stringContaining('unverified_sender')]);
    expect(Number(auditRows.at(-1)!.key)).toBeGreaterThan(2);

    // 3. Row-backed sync loads k8.note so teamNotes reach frozen turn instructions!
    const noteDir = mkdtempSync(join(tmpdir(), 'byok-k8-note-'));
    cleanups.push(() => rmSync(noteDir, { recursive: true, force: true }));
    const noteLedger = new HostLedger(join(noteDir, 'ledger.db'), 'note-tenant', botLedgerOptions);
    cleanups.push(() => noteLedger.close());
    const noteBot = new BotCollaboration(server, noteLedger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      connector: { start: () => {} },
    });
    cleanups.push(() => noteBot.close());
    noteLedger.transaction(({ application }) => {
      const state = stateOf(application);
      state.team.notes.push({ id: 'n-shared', text: 'Shared team policy alpha' });
    });
    await noteBot.input('check-note', 'Read shared notes', { threadId: noteBot.mainThreadId() });
    await noteBot.drain();
    const frozenInstructions = Object.values(noteLedger.snapshot().intents).map(i => String(i.execution.payload.instruction ?? ''));
    expect(frozenInstructions.some(text => text.includes('Shared team policy alpha'))).toBe(true);

    // 4. Render-on-read thread report resolves task.complete.finalMessage when status_note is absent!
    const execState = stateOf({});
    execState.threads['exec-1'] = { id: 'exec-1', botId: 'main', origin: 'bot', state: 'open', title: 'Exec 1', createdAt: now, lastTurnOrdinal: 0 };
    execState.threads[mainThreadId('main')] = { id: mainThreadId('main'), botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const execTurn = addTurn(execState, { id: 'exec-turn-1', root: 'root-r', botId: 'main', threadId: 'exec-1', source: 'thread_open', request: 'work', authority: 'owner' });
    execTurn.status = 'succeeded';
    execTurn.conclusion = 'succeeded';
    execTurn.endSeq = ++execState.sequence;
    execTurn.endedAt = now;
    const envelope = createEnvelope('task.complete', {
      executor: { id: 'exec-device' },
      summary: 'Fallback summary',
      finalMessage: 'Final executor answer without status_note',
      sessionRef: 'sess-1',
    }, { taskId: 'task-1' });
    const resolveText = (tid: string) => (tid === execTurn.id ? terminalSummaryText(envelope) : undefined);
    const report = recordThreadTurnReport(
      execState,
      execTurn,
      { threadId: 'exec-1', status: 'ready_for_review', reason: { kind: 'reply', turnId: execTurn.id, seq: execTurn.endSeq } },
      'Final executor answer without status_note',
      now,
      () => false,
      resolveText,
    )!;
    expect(renderThreadReportSummary(execState, report, resolveText)).toBe('Final executor answer without status_note');
    const created = flushThreadReports(execState, () => false, now + 5_000, undefined, resolveText);
    expect(created).toHaveLength(1);
    expect(execState.turns[created[0]!]!.request).toContain('Final executor answer without status_note');
  }, 30_000);
});
