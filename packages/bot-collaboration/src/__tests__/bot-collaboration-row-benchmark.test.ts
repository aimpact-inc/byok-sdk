import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tenantId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import type { Json } from '@byok-sdk/host';
import { type ExecutionServer, HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import type { ExtensionRowMetrics } from '@byok-sdk/store/sqlite';
import { BotCollaboration } from '../host.js';
import { botLedgerOptions } from '../compaction.js';
import { addTurn, stateOf } from '../model.js';
import { template } from '../k4-fixtures.test-support.js';
import { testProviderOptions } from '../provider-options.test-support.js';
import { DEFAULT_CONFIRMABLE, DEFAULT_HANDOFF_BUDGETS } from '../schema.js';
import { confirmableActionDigest, isValidActionDigest, matchStoredStandingRule, NO_ACCOUNT_TARGET, PROPOSE_RULE_ACTION, standingRuleKey, allowStoredStandingRule } from '../rules/standing-rules.js';
import { retainableRoots, retainRoots, RetentionRefused } from '../retention.js';
import { cleanReplyTokens, resendUnknown } from '../delivery-routing.js';
import {
  consumeRootReports,
  flushThreadReports,
  flushThreadUntoldReports,
  mailboxDue,
  pendingThreadReports,
  recordThreadTurnReport,
  recordUntoldTurn,
  renderThreadReportSummary,
} from '../rules/mailbox.js';
import { mainThreadId } from '../rules/threads.js';
import { terminalSummaryText } from '../rules/terminal-facts.js';
import { botHistory, botTurnInstruction, historyRowFromTurn } from '../rules/context.js';
import { clearMainThreadContext } from '../rules/thread-actions.js';
import { openAskCountForThread, threadQueueLoad } from '../rules/turn.js';
import {
  LATER_MS,
  expireCard,
  recordCardLaterOutcome,
  settleCardRun,
  validateCardClaim,
} from '../rules/cards.js';
import { commitCommand, decideCommand } from '../rules/commands.js';
import { applyTurnOutcome } from '../rules/outcome.js';
import { expireQuestions, questionDue } from '../rules/questions.js';
import { syncTurn } from '../rules/sync.js';
import { outcomeOffer, outcomeSchema } from '../rules/schema.js';
import { admitUserInput as admitHostUserInput, coalescePolicy, sealDueBatches as sealHostDueBatches } from '../coalesce.js';
import { flushHostPendingCards } from '../host-flush.js';
import { applyK8DeliveryReadback, claimK8CardRunsInRows, computeNextTimerDelayMsFromRows, readK8OpenDeliveriesForFlush, readK8UnknownCards, recordK8CardLaterOutcome, settleK8CardInRows, UNKNOWN_READBACK_BATCH_LIMIT } from '../k8-row-ops.js';
import { inboundKey, type InboundMessage } from '../channel.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  vi.restoreAllMocks();
});

function stubExecutionServer() {
  const offers = new Map<string, { readonly taskId: string; readonly deviceId: string; readonly payload: { readonly agentRef: { readonly agentId: string; readonly profileRevision: string } } }>();
  const attempts = new Map<string, Record<string, unknown>>();
  const terminals = new Map<string, { readonly envelope: Record<string, unknown> }>();
  const server = {
    executions: {
      submit: async (input: { readonly taskId: string; readonly deviceId: string; readonly payload: { readonly agentRef: { readonly agentId: string; readonly profileRevision: string } } }) => {
        offers.set(input.taskId, input);
        attempts.set(input.taskId, {
          taskId: input.taskId,
          deviceId: input.deviceId,
          agentRef: input.payload.agentRef,
          status: 'claimed',
          claimedExecutor: { id: 'pi' },
          ownerDeviceId: input.deviceId,
        });
        return { taskId: input.taskId, state: 'Queued' as const };
      },
    },
    tasks: {
      offer: async (taskId: string) => {
        const input = offers.get(taskId);
        return (input && { taskId, deviceId: input.deviceId, type: 'task.offer', payload: input.payload, delivered: true }) as never;
      },
      attempt: async (taskId: string) => attempts.get(taskId) as never,
      deviceTerminal: async (taskId: string) => terminals.get(taskId) as never,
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
  return Object.assign(server, {
    completeTask(taskId: string, document: Record<string, unknown>) {
      const offer = offers.get(taskId);
      if (!offer) throw new Error(`No submitted offer for ${taskId}`);
      attempts.set(taskId, {
        taskId,
        deviceId: offer.deviceId,
        agentRef: offer.payload.agentRef,
        status: 'completed',
        claimedExecutor: { id: 'pi' },
        ownerDeviceId: offer.deviceId,
      });
      terminals.set(taskId, {
        envelope: {
          type: 'task.complete',
          task_id: taskId,
          payload: { document },
        },
      });
    },
    declineTask(taskId: string) {
      const offer = offers.get(taskId);
      if (!offer) throw new Error(`No submitted offer for ${taskId}`);
      attempts.set(taskId, {
        taskId,
        deviceId: offer.deviceId,
        agentRef: offer.payload.agentRef,
        status: 'declined',
        claimedExecutor: { id: 'pi' },
        ownerDeviceId: offer.deviceId,
      });
      terminals.set(taskId, {
        envelope: {
          type: 'task.decline',
          task_id: taskId,
          payload: { code: 'execution_declined', message: 'declined in bench' },
        },
      });
    },
  });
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
  const server = stubExecutionServer();
  const bot = new BotCollaboration(server, ledger, {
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

  // GK4B2-015: measure real device `task.complete` (with `applyOutcome` + projection publish),
  // `flushProjections` acknowledgement, and `task.decline` settlement at 1x vs 10x with 0 full transactions!
  const actionResultTurnId = hash(['action_result', 'bench-card']);
  const actionResultIntent = bot.core.intent(actionResultTurnId);
  expect(actionResultIntent).toBeDefined();
  server.completeTask(actionResultIntent!.taskId, { ask_user: { question: 'Follow-up?', answerKind: 'text' } });
  nowMs += 1_000;
  const terminalComplete = (await measure(() => bot.drain())).stat;
  const deliveredProjections: string[] = [];
  const flushProjections = (await measure(() => bot.core.flushProjections(async (id) => { deliveredProjections.push(id); }))).stat;
  expect(deliveredProjections.length).toBeGreaterThan(0);

  const probeIntent = bot.core.intent(inputTurn.value);
  expect(probeIntent).toBeDefined();
  server.declineTask(probeIntent!.taskId);
  nowMs += 1_000;
  const terminalDecline = (await measure(() => bot.drain())).stat;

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
      terminalComplete,
      flushProjections,
      terminalDecline,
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

  it('GK4B2-006/007/008/009/014: batch & pendingCard slot reservations, full-main deferred reports, per-root untold flushes, and ClearContext injected/digest parity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-gk4b2-clusterb-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'clusterb-tenant', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const server = stubExecutionServer();
    let now = 2_000_000;
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      coalesce: { windowMs: 1_000 },
      connector: { start: () => {} },
    });
    cleanups.push(() => bot.close());

    // 1. GK4B2-006 & GK4B2-007: coalesced batches + pendingCards reserve slots in the 64-slot queue & 16-ask limits.
    const mainId = bot.mainThreadId();
    ledger.transaction(({ application }) => {
      const state = stateOf(application);
      const origin = addTurn(state, { id: 'seed-b', root: 'seed-b', botId: 'main', threadId: mainId, source: 'user', request: 'seed', authority: 'owner' });
      origin.status = 'succeeded';
      origin.conclusion = 'succeeded';
      origin.endSeq = ++state.sequence;
      origin.endedAt = now;
      // 3 open questions + 1 preparing pendingCard = 4 reserved open asks (GK4B2-007).
      for (let i = 0; i < 3; i++) {
        state.questions[`q-${i}`] = { id: `q-${i}`, turnId: origin.id, value: { question: `Q${i}?`, answerKind: 'text' } };
      }
      state.pendingCards = {
        'pc-1': {
          id: 'pc-1',
          turnId: origin.id,
          botId: 'main',
          threadId: mainId,
          taskId: 'task-pc-1',
          action: { action: 'send_message', summary: 'Prepare send', draft: { text: 'hi' } },
          createdAt: now,
        },
      };
      for (let i = 0; i < 60; i++) {
        addTurn(state, { id: `q-turn-${i}`, root: `q-turn-${i}`, botId: 'main', threadId: mainId, source: 'user', request: `m${i}`, authority: 'owner' });
      }
      expect(openAskCountForThread(state, mainId)).toBe(4);
      expect(threadQueueLoad(state, mainId).total).toBe(64);
    });
    const fullTxBefore = vi.spyOn(ledger, 'transaction');
    // GK4B2-006 + GK4B2-007: 60 queued + 3 questions + 1 pendingCard = 64 -> coalesced input rejects queue_full in O(1) slice!
    await expect(bot.input('overflow-65-pending', 'Blocked by pendingCard + coalesce', { threadId: mainId })).rejects.toThrow(/queue_full/);
    expect(fullTxBefore).toHaveBeenCalledTimes(0);

    // Now drop pendingCard and turn q-turn-0 into active processing -> 59 queued + 3 questions = 62 -> add 1 question = 63,
    // so slot 64 opens a coalesced batch, joining that SAME batch succeeds, and slot 65 (new key / coalesce:false) rejects!
    ledger.transaction(({ application }) => {
      const state = stateOf(application);
      delete state.pendingCards;
      state.turns['q-turn-0']!.status = 'processing';
      state.questions['q-3'] = { id: 'q-3', turnId: 'seed-b', value: { question: 'Q3?', answerKind: 'text' } };
      expect(threadQueueLoad(state, mainId).total).toBe(63);
    });
    const batchId = await bot.input('batch-64-a', 'First in batch 64', { threadId: mainId });
    const joinedId = await bot.input('batch-64-b', 'Second in batch 64', { threadId: mainId });
    expect(joinedId).toBe(batchId);
    // Different authority or coalesce:false needs slot 65 -> rejects queue_full without creating a second batch!
    await expect(bot.input('overflow-65-bot', 'Different authority', { threadId: mainId, authority: 'bot' })).rejects.toThrow(/queue_full/);
    await expect(bot.input('overflow-65-direct', 'Bypass coalesce', { threadId: mainId, coalesce: false })).rejects.toThrow(/queue_full/);

    // 2. GK4B2-008: full main queue (64 reserved) defers due thread_report without throwing queue_full; materializes once capacity frees!
    const deferState = stateOf({});
    deferState.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    deferState.threads['exec-defer'] = { id: 'exec-defer', botId: 'main', origin: 'bot', state: 'open', title: 'Exec', createdAt: now, lastTurnOrdinal: 0 };
    for (let i = 0; i < 64; i++) {
      addTurn(deferState, { id: `main-full-${i}`, root: `main-full-${i}`, botId: 'main', threadId: mainId, source: 'user', request: `m${i}`, authority: 'owner' });
    }
    const doneExec = addTurn(deferState, { id: 'exec-done-1', root: 'root-defer', botId: 'main', threadId: 'exec-defer', source: 'thread_open', request: 'run', authority: 'owner' });
    doneExec.status = 'succeeded';
    doneExec.conclusion = 'succeeded';
    doneExec.endSeq = ++deferState.sequence;
    doneExec.endedAt = now;
    recordThreadTurnReport(
      deferState,
      doneExec,
      { threadId: 'exec-defer', status: 'ready_for_review', reason: { kind: 'reply', turnId: doneExec.id, seq: doneExec.endSeq } },
      'done',
      now,
      () => false,
    );
    expect(mailboxDue(deferState)).toEqual([]);
    expect(flushThreadReports(deferState, () => false, now + 5_000)).toEqual([]);
    expect(Object.values(deferState.mailbox!.reports)[0]!.consumedBy).toBeUndefined();
    // Free 1 slot on main -> deferred report materializes on next flush!
    deferState.turns['main-full-0']!.conclusion = 'succeeded';
    deferState.turns['main-full-0']!.status = 'succeeded';
    expect(mailboxDue(deferState)).toEqual([now + 3_000]);
    const materialized = flushThreadReports(deferState, () => false, now + 5_000);
    expect(materialized).toHaveLength(1);
    expect(Object.values(deferState.mailbox!.reports)[0]!.consumedBy).toBe(materialized[0]);

    // 3. GK4B2-009: per-root untold tracking flushes Root A immediately while Root B is queued on the SAME executor thread,
    // AND retains every completed turn ID of multi-turn Root C until Root C finishes!
    const multiState = stateOf({});
    multiState.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    multiState.threads['exec-shared'] = { id: 'exec-shared', botId: 'main', origin: 'bot', state: 'open', title: 'Shared Exec', createdAt: now, lastTurnOrdinal: 0 };
    const turnA1 = addTurn(multiState, { id: 'turn-A1', root: 'root-A', botId: 'main', threadId: 'exec-shared', source: 'thread_open', request: 'work A', authority: 'owner' });
    addTurn(multiState, { id: 'turn-B1', root: 'root-B', botId: 'main', threadId: 'exec-shared', source: 'thread_message', request: 'work B', authority: 'owner' });
    turnA1.status = 'succeeded';
    turnA1.conclusion = 'succeeded';
    turnA1.endSeq = ++multiState.sequence;
    turnA1.endedAt = now;
    expect(recordUntoldTurn(multiState, turnA1)).toBe(true);
    const flushedA = flushThreadUntoldReports(multiState, multiState.threads['exec-shared']!, now, () => false);
    expect(flushedA.map(r => r.turnId)).toEqual(['turn-A1']);
    expect(flushedA[0]!.status).toBe('ready_for_review');
    expect(multiState.threads['exec-shared']!.untold).toBeUndefined();

    // Multi-turn Root C (C1 followed by C2): C1 buffers while C2 is queued, then BOTH C1 & C2 flush when C2 finishes!
    const turnC1 = addTurn(multiState, { id: 'turn-C1', root: 'root-C', botId: 'main', threadId: 'exec-shared', source: 'thread_message', request: 'C1', authority: 'owner' });
    const turnC2 = addTurn(multiState, { id: 'turn-C2', root: 'root-C', botId: 'main', threadId: 'exec-shared', source: 'continuation', request: 'C2', authority: 'owner' });
    turnC1.status = 'succeeded';
    turnC1.conclusion = 'succeeded';
    turnC1.endSeq = ++multiState.sequence;
    turnC1.endedAt = now + 10;
    recordUntoldTurn(multiState, turnC1);
    expect(flushThreadUntoldReports(multiState, multiState.threads['exec-shared']!, now + 10, () => false)).toEqual([]);
    expect(multiState.threads['exec-shared']!.untold?.['root-C']).toEqual(['turn-C1']);
    turnC2.status = 'succeeded';
    turnC2.conclusion = 'succeeded';
    turnC2.endSeq = ++multiState.sequence;
    turnC2.endedAt = now + 20;
    recordUntoldTurn(multiState, turnC2);
    const flushedC = flushThreadUntoldReports(multiState, multiState.threads['exec-shared']!, now + 20, () => false);
    expect(flushedC.map(r => r.turnId)).toEqual(['turn-C1', 'turn-C2']);
    expect(multiState.threads['exec-shared']!.untold).toBeUndefined();

    // 4. GK4B2-014: ClearContext filters stored history, injected history, AND fresh-session digest identically while keeping waitingTurnIds!
    const clearState = stateOf({});
    clearState.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    clearState.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const preClear = addTurn(clearState, {
      id: 'pre-clear-turn', root: 'pre-clear-turn', botId: 'main', threadId: mainId, source: 'user',
      request: 'Secret before clear', authority: 'owner', forwardedFrom: { turnId: 'fwd-origin' },
    });
    preClear.status = 'succeeded';
    preClear.conclusion = 'succeeded';
    preClear.endSeq = ++clearState.sequence;
    preClear.endedAt = now;
    const waitingTurn = addTurn(clearState, {
      id: 'waiting-turn', root: 'waiting-turn', botId: 'main', threadId: mainId, source: 'user',
      request: 'Queued before clear', authority: 'owner',
    });
    clearMainThreadContext(clearState, mainId, now + 100);
    // Simulate waitingTurn completing after clear, then a post-clear turn freezing fresh!
    waitingTurn.status = 'succeeded';
    waitingTurn.conclusion = 'succeeded';
    waitingTurn.endSeq = ++clearState.sequence;
    waitingTurn.endedAt = now + 150;
    const postClear = addTurn(clearState, {
      id: 'post-clear-turn', root: 'post-clear-turn', botId: 'main', threadId: mainId, source: 'user',
      request: 'After clear', authority: 'owner',
    });
    const injectedRows = [
      historyRowFromTurn({ owner: 'main', ...preClear, reply: 'Pre-clear reply' }),
      historyRowFromTurn({ owner: 'main', ...waitingTurn, reply: 'Waiting reply' }),
    ];
    expect(botHistory(clearState, postClear).turns.map(t => t.id)).toEqual(['waiting-turn', 'post-clear-turn']);
    expect(botHistory(clearState, postClear, injectedRows).turns.map(t => t.id)).toEqual(['waiting-turn', 'post-clear-turn']);
    const limits = { turnLimit: 12, contextMaxBytes: 64 * 1024, instructionMaxBytes: 65_536, handoff: { recentBytes: 40 * 1024, earlyBytes: 6 * 1024, totalBytes: 46 * 1024 } };
    const freshLocal = botTurnInstruction(clearState, postClear, limits, [], undefined, undefined, undefined, undefined, undefined, 'fresh');
    const freshInjected = botTurnInstruction(clearState, postClear, limits, [], injectedRows, undefined, undefined, undefined, undefined, 'fresh');
    expect(freshLocal.instruction).not.toContain('pre-clear-turn');
    expect(freshLocal.instruction).not.toContain('Secret before clear');
    expect(freshLocal.instruction).toContain('waiting-turn');
    expect(freshInjected.instruction).not.toContain('pre-clear-turn');
    expect(freshInjected.instruction).not.toContain('Pre-clear reply');
    expect(freshInjected.instruction).toContain('waiting-turn');

    // 5. #646 #3: ClearContext filters cleared parent background AND excludes settled pre-clear cards & answered pre-clear questions while keeping open asks visible.
    clearState.threads['child-1'] = {
      id: 'child-1', botId: 'main', origin: 'bot', parentThreadId: mainId, state: 'open', title: 'Child', createdAt: now + 200, lastTurnOrdinal: 0,
    };
    clearState.cards['settled-pre'] = {
      id: 'settled-pre', turnId: preClear.id, action: { action: 'send_message', summary: 'old', draft: {} },
      state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now + 10, conclusion: 'succeeded', result: { ok: true },
      actionDigest: 'd', target: NO_ACCOUNT_TARGET,
    };
    clearState.cards['open-pre'] = {
      id: 'open-pre', turnId: preClear.id, action: { action: 'send_message', summary: 'still pending', draft: {} },
      state: 'pending', expiresAt: now + 86_400_000, actionDigest: 'd', target: NO_ACCOUNT_TARGET,
    };
    clearState.questions['answered-pre'] = {
      id: 'answered-pre', turnId: preClear.id, value: { question: 'Old Q', answerKind: 'text' },
      createdAt: now, answer: 'done', answeredAt: now + 10,
    };
    clearState.questions['open-pre-q'] = {
      id: 'open-pre-q', turnId: preClear.id, value: { question: 'Open Q', answerKind: 'text' }, createdAt: now,
    };
    const mainHist = botHistory(clearState, postClear);
    expect(mainHist.cards.map(c => c.id)).toEqual(['open-pre']);
    expect(mainHist.questions.map(q => q.id)).toEqual(['open-pre-q']);
    const childTurn = addTurn(clearState, {
      id: 'child-t1', root: 'child-t1', botId: 'main', threadId: 'child-1', source: 'thread_open', request: 'work', authority: 'owner',
    });
    const childHist = botHistory(clearState, childTurn);
    expect(childHist.background).toHaveLength(2);
    expect(JSON.stringify(childHist.background)).not.toContain('Secret before clear');
    expect(JSON.stringify(childHist.background)).toContain('Queued before clear');
    expect(JSON.stringify(childHist.background)).toContain('After clear');
  }, 30_000);

  it('GK4B2-010, GK4B2-011 & GK4B2-018: monotonic Bot stop persists across suspend/resume, validateCardClaim rejects incomplete approvals, and recordCardLaterOutcome enforces 24h cutoff', () => {
    const now = 1_770_000_000_000;
    const state = stateOf({});
    state.team.external = { revision: 1 };
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };

    // Pre-stop turn, approved card, expiring question, and queued turn.
    const preTurn = addTurn(state, { id: 't-pre', root: 't-pre', botId: 'main', threadId: mainId, source: 'user', request: 'before stop', authority: 'owner' });
    preTurn.createdAt = now;
    const queuedPre = addTurn(state, { id: 't-pre-q', root: 't-pre-q', botId: 'main', threadId: mainId, source: 'user', request: 'queued before stop', authority: 'owner' });
    queuedPre.createdAt = now;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    state.schemas[preTurn.id] = outcomeSchema('main', state, preTurn, ['default']);
    state.cards['c-pre'] = {
      id: 'c-pre', turnId: preTurn.id, action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
      state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now + 10, actionDigest: digest, target: NO_ACCOUNT_TARGET,
    };
    state.cards['c-running-pre'] = {
      id: 'c-running-pre', turnId: preTurn.id, action: { action: spec.action, summary: 'running', draft: { recipient: 'a', text: 'hi' } },
      state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now + 10, actionDigest: digest, target: NO_ACCOUNT_TARGET,
      run: { deadlineAt: now + 60_000 },
    };
    state.questions['q-pre'] = {
      id: 'q-pre', turnId: preTurn.id, createdAt: now, expiresAt: now + 60_000,
      value: { question: 'Proceed?', answerKind: 'single_choice', options: [{ id: 'yes', label: 'Yes' }], recommended: 'yes', undoable: true, expires: { minutes: 1, default: 'yes' } },
    };

    // Suspend via production applyTeamSnapshot, then resume ON THE SAME MILLISECOND CLOCK!
    const snapshotPorts = (t: number) => ({
      now: () => t,
      publish: () => {},
      teamBot: () => {},
    });
    decideCommand(state, {
      kind: 'team_snapshot',
      snapshot: { revision: 2, bots: [{ id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default', mainBot: true, participation: 'suspended' }] },
    }, snapshotPorts(now + 100), () => {});
    expect(state.team.bots.main!.stoppedAt).toBe(now + 100);
    expect(state.team.bots.main!.stopEpoch).toBe(1);

    decideCommand(state, {
      kind: 'team_snapshot',
      snapshot: { revision: 3, bots: [{ id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default', mainBot: true }] },
    }, snapshotPorts(now + 100), () => {});
    // Monotonic stoppedAt & stopEpoch persist after resume!
    expect(state.team.bots.main!.participation).toBeUndefined();
    expect(state.team.bots.main!.stoppedAt).toBe(now + 100);
    expect(state.team.bots.main!.stopEpoch).toBe(1);

    // Pre-stop confirmed card still fails claim (`bot_stopped`), pre-stop question withdraws on expiry & answer,
    // pre-stop queued turn cancels, pre-stop running turn cancels & outcome goes audit-only, and pre-stop card settle spawns no Turn!
    expect(validateCardClaim(state, state.cards['c-pre']!, spec, now + 200)).toMatchObject({ ok: false, reason: 'bot_stopped' });
    const answerPreResult = decideCommand(state, { kind: 'answer', questionId: 'q-pre', answer: 'yes' }, snapshotPorts(now + 200), () => {});
    expect(answerPreResult).toMatchObject({ outcome: 'refused', reasonCode: 'bot_stopped' });
    expect(state.questions['q-pre']!.closed).toBe(true);
    expect(state.questions['q-pre']!.closedReason).toBe('bot_stopped');
    expect(expireQuestions(state, now + 120_000, () => {})).toEqual([]);
    const syncOpts = {
      now: now + 200,
      models: ['default'],
      historyMode: false,
      routines: [],
      limits: { turnLimit: 12, contextMaxBytes: 64 * 1024, instructionMaxBytes: 65_536, handoff: { recentBytes: 40 * 1024, earlyBytes: 6 * 1024, totalBytes: 46 * 1024 } },
    };
    const runningStep = syncTurn(state, preTurn, {
      intent: () => ({ taskId: 'task-pre', status: 'running' }),
      executionStarted: () => true,
      executionStartedAt: () => now + 5,
      retired: () => undefined,
      failure: () => undefined,
    }, syncOpts, () => {});
    expect(runningStep).toEqual({ kind: 'cancel' });
    syncTurn(state, queuedPre, {
      intent: () => undefined,
      executionStarted: () => false,
      retired: () => undefined,
      failure: () => undefined,
    }, syncOpts, () => {});
    expect(queuedPre.conclusion).toBe('cancelled');
    expect(queuedPre.ending).toEqual({ kind: 'cancelled', reason: 'bot_stopped' });
    applyTurnOutcome(state, preTurn.id, 'task-pre', { ask_user: { question: 'Late Q', answerKind: 'text' } }, {
      now: () => now + 200,
      publish: () => {},
      manage: () => {},
      createRoutine: () => 'r',
      updateRoutine: () => {},
      cancelRoutine: () => {},
    });
    expect(state.audit).toContain('Outcome audit only: task-pre');
    expect(Object.keys(state.questions)).toEqual(['q-pre']);
    const turnCountBeforeSettle = Object.keys(state.turns).length;
    expect(settleCardRun(state.cards['c-running-pre'], { result: { sent: true } }, now + 200, state)).toEqual({ outcome: 'settled' });
    expect(state.cards['c-running-pre']!.conclusion).toBe('succeeded');
    expect(Object.keys(state.turns)).toHaveLength(turnCountBeforeSettle);

    // Post-resume work succeeds even at the exact same millisecond as stoppedAt!
    const postTurn = addTurn(state, { id: 't-post', root: 't-post', botId: 'main', threadId: mainId, source: 'user', request: 'after resume', authority: 'owner' });
    expect(postTurn.botEpoch).toBe(1);
    state.cards['c-post'] = {
      id: 'c-post', turnId: postTurn.id, action: { action: spec.action, summary: 'ok', draft: { recipient: 'a', text: 'hi' } },
      state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now + 100, botEpoch: 1, actionDigest: digest, target: NO_ACCOUNT_TARGET,
    };
    expect(validateCardClaim(state, state.cards['c-post']!, spec, now + 100)).toMatchObject({ ok: true });

    // GK4B2-011: confirmed cards missing decidedAt, actionDigest, or target are rejected fail-closed (`contract_changed`).
    const missingDecidedAt = { ...state.cards['c-post']!, decidedAt: undefined };
    const missingDigest = { ...state.cards['c-post']!, actionDigest: undefined };
    const missingTarget = { ...state.cards['c-post']!, target: undefined };
    expect(validateCardClaim(state, missingDecidedAt, spec, now + 100)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, missingDigest, spec, now + 100)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, missingTarget, spec, now + 100)).toMatchObject({ ok: false, reason: 'contract_changed' });

    // GK4B2-018: recordCardLaterOutcome enforces the 24h cutoff directly, closing as not_found_out and returning false.
    const unknownCard = {
      ...state.cards['c-post']!,
      id: 'c-unk',
      conclusion: 'failed' as const,
      runEnd: 'deadline' as const,
      outcome: { kind: 'unknown' as const, end: 'deadline' as const, at: now, later: { kind: 'open' as const } },
    };
    expect(recordCardLaterOutcome(unknownCard, { result: { sent: true } }, now + LATER_MS)).toBe(false);
    expect(unknownCard.outcome).toEqual({ kind: 'unknown', end: 'deadline', at: now, later: { kind: 'not_found_out', at: now + LATER_MS } });
  });

  it('#648 (GK4B2-010): pre-stop PendingCard whose prepareCard finishes after suspend+resume is dropped silently without creating a Card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-pending-stop-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'pending-stop-tenant', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const server = stubExecutionServer();
    let now = 2_000_000;
    let releasePrepare!: (res: { readonly ok: true }) => void;
    let prepareStarted!: () => void;
    const startedPromise = new Promise<void>(resolve => { prepareStarted = resolve; });
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      team: 'external',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      connector: {
        start: () => {},
        needsPrepare: () => true,
        prepareCard: () => new Promise<{ readonly ok: true }>(resolve => {
          prepareStarted();
          releasePrepare = resolve;
        }),
      },
    });
    cleanups.push(() => bot.close());

    await bot.applyTeam({
      revision: 1,
      bots: [{ id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default', mainBot: true }],
    });
    ledger.transaction(s => {
      const st = stateOf(s.application);
      const tid = mainThreadId('main');
      const origin = addTurn(st, { id: 't-pre-prep', root: 't-pre-prep', botId: 'main', threadId: tid, source: 'user', request: 'go', authority: 'owner' });
      origin.createdAt = now;
      st.pendingCards = {
        'pc-pre': {
          id: 'pc-pre',
          turnId: origin.id,
          botId: 'main',
          threadId: tid,
          taskId: 'task-pre',
          action: { action: 'send_message', summary: 'Send', draft: { recipient: 'a', text: 'hi' } },
          actionDigest: confirmableActionDigest(DEFAULT_CONFIRMABLE[0]!),
          target: NO_ACCOUNT_TARGET,
          createdAt: now,
        },
      };
    });

    // Start drain so prepareCard is in flight, then suspend + resume the Bot on the same clock before prepareCard resolves!
    const drainPromise = bot.drain();
    await startedPromise;
    ledger.transaction(s => {
      const st = stateOf(s.application);
      const m = st.team.bots.main!;
      m.stoppedAt = now;
      m.stopEpoch = 1;
      delete m.participation;
    });
    releasePrepare({ ok: true });
    await drainPromise;

    const after = bot.snapshot();
    expect(after.pendingCards).toBeUndefined();
    expect(after.cards['pc-pre']).toBeUndefined();
  });

  it('GK4B3-002: SQLite settleK8CardInRows loads k8.bot so pre-stop settles silently and post-resume stamps botEpoch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b3-002-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b3-002', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const now = 3_000_000;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    const mainId = mainThreadId('main');
    ledger.transaction(s => {
      const st = stateOf(s.application);
      st.team.bots.main = {
        id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
        mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
      };
      st.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
      const preOrigin = addTurn(st, { id: 't-pre', root: 't-pre', botId: 'main', threadId: mainId, source: 'user', request: 'pre', authority: 'owner' });
      preOrigin.createdAt = now;
      st.cards['c-pre'] = {
        id: 'c-pre', turnId: preOrigin.id,
        action: { action: spec.action, summary: 'pre', draft: { recipient: 'a', text: 'hi' } },
        state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now + 1, actionDigest: digest, target: NO_ACCOUNT_TARGET,
        run: { deadlineAt: now + 60_000 },
      };
      // Suspend & resume on the same clock.
      st.team.bots.main.stoppedAt = now + 100;
      st.team.bots.main.stopEpoch = 1;
      const postOrigin = addTurn(st, { id: 't-post', root: 't-post', botId: 'main', threadId: mainId, source: 'user', request: 'post', authority: 'owner' });
      postOrigin.createdAt = now + 100;
      st.cards['c-post'] = {
        id: 'c-post', turnId: postOrigin.id,
        action: { action: spec.action, summary: 'post', draft: { recipient: 'b', text: 'ok' } },
        state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now + 100, botEpoch: 1, actionDigest: digest, target: NO_ACCOUNT_TARGET,
        run: { deadlineAt: now + 60_000 },
      };
    });

    const preRes = settleK8CardInRows(ledger, 'c-pre', { result: { ok: true } }, now + 150);
    expect(preRes).toEqual({ outcome: 'settled' });
    const postRes = settleK8CardInRows(ledger, 'c-post', { result: { ok: true } }, now + 150);
    expect(postRes).toEqual({ outcome: 'settled' });

    const after = stateOf(ledger.snapshot().application);
    expect(after.cards['c-pre']!.conclusion).toBe('succeeded');
    expect(after.turns[hash(['action_result', 'c-pre'])]).toBeUndefined();
    expect(after.cards['c-post']!.conclusion).toBe('succeeded');
    const postResultTurn = after.turns[hash(['action_result', 'c-post'])];
    expect(postResultTurn).toBeDefined();
    expect(postResultTurn!.botEpoch).toBe(1);
  });

  it('GK4B3-003: suspend/resume withdraws pre-stop open coalesced batch, frees its queue slot, and prevents cross-gen merging', () => {
    const now = 4_000_000;
    const state = stateOf({});
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    // Keep thread busy so first user input opens a coalesced batch.
    const running = addTurn(state, { id: 't-busy', root: 't-busy', botId: 'main', threadId: mainId, source: 'user', request: 'busy', authority: 'owner' });
    running.createdAt = now;
    const policy = coalescePolicy({ windowMs: 10_000, maxItems: 8, maxBytes: 4096 }, 64 * 1024);

    const preId = admitHostUserInput(
      state,
      { id: 'in-pre', key: 'k-pre', botId: 'main', threadId: mainId, request: 'pre-stop msg', sender: 'owner', authority: 'owner' },
      policy,
      now + 10,
    );
    expect(preId).toBe('in-pre');
    expect(state.inputBatches?.['in-pre']?.state).toBe('open');
    expect(threadQueueLoad(state, mainId).total).toBe(2); // t-busy + open batch

    // Suspend & resume on the same clock.
    state.team.bots.main.stoppedAt = now + 100;
    state.team.bots.main.stopEpoch = 1;

    // sealDueBatches withdraws the pre-stop open batch with zero BatchTurn created and frees its slot.
    const turnsBeforeSeal = Object.keys(state.turns).length;
    sealHostDueBatches(state, policy, now + 100);
    expect(Object.keys(state.turns)).toHaveLength(turnsBeforeSeal);
    expect(state.inputBatches?.['in-pre']?.state).toBe('sealed');
    expect(state.inputBatches?.['in-pre']?.sealReason).toBe('bot_stopped');
    expect(state.inputBatches?.['in-pre']?.request).toBeUndefined();
    expect(threadQueueLoad(state, mainId).total).toBe(1); // only t-busy remains

    // Even if a pre-stop open batch wasn't swept before a post-resume input arrives, it never merges cross-generation.
    state.inputBatches!['in-pre-2'] = {
      id: 'in-pre-2', botId: 'main', threadId: mainId, key: state.inputBatches!['in-pre']!.key,
      inputIds: ['in-pre-2'], bytes: 10, openedAt: now + 20, sealAt: now + 10_020, state: 'open', request: 'stale',
    };
    const postId = admitHostUserInput(
      state,
      { id: 'in-post', key: 'k-post', botId: 'main', threadId: mainId, request: 'post-resume msg', sender: 'owner', authority: 'owner' },
      policy,
      now + 100,
    );
    expect(postId).toBe('in-post');
    expect(state.inputBatches!['in-pre-2']!.sealReason).toBe('bot_stopped');
    expect(state.inputBatches!['in-pre-2']!.inputIds).toEqual(['in-pre-2']);
    expect(state.turns['in-pre-2']).toBeUndefined();
    expect(state.inputBatches!['in-post']?.botEpoch).toBe(1);
  });

  it('GK4B3-004: 16 pre-stop questions on main withdraw on expireQuestions/sync, freeing all 16 ask slots after resume', () => {
    const now = 5_000_000;
    const state = stateOf({});
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const tPre = addTurn(state, { id: 't-pre', root: 't-pre', botId: 'main', threadId: mainId, source: 'user', request: 'hi', authority: 'owner' });
    tPre.createdAt = now;
    for (let i = 0; i < 16; i += 1) {
      state.questions[`q-${i}`] = {
        id: `q-${i}`, turnId: tPre.id, createdAt: now,
        value: { question: `Q${i}?`, answerKind: 'text' },
      };
    }
    expect(openAskCountForThread(state, mainId)).toBe(16);

    // Suspend & resume on the same clock.
    state.team.bots.main.stoppedAt = now + 50;
    state.team.bots.main.stopEpoch = 1;

    // expireQuestions withdraws all 16 pre-stop questions even without expiresAt, freeing all 16 slots!
    const withdrawnEvents: string[] = [];
    expect(expireQuestions(state, now + 50, key => { withdrawnEvents.push(key); })).toEqual([]);
    expect(openAskCountForThread(state, mainId)).toBe(0);
    expect(withdrawnEvents).toHaveLength(16);
    expect(state.questions['q-0']!.closed).toBe(true);
    expect(state.questions['q-0']!.closedReason).toBe('bot_stopped');

    // A post-resume turn can immediately ask a new question without hitting the 16-ask cap.
    const tPost = addTurn(state, { id: 't-post', root: 't-post', botId: 'main', threadId: mainId, source: 'user', request: 'after', authority: 'owner' });
    tPost.createdAt = now + 50;
    state.schemas[tPost.id] = outcomeSchema('main', state, tPost, ['default']);
    applyTurnOutcome(state, tPost.id, 'task-post', { ask_user: { question: 'New Q?', answerKind: 'text' } }, {
      now: () => now + 60,
      publish: () => {},
      manage: () => {},
      createRoutine: () => 'r',
      updateRoutine: () => {},
      cancelRoutine: () => {},
    });
    expect(openAskCountForThread(state, mainId)).toBe(1);
  });

  it('GK4B3-005: pre-stop thread reports and untold turns are suppressed before dispatch and excluded from mailboxDue', () => {
    const now = 6_000_000;
    const state = stateOf({});
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    state.threads['bg-1'] = { id: 'bg-1', botId: 'main', origin: 'bot', state: 'open', title: 'BG', createdAt: now, lastTurnOrdinal: 0 };

    const bgTurn = addTurn(state, { id: 't-bg-pre', root: 't-bg-pre', botId: 'main', threadId: 'bg-1', source: 'thread_open', request: 'work', authority: 'owner' });
    bgTurn.createdAt = now;
    bgTurn.conclusion = 'succeeded';
    bgTurn.outcome = { status_note: 'Done pre-stop' };
    bgTurn.endedAt = now + 10;
    recordThreadTurnReport(
      state,
      bgTurn,
      { threadId: 'bg-1', status: 'ready_for_review', reason: { kind: 'reply', turnId: bgTurn.id, seq: 1 } },
      'Done pre-stop',
      now + 10,
      () => false,
    );
    recordUntoldTurn(state, bgTurn);

    // Suspend & resume before debounce fires.
    state.team.bots.main.stoppedAt = now + 50;
    state.team.bots.main.stopEpoch = 1;

    expect(mailboxDue(state)).toEqual([]);
    expect(pendingThreadReports(state, 'main')).toEqual([]);

    const turnsBefore = Object.keys(state.turns).length;
    const flushed = flushThreadReports(state, () => false, now + 10_000);
    expect(flushed).toEqual([]);
    const postMainTurn = addTurn(state, { id: 't-main-post', root: 't-bg-pre', botId: 'main', threadId: mainId, source: 'user', request: 'ping', authority: 'owner' });
    const consumed = consumeRootReports(state, postMainTurn, () => false, now + 10_000);
    expect(consumed).toEqual([]);
    const untoldFlushed = flushThreadUntoldReports(state, state.threads['bg-1']!, now + 10_000, () => false);
    expect(untoldFlushed).toEqual([]);
    expect(Object.keys(state.turns)).toHaveLength(turnsBefore + 1); // only postMainTurn added
    const reportId = hash(['thread-report', bgTurn.id]);
    expect(state.mailbox?.reports[reportId]?.suppressed).toBe('bot_stopped');
  });

  it('GK4B3-006: SQLite sliced sync preserves previously consumed reports on an undispatched thread_report Turn when a 3rd report merges', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b3-006-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b3-006', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const server = stubExecutionServer();
    let now = 7_000_000;
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      connector: { start: () => {} },
    });
    cleanups.push(() => bot.close());

    // Seed 3 background threads + 1 undispatched thread_report Turn on main that already consumed bg-1 & bg-2.
    ledger.transaction(s => {
      const st = stateOf(s.application);
      const mainId = mainThreadId('main');
      // Keep main busy with a pre-existing queued turn so the thread_report Turn stays undispatched (no intent).
      const blocker = addTurn(st, { id: 't-blocker', root: 't-blocker', botId: 'main', threadId: mainId, source: 'user', request: 'busy', authority: 'owner' });
      blocker.createdAt = now;
      for (const [id, title, note] of [
        ['bg-1', 'Alpha', 'Alpha done'],
        ['bg-2', 'Beta', 'Beta done'],
        ['bg-3', 'Gamma', 'Gamma done'],
      ] as const) {
        st.threads[id] = { id, botId: 'main', origin: 'bot', state: 'open', title, createdAt: now, lastTurnOrdinal: 0 };
        const t = addTurn(st, { id: `t-${id}`, root: 'root-shared', botId: 'main', threadId: id, source: 'thread_open', request: title, authority: 'owner' });
        t.createdAt = now;
        t.conclusion = 'succeeded';
        t.outcome = { status_note: note };
        t.endedAt = now + 10;
      }
      // First flush bg-1 and bg-2 into an undispatched thread_report Turn.
      recordThreadTurnReport(st, st.turns['t-bg-1']!, { threadId: 'bg-1', status: 'ready_for_review', reason: { kind: 'reply', turnId: 't-bg-1', seq: 1 } }, 'Alpha done', now + 10, () => false);
      recordThreadTurnReport(st, st.turns['t-bg-2']!, { threadId: 'bg-2', status: 'ready_for_review', reason: { kind: 'reply', turnId: 't-bg-2', seq: 2 } }, 'Beta done', now + 10, () => false);
      const created = flushThreadReports(st, () => false, now + 5_000);
      expect(created).toHaveLength(1);
      // GK4B4-008: seed the 3rd report genuinely pending (unconsumed) so sliced sync exercises the actual merge + canonical ord ordering!
      const rep3Id = hash(['thread-report', 't-bg-3']);
      st.mailbox!.reports[rep3Id] = {
        id: rep3Id,
        botId: 'main',
        threadId: 'bg-3',
        status: 'ready_for_review',
        turnId: 't-bg-3',
        root: 'root-shared',
        authority: 'owner',
        createdAt: now + 5_100,
      };
    });

    now += 10_000;
    await bot.drain();

    const after = bot.snapshot();
    const reportTurns = Object.values(after.turns).filter(t => t.source === 'thread_report');
    expect(reportTurns).toHaveLength(1);
    const mergedRequest = reportTurns[0]!.request;
    expect(mergedRequest).toContain('Alpha done');
    expect(mergedRequest).toContain('Beta done');
    expect(mergedRequest).toContain('Gamma done');
    expect(mergedRequest.indexOf('Alpha done')).toBeLessThan(mergedRequest.indexOf('Beta done'));
    expect(mergedRequest.indexOf('Beta done')).toBeLessThan(mergedRequest.indexOf('Gamma done'));
  });

  it('GK4B3-007: ClearContext fails closed on injected rows missing ordinal (no endedAt fallback), resolves local ordinal, preserves waitingTurnIds', () => {
    const now = 8_000_000;
    const state = stateOf({});
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };

    const t1 = addTurn(state, { id: 't-1', root: 't-1', botId: 'main', threadId: mainId, source: 'user', request: 'before clear', authority: 'owner' });
    t1.createdAt = now;
    t1.conclusion = 'succeeded';
    t1.endedAt = now + 200; // intentionally AFTER cleared.at to prove endedAt is never trusted!
    const t2 = addTurn(state, { id: 't-2', root: 't-2', botId: 'main', threadId: mainId, source: 'user', request: 'waiting turn', authority: 'owner' });
    t2.createdAt = now + 10;

    // ClearContext sets cleared = { at: now + 50, afterOrdinal: 2, waitingTurnIds: ['t-2'] } because t-2 is queued/unstarted!
    clearMainThreadContext(state, mainId, now + 50);
    // t-2 subsequently finishes after clear:
    t2.conclusion = 'succeeded';
    t2.status = 'succeeded';
    t2.endedAt = now + 55;

    const t3 = addTurn(state, { id: 't-3', root: 't-3', botId: 'main', threadId: mainId, source: 'user', request: 'after clear', authority: 'owner' });
    t3.createdAt = now + 60;
    t3.conclusion = 'succeeded';
    t3.endedAt = now + 70;
    const current = addTurn(state, { id: 't-cur', root: 't-cur', botId: 'main', threadId: mainId, source: 'user', request: 'now', authority: 'owner' });

    const injected = [
      // Pre-clear local turn missing ordinal, with endedAt > cleared.at -> MUST be excluded via local ordinal (1 <= 2)!
      { ...historyRowFromTurn({ ...t1, owner: 'main', reply: 'old answer' }), ordinal: undefined },
      // Unknown external row missing ordinal, with endedAt > cleared.at -> MUST fail closed (excluded)!
      { id: 't-ext-missing', root: 't-ext-missing', threadId: mainId, source: 'user' as const, request: 'spoofed', status: 'succeeded' as const, conclusion: 'succeeded', outcomeSummary: [], reply: 'leaked', endedAt: now + 500 },
      // Pre-clear turn with open question (waitingTurnIds) -> MUST remain visible!
      { ...historyRowFromTurn({ ...t2, owner: 'main', reply: 'ask' }), ordinal: undefined },
      // Post-clear local turn missing ordinal -> resolved via local k8.turn ordinal (3 > 2), included!
      { ...historyRowFromTurn({ ...t3, owner: 'main', reply: 'fresh answer' }), ordinal: undefined },
    ];

    const history = botHistory(state, current, injected);
    expect(history.turns.map(h => h.id)).toEqual(['t-2', 't-3', 't-cur']);
  });

  it('GK4B3-011: stateful class CardConnector.find preserves `this` binding during SQLite flush', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b3-011-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b3-011', botLedgerOptions);
    cleanups.push(() => ledger.close());

    class StatefulConnector {
      readonly tag = 'bound-ok';
      findCalls = 0;
      start() {}
      async find(this: StatefulConnector) {
        this.findCalls += 1;
        return { result: { tag: this.tag } };
      }
    }
    const connector = new StatefulConnector();
    const server = stubExecutionServer();
    let now = 9_000_000;
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      connector,
    });
    cleanups.push(() => bot.close());

    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    ledger.transaction(s => {
      const st = stateOf(s.application);
      const mainId = mainThreadId('main');
      const origin = addTurn(st, { id: 't-unk', root: 't-unk', botId: 'main', threadId: mainId, source: 'user', request: 'send', authority: 'owner' });
      origin.createdAt = now;
      st.cards['c-unk-this'] = {
        id: 'c-unk-this', turnId: origin.id,
        action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
        state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now, actionDigest: digest, target: NO_ACCOUNT_TARGET,
        conclusion: 'failed', runEnd: 'deadline',
        outcome: { kind: 'unknown', end: 'deadline', at: now, later: { kind: 'open' } },
      };
    });

    await bot.drain();
    expect(connector.findCalls).toBe(1);
    const card = bot.snapshot().cards['c-unk-this']!;
    expect(card.outcome).toMatchObject({ kind: 'unknown', later: { kind: 'learned', result: { tag: 'bound-ok' } } });
  });

  it('GK4B3-012: validateCardClaim rejects null/malformed target and non-finite/negative/future decidedAt without throwing', () => {
    const now = 10_000_000;
    const state = stateOf({});
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const t = addTurn(state, { id: 't-1', root: 't-1', botId: 'main', threadId: mainId, source: 'user', request: 'go', authority: 'owner' });
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    const baseCard = {
      id: 'c-1', turnId: t.id,
      action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
      state: 'confirmed' as const, expiresAt: now + 86_400_000, decidedAt: now, actionDigest: digest, target: NO_ACCOUNT_TARGET,
    };

    expect(validateCardClaim(state, { ...baseCard, target: null as never }, spec, now)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, { ...baseCard, target: { kind: 'account', accountId: '' } as never }, spec, now)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, { ...baseCard, target: { kind: 'bogus' } as never }, spec, now)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, { ...baseCard, decidedAt: Number.NaN }, spec, now)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, { ...baseCard, decidedAt: -1 }, spec, now)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, { ...baseCard, decidedAt: now + 1 }, spec, now)).toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(state, baseCard, spec, now)).toMatchObject({ ok: true });
  });

  it('GK4B3-008: channel-enabled production BotCollaboration reads & writes EXACT same SQLite rows at 1x vs 10x with 0 full transactions, and never false-fails out-of-window answered inbounds', async () => {
    const runChannelBench = async (completedHistoryCount: number) => {
      const dir = mkdtempSync(join(tmpdir(), `byok-k8-chan-bench-${completedHistoryCount}-`));
      const metrics: ExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
      const ledger = new HostLedger(join(dir, 'ledger.db'), `chan-bench-${completedHistoryCount}`, { ...botLedgerOptions, rowMetrics: metrics });
      const server = stubExecutionServer();
      let nowMs = 12_000_000;
      const sentDeliveries: string[] = [];
      const baseExec = template('device-1');
      const bot = new BotCollaboration(server, ledger, {
        ...testProviderOptions(),
        botId: 'main',
        execution: {
          ...baseExec,
          agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'delivery' },
          payload: {
            ...baseExec.payload,
            messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
          },
        },
        now: () => nowMs,
        dreaming: false,
        contextTurnLimit: 6,
        connector: { start: () => {} },
        channel: {
          port: {
            send: async input => {
              sentDeliveries.push(input.deliveryId);
              return { result: 'accepted', platformMessageId: `plat-${sentDeliveries.length}` };
            },
          },
          self: { fake: ['own-bot'] },
          sendTimeoutMs: 5_000,
        },
      });
      cleanups.push(async () => {
        await bot.close();
        ledger.close();
        rmSync(dir, { recursive: true, force: true });
      });

      const mainId = mainThreadId('main');
      // Seed N completed sibling threads + N completed answered inbounds (already projected, reply token cleaned)
      // + N accepted deliveries + N revoked push routes so history scales 10x across every channel table!
      ledger.transaction(s => {
        const state = stateOf(s.application);
        state.channel = { inbounds: {}, pushRoutes: {}, deliveries: {} };
        for (let i = 0; i < completedHistoryCount; i += 1) {
          const thId = `ch-hist-th-${i}`;
          state.threads[thId] = {
            id: thId, botId: 'main', title: `Closed ${i}`, origin: 'owner', state: 'closed',
            createdAt: 10_000 + i, closedAt: 20_000 + i, lastTurnOrdinal: 0,
          };
          const tid = `ch-hist-t-${i}`;
          const t = addTurn(state, { id: tid, root: tid, botId: 'main', threadId: mainId, source: 'user', request: `Old ${i}`, authority: 'owner' });
          t.status = 'succeeded';
          t.conclusion = 'succeeded';
          t.reported = true;
          t.endSeq = ++state.sequence;
          t.endedAt = 30_000 + i;
          state.channel.inbounds[`hist-in-${i}`] = {
            id: `hist-in-${i}`,
            root: tid,
            conversation: { kind: 'direct', id: 'main' },
            channel: 'fake',
            sequence: ++state.sequence,
            projectedDisposition: 'answered',
            reply: { kind: 'reply', channel: 'fake', inboundId: `hist-in-${i}`, expiresAt: 40_000 + i },
          };
          state.channel.deliveries[`hist-del-${i}`] = {
            id: `hist-del-${i}`, taskId: `hist-task-${i}`, turnId: tid, messageId: `hist-m-${i}`, body: `Ans ${i}`,
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: `hist-in-${i}` },
            state: 'accepted', attempts: 1, platformMessageId: `hist-plat-${i}`,
          };
          // GK4B4-006: seed completed resend history (superseded unknown original + accepted manual replacement).
          state.channel.deliveries[`hist-unk-orig-${i}`] = {
            id: `hist-unk-orig-${i}`, taskId: `hist-unk-task-${i}`, turnId: tid, messageId: `hist-unk-m-${i}`, body: `Resent ${i}`,
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: `hist-in-${i}` },
            state: 'unknown', attempts: 1, code: 'timeout', supersededBy: `hist-unk-rep-${i}`,
          };
          state.channel.deliveries[`hist-unk-rep-${i}`] = {
            id: `hist-unk-rep-${i}`, taskId: `hist-unk-task-${i}`, turnId: tid, messageId: `hist-unk-m-${i}`, body: `Resent ${i}`,
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: `hist-in-${i}` },
            state: 'accepted', attempts: 1, resendOf: `hist-unk-orig-${i}`, platformMessageId: `hist-rep-plat-${i}`,
          };
          state.channel.pushRoutes[`hist-pr-${i}`] = {
            kind: 'push', id: `hist-pr-${i}`, conversation: { kind: 'direct', id: 'main' },
            channel: 'fake', target: `old-target-${i}`, optedInBy: 'owner', optedInAt: 10_000 + i, revokedAt: 15_000 + i,
          };
        }
        state.threads[mainId]!.last = {
          turnId: `ch-hist-t-${completedHistoryCount - 1}`,
          status: 'succeeded',
          conclusion: 'succeeded',
          endSeq: state.sequence,
          endedAt: 30_000 + completedHistoryCount,
        };
      });

      const totalExtensionRows = ledger.readRows(tx => {
        const row = tx.db.prepare('SELECT COUNT(*) AS n FROM extension_rows WHERE tenant_id = ?').get(tx.tenant) as { n: number };
        return Number(row.n);
      });

      const txSpy = vi.spyOn(ledger, 'transaction');
      const snapSpy = vi.spyOn(ledger, 'snapshot');
      const measure = async <T>(fn: () => Promise<T> | T): Promise<{ readonly value: T; readonly stat: MetricSnapshot & { readonly snapshots: number } }> => {
        metrics.rowsRead = 0;
        metrics.rowsWritten = 0;
        metrics.placesRead = 0;
        metrics.placesWritten = 0;
        metrics.checksRun = 0;
        txSpy.mockClear();
        snapSpy.mockClear();
        const value = await fn();
        return {
          value,
          stat: {
            rowsRead: metrics.rowsRead,
            rowsWritten: metrics.rowsWritten,
            placesRead: metrics.placesRead,
            placesWritten: metrics.placesWritten,
            fullTransactions: txSpy.mock.calls.length,
            snapshots: snapSpy.mock.calls.length,
          },
        };
      };

      const msg1: InboundMessage = {
        channel: 'fake', platformMessageId: 'live-1', conversation: { kind: 'direct', id: 'main' },
        sender: { id: 'owner', kind: 'human' }, text: 'Hello channel',
        replyRoute: { kind: 'reply', channel: 'fake', inboundId: 'live-1', token: 'tok-live-1', expiresAt: nowMs + 600_000 },
      };
      const receive1 = await measure(() => bot.receive(msg1));
      const turn1Id = receive1.value.id!;
      const intent1 = bot.core.intent(turn1Id)!;
      expect(intent1).toBeDefined();

      const replyBody = 'Channel reply 1';
      const consume1 = await measure(() => bot.consumeMessage({
        tenant: tenantId(ledger.tenant),
        taskId: intent1.taskId,
        deviceId: 'device-1',
        context: intent1.execution.agentMessageContext!,
        payload: {
          agentRef: intent1.execution.payload.agentRef,
          sessionRef: 'sess-1',
          contract: 'conversation-turn/v1',
          messageId: 'msg-1',
          cursor: 1,
          contentType: 'text/markdown',
          body: replyBody,
          contentHash: `sha256:${createHash('sha256').update(replyBody).digest('hex')}`,
          byteCount: Buffer.byteLength(replyBody),
        },
      }));
      expect(consume1.value).toEqual({ outcome: 'accepted' });

      server.completeTask(intent1.taskId, {});
      const complete1 = await measure(() => bot.drain());
      expect(sentDeliveries).toHaveLength(1);

      const msg2: InboundMessage = {
        channel: 'fake', platformMessageId: 'live-2', conversation: { kind: 'direct', id: 'main' },
        sender: { id: 'owner', kind: 'human' }, text: 'Decline me',
        replyRoute: { kind: 'reply', channel: 'fake', inboundId: 'live-2', token: 'tok-live-2', expiresAt: nowMs + 600_000 },
      };
      const receive2 = await measure(() => bot.receive(msg2));
      const intent2 = bot.core.intent(receive2.value.id!)!;
      server.declineTask(intent2.taskId);
      const decline2 = await measure(() => bot.drain());

      const enablePr = await measure(() => bot.enablePushRoute({ kind: 'direct', id: 'main' }, 'fake', 'target-new'));
      const revokePr = await measure(() => bot.revokePushRoute(enablePr.value));

      // Verify out-of-window answered inbound without projectedDisposition projects `answered` (NEVER `failed`)!
      const oldInboundId = 'out-of-window-answered';
      ledger.transaction(s => {
        const st = stateOf(s.application);
        st.channel!.inbounds[oldInboundId] = {
          id: oldInboundId,
          root: 'ch-hist-t-0', // oldest turn, far outside contextTurnLimit = 6!
          conversation: { kind: 'direct', id: 'main' },
          channel: 'fake',
          sequence: ++st.sequence,
        };
      });
      await bot.drain();
      const outbox = ledger.snapshot().outbox;
      const projIds = Object.values(outbox).filter(o => o.kind === 'projection').map(o => o.id);
      expect(projIds).toContain(`inbound:${oldInboundId}:answered:ch-hist-t-0`);
      expect(projIds).not.toContain(`inbound:${oldInboundId}:failed:ch-hist-t-0`);

      return {
        totalExtensionRows,
        stats: {
          receive1: receive1.stat,
          consume1: consume1.stat,
          complete1: complete1.stat,
          receive2: receive2.stat,
          decline2: decline2.stat,
          enablePr: enablePr.stat,
          revokePr: revokePr.stat,
        },
      };
    };

    const at1x = await runChannelBench(25);
    const at10x = await runChannelBench(250);
    expect(at10x.totalExtensionRows).toBeGreaterThan(at1x.totalExtensionRows * 5);
    expect(at10x.stats).toEqual(at1x.stats);
    for (const [name, stat] of Object.entries(at10x.stats)) {
      expect(stat.rowsRead, `${name} must measure real SQLite row reads`).toBeGreaterThan(0);
      expect(stat.fullTransactions, `${name} must execute ZERO full HostLedger.transaction calls`).toBe(0);
      expect(stat.snapshots, `${name} must execute ZERO full HostLedger.snapshot calls`).toBe(0);
    }
  });

  it('#657 P1 & P2: SQLite recordK8CardLaterOutcome persists 24h not_found_out (clearing wake/unknown), standingRuleKey handles null target, and expirableQuestion aligns with origin fallback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-657-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), '657-tenant', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const now = 15_000_000;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    const mainId = mainThreadId('main');
    ledger.transaction(s => {
      const st = stateOf(s.application);
      st.team.bots.main = {
        id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
        mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
      };
      st.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
      const origin = addTurn(st, { id: 't-657', root: 't-657', botId: 'main', threadId: mainId, source: 'user', request: 'go', authority: 'owner' });
      origin.createdAt = now;
      st.cards['c-late-24h'] = {
        id: 'c-late-24h', turnId: origin.id,
        action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
        state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: now, actionDigest: digest, target: NO_ACCOUNT_TARGET,
        conclusion: 'failed', runEnd: 'deadline',
        outcome: { kind: 'unknown', end: 'deadline', at: now, later: { kind: 'open' } },
      };
    });

    // Before cutoff: card is in `unknown` place and `wakingRows`.
    expect(readK8UnknownCards(ledger).map(c => c.id)).toEqual(['c-late-24h']);
    expect(ledger.readRows(tx => tx.wakingRows('k8.card', BigInt(now + LATER_MS)))).toHaveLength(1);

    // At 24h cutoff: recordK8CardLaterOutcome returns false AND persists `not_found_out`, clearing `wake` & `unknown` place, with NO `:learned` projection!
    const ok = recordK8CardLaterOutcome(ledger, 'c-late-24h', { result: { sent: true } }, now + LATER_MS);
    expect(ok).toBe(false);
    expect(readK8UnknownCards(ledger)).toEqual([]);
    expect(ledger.readRows(tx => tx.wakingRows('k8.card', BigInt(now + LATER_MS * 2)))).toEqual([]);
    const persisted = stateOf(ledger.snapshot().application).cards['c-late-24h']!;
    expect(persisted.outcome).toEqual({
      kind: 'unknown', end: 'deadline', at: now,
      later: { kind: 'not_found_out', at: now + LATER_MS },
    });
    expect(Object.values(ledger.snapshot().outbox).some(o => o.kind === 'projection' && o.id === 'card:c-late-24h:learned')).toBe(false);

    // GK4B4-004: standingRuleKey fails closed on persisted JSON `null` / malformed target (never maps to NO_ACCOUNT_TARGET).
    expect(() => standingRuleKey('owner', { scope: 'all' }, spec.action, digest, null as never))
      .toThrow('Invalid standing rule target');
    expect(() => standingRuleKey('owner', { scope: 'all' }, spec.action, digest, { target: 'connection', id: '   ', label: 'x' } as never))
      .toThrow('Invalid standing rule target');
    expect(() => standingRuleKey('owner', { scope: 'all' }, spec.action, digest, { target: 'bogus' } as never))
      .toThrow('Invalid standing rule target');

    // #657 P2b: expirableQuestion / questionDue uses origin.createdAt & origin.botEpoch fallback just like withdrawStoppedQuestion.
    const qState = stateOf({});
    qState.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
      stoppedAt: now + 50, stopEpoch: 1,
    };
    qState.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const preOrigin = addTurn(qState, { id: 't-q-origin', root: 't-q-origin', botId: 'main', threadId: mainId, source: 'user', request: 'hi', authority: 'owner' });
    preOrigin.createdAt = now;
    preOrigin.botEpoch = 0;
    qState.questions['q-partial'] = {
      id: 'q-partial', turnId: preOrigin.id, expiresAt: now + 60_000,
      // Intentionally omit createdAt & botEpoch on question to test fallback to origin!
      value: { question: 'Partial?', answerKind: 'single_choice', options: [{ id: 'yes', label: 'Yes' }], recommended: 'yes', undoable: true, expires: { minutes: 1, default: 'yes' } },
    };
    expect(questionDue(qState)).toEqual([]);
  });

  it('GK4B4-003: audit-only pre-stop outcome withholds staged IM deliveries with zero external sends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b4-003-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b4-003', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const server = stubExecutionServer();
    let nowMs = 16_000_000;
    const sentDeliveries: string[] = [];
    const baseExec = template('device-1');
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: {
        ...baseExec,
        agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'delivery' },
        payload: {
          ...baseExec.payload,
          messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
        },
      },
      now: () => nowMs,
      dreaming: false,
      connector: { start: () => {} },
      channel: {
        port: {
          send: async input => {
            sentDeliveries.push(input.deliveryId);
            return { result: 'accepted', platformMessageId: `plat-${sentDeliveries.length}` };
          },
        },
        self: { fake: ['own-bot'] },
        sendTimeoutMs: 5_000,
      },
    });
    cleanups.push(() => bot.close());

    const msg: InboundMessage = {
      channel: 'fake', platformMessageId: 'prestop-in-1', conversation: { kind: 'direct', id: 'main' },
      sender: { id: 'owner', kind: 'human' }, text: 'Run before stop',
      replyRoute: { kind: 'reply', channel: 'fake', inboundId: 'prestop-in-1', token: 'tok-prestop', expiresAt: nowMs + 600_000 },
    };
    const admitted = await bot.receive(msg);
    const intent = bot.core.intent(admitted.id!)!;
    expect(intent).toBeDefined();

    const body = 'Pre-stop staged reply';
    expect(await bot.consumeMessage({
      tenant: tenantId(ledger.tenant),
      taskId: intent.taskId,
      deviceId: 'device-1',
      context: intent.execution.agentMessageContext!,
      payload: {
        agentRef: intent.execution.payload.agentRef,
        sessionRef: 'sess-prestop',
        contract: 'conversation-turn/v1',
        messageId: 'msg-prestop',
        cursor: 1,
        contentType: 'text/markdown',
        body,
        contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
        byteCount: Buffer.byteLength(body),
      },
    })).toEqual({ outcome: 'accepted' });

    // Advance Bot stop generation through suspend/resume before the original task completes.
    nowMs += 50;
    ledger.transaction(s => {
      const st = stateOf(s.application);
      st.team.bots.main!.stoppedAt = nowMs;
      st.team.bots.main!.stopEpoch = 1;
    });

    server.completeTask(intent.taskId, {});
    await bot.drain();

    expect(sentDeliveries).toEqual([]);
    const after = bot.snapshot();
    expect(after.audit).toContain(`Outcome audit only: ${intent.taskId}`);
    expect(after.audit).toContain(`Delivery outcome_not_applied: ${intent.taskId} msg-prestop`);
    const stagedRows = Object.values(after.channel?.deliveries ?? {}).filter(d => d.taskId === intent.taskId);
    expect(stagedRows).toHaveLength(1);
    expect(stagedRows[0]).toMatchObject({ state: 'rejected', code: 'outcome_not_applied' });
  });

  it('GK4B4-004: decide refuses always=true and propose_rule cards with invalid/null frozen target without mutating card or creating standing rules', () => {
    const now = 17_000_000;
    const state = stateOf({});
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const t = addTurn(state, { id: 't-1', root: 't-1', botId: 'main', threadId: mainId, source: 'user', request: 'go', authority: 'owner' });
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);

    state.cards['c-bad-always'] = {
      id: 'c-bad-always', turnId: t.id,
      action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
      actionDigest: digest, target: null as never,
      state: 'pending', expiresAt: now + 86_400_000,
    };
    state.cards['c-bad-propose'] = {
      id: 'c-bad-propose', turnId: t.id,
      action: {
        action: PROPOSE_RULE_ACTION,
        summary: 'allow send',
        draft: { botId: 'main', action: spec.action, reason: 'allow', actionDigest: digest, target: NO_ACCOUNT_TARGET },
      },
      actionDigest: digest, target: null as never,
      state: 'pending', expiresAt: now + 86_400_000,
    };

    const ports = { now: () => now + 100, publish: () => {} };
    const d1 = decideCommand(state, { kind: 'decide', cardId: 'c-bad-always', decision: 'confirmed', always: true }, ports, () => {});
    expect(d1).toMatchObject({ outcome: 'refused', reasonCode: 'contract_changed' });
    expect(state.cards['c-bad-always']!.state).toBe('pending');
    expect(state.cards['c-bad-always']!.decidedAt).toBeUndefined();
    expect(Object.keys(state.standingRules ?? {})).toEqual([]);

    const d2 = decideCommand(state, { kind: 'decide', cardId: 'c-bad-propose', decision: 'confirmed' }, ports, () => {});
    expect(d2).toMatchObject({ outcome: 'refused', reasonCode: 'contract_changed' });
    expect(state.cards['c-bad-propose']!.state).toBe('pending');
    expect(state.cards['c-bad-propose']!.decidedAt).toBeUndefined();
    expect(Object.keys(state.standingRules ?? {})).toEqual([]);
  });

  it('GK4B4-005: retention protects closed threads with open unknown cards from both retainableRoots and explicit retainRoots until settled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b4-005-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b4-005', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const now = 18_000_000;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    ledger.transaction(s => {
      const st = stateOf(s.application);
      st.team.bots.main = {
        id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
        mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
      };
      const mainId = mainThreadId('main');
      st.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
      st.threads['th-closed'] = { id: 'th-closed', botId: 'main', origin: 'owner', state: 'open', title: 'Closed', createdAt: now, lastTurnOrdinal: 0 };
      const tUnk = addTurn(st, { id: 't-unk-root', root: 't-unk-root', botId: 'main', threadId: 'th-closed', source: 'user', request: 'go', authority: 'owner' });
      tUnk.createdAt = now;
      tUnk.status = 'succeeded';
      tUnk.conclusion = 'succeeded';
      tUnk.reported = true;
      tUnk.endedAt = now + 20;
      tUnk.endSeq = ++st.sequence;
      st.cards['c-open-unk'] = {
        id: 'c-open-unk', turnId: tUnk.id,
        action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
        actionDigest: digest, target: NO_ACCOUNT_TARGET,
        state: 'confirmed', decidedAt: now + 25, expiresAt: now + 86_400_000,
        conclusion: 'failed', runEnd: 'deadline',
        outcome: { kind: 'unknown', end: 'deadline', at: now + 30, later: { kind: 'open' } },
      };
      // Advance window past t-unk-root on th-closed so only open unknown card protection can keep it alive.
      for (let i = 0; i < 4; i += 1) {
        const newer = addTurn(st, { id: `t-newer-${i}`, root: `t-newer-${i}`, botId: 'main', threadId: 'th-closed', source: 'user', request: `after ${i}`, authority: 'owner' });
        newer.createdAt = now + 31 + i;
        newer.status = 'succeeded';
        newer.conclusion = 'succeeded';
        newer.reported = true;
        newer.endedAt = now + 35 + i;
        newer.endSeq = ++st.sequence;
      }
      st.threads['th-closed']!.state = 'closed';
      st.threads['th-closed']!.closedAt = now + 50;
    });

    const limits = { contextTurnLimit: 1, handoff: DEFAULT_HANDOFF_BUDGETS };
    const snapBefore = ledger.snapshot();
    expect(retainableRoots(snapBefore, limits, now + 40)).not.toContain('t-unk-root');

    const dummyStore = {
      put: () => {},
      expire: () => 0,
      retire: () => {},
      isRetired: () => false,
    };
    const dummyFacts = { hasIntent: () => false, occurrenceOpen: () => false };
    expect(() => retainRoots(
      stateOf(structuredClone(snapBefore.application)),
      { acknowledgedRoots: ['t-unk-root'], now: now + 40, retentionMs: 7 * 86_400_000 },
      limits,
      dummyFacts,
      dummyStore,
    )).toThrow(RetentionRefused);

    // Once learned (or not_found_out), protection clears for both retainableRoots and explicit retainRoots.
    expect(recordK8CardLaterOutcome(ledger, 'c-open-unk', { result: { sent: true } }, now + 100)).toBe(true);
    const snapAfter = ledger.snapshot();
    expect(retainableRoots(snapAfter, limits, now + 110)).toContain('t-unk-root');
    const retained = retainRoots(
      stateOf(structuredClone(snapAfter.application)),
      { acknowledgedRoots: ['t-unk-root'], now: now + 110, retentionMs: 7 * 86_400_000 },
      limits,
      dummyFacts,
      dummyStore,
    );
    expect(retained.archivedRoots).toBe(1);
  });

  it('GK4B4-006: resendUnknown atomically excludes superseded originals from actionable indexes and pending deliveries are never hidden behind 10,000+ unknown rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b4-006-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const metrics: ExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b4-006', { ...botLedgerOptions, rowMetrics: metrics });
    cleanups.push(() => ledger.close());

    const now = 19_000_000;
    const mainId = mainThreadId('main');
    let origId = '';
    let repId = '';
    ledger.transaction(s => {
      const st = stateOf(s.application);
      st.team.bots.main = {
        id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
        mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
      };
      st.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
      st.channel = {
        inbounds: {
          'in-r': {
            id: 'in-r', root: 't-r', conversation: { kind: 'direct', id: 'main' }, channel: 'fake', sequence: 1,
            reply: { kind: 'reply', channel: 'fake', inboundId: 'in-r', token: 'tok', expiresAt: now + 60_000 },
          },
        },
        pushRoutes: {},
        deliveries: {
          'd-orig': {
            id: 'd-orig', taskId: 'task-r', turnId: 't-r', messageId: 'm-r', body: 'hi',
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: 'in-r' }, state: 'unknown', attempts: 1, code: 'timeout',
          },
        },
      };
      const replacement = resendUnknown(st, 'd-orig', now);
      replacement.state = 'accepted';
      replacement.platformMessageId = 'plat-rep';
      origId = 'd-orig';
      repId = replacement.id;
    });

    // Superseded original keeps its historical `unknown` outcome while carrying `supersededBy` and occupying 0 actionable index entries.
    const snap = stateOf(ledger.snapshot().application);
    expect(snap.channel!.deliveries[origId]).toMatchObject({ state: 'unknown', code: 'timeout', supersededBy: repId });
    metrics.rowsRead = 0;
    metrics.placesRead = 0;
    const flushAfterResend = readK8OpenDeliveriesForFlush(ledger);
    expect(flushAfterResend.pendingDue).toEqual([]);
    expect(flushAfterResend.unknownToReadback).toEqual([]);
    expect(metrics.rowsRead).toBe(0);

    // Even with 10,005 unsuperseded `unknown` deliveries ahead in open-index order, a `pending` delivery is STILL returned!
    ledger.rowTransaction(tx => {
      const base = {
        taskId: 't-unk-bulk', turnId: 'turn-bulk', messageId: 'm-bulk', body: 'x',
        conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
        route: { kind: 'reply', inboundId: 'in-r' }, state: 'unknown', attempts: 1, code: 'timeout',
      };
      for (let i = 0; i < 10_005; i += 1) {
        const key = `a-unk-${String(i).padStart(5, '0')}`;
        tx.putRow({
          area: 'k8.delivery',
          key,
          expected: null,
          wake: null,
          body: JSON.stringify({ id: key, ...base }),
          places: [
            { index: 'open', group: '', at: 0n },
            { index: 'unknown', group: '', at: 0n },
          ],
        });
      }
      tx.putRow({
        area: 'k8.delivery',
        key: 'z-pending-live',
        expected: null,
        wake: null,
        body: JSON.stringify({ id: 'z-pending-live', ...base, state: 'pending', attempts: 0, nextAttemptAt: now + 500 }),
        places: [
          { index: 'open', group: '', at: BigInt(now + 500) },
          { index: 'pending', group: '', at: BigInt(now + 500) },
        ],
      });
    });

    const flushWith10k = readK8OpenDeliveriesForFlush(ledger);
    expect(flushWith10k.pendingDue.map(d => d.id)).toEqual(['z-pending-live']);

    // `armTimer()` (`computeNextTimerDelayMsFromRows`) also reads `'pending'` (limit 1) so 10,005 `unknown` rows never hide the 500ms timer!
    metrics.rowsRead = 0;
    const delayMs = computeNextTimerDelayMsFromRows({
      ledger,
      server: { tasks: {} } as never,
      options: { channel: { port: { send: async () => ({ result: 'accepted', platformMessageId: 'x' }) }, self: {} } } as never,
      now: () => now,
      owner: { id: 'owner', kind: 'human' },
      rootBudget: () => ({ maxDurationMs: 7_200_000 }),
      unread: new Set(),
    } as never);
    expect(delayMs).toBe(500);
    expect(metrics.rowsRead).toBeLessThan(20);
  });

  it('GK4B4-009: invalid approval timestamp (decidedAt=-1) settles as contract_changed on SQLite drain/claim, never too_late', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b4-009-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b4-009', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const now = 200_000_000;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    const server = stubExecutionServer();
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      connector: { start: () => { throw new Error('must never start invalid card'); } },
    });
    cleanups.push(() => bot.close());

    ledger.transaction(s => {
      const st = stateOf(s.application);
      const mainId = mainThreadId('main');
      const origin = addTurn(st, { id: 't-neg-ts', root: 't-neg-ts', botId: 'main', threadId: mainId, source: 'user', request: 'send', authority: 'owner' });
      origin.createdAt = now - 1000;
      origin.status = 'succeeded';
      origin.conclusion = 'succeeded';
      origin.reported = true;
      origin.endedAt = now - 500;
      st.cards['c-neg-ts'] = {
        id: 'c-neg-ts', turnId: origin.id,
        action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
        state: 'confirmed', expiresAt: now + 86_400_000, decidedAt: -1, actionDigest: digest, target: NO_ACCOUNT_TARGET,
      };
    });

    // Direct expireCard must NOT mark invalid decidedAt=-1 as too_late!
    const directCard = structuredClone(bot.snapshot().cards['c-neg-ts']!);
    expireCard(directCard, now);
    expect(directCard.state).toBe('confirmed');
    expect(directCard.outcome).toBeUndefined();

    // Production SQLite drain/claim path must settle it as `contract_changed`, NEVER `too_late`.
    await bot.drain();
    const settled = bot.snapshot().cards['c-neg-ts']!;
    expect(settled.outcome).toMatchObject({ kind: 'not_run', reason: 'contract_changed' });
  });

  it('GK4B5-001 & GK4B5-002: reply token survives 10,005 unrelated unknown deliveries with zero unknown scan when readback is absent, and readback progresses fairly beyond batch limit', async () => {
    // 1. No-readback backlog probe: compare 0 vs 10,005 unrelated unknown deliveries + 1 concluded root with delayed pending retry + unexpired token.
    const runBacklogFlush = async (unknownBacklog: number) => {
      const dir = mkdtempSync(join(tmpdir(), `byok-k8-gk4b5-001-${unknownBacklog}-`));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const metrics: ExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
      const ledger = new HostLedger(join(dir, 'ledger.db'), `gk4b5-001-${unknownBacklog}`, { ...botLedgerOptions, rowMetrics: metrics });
      cleanups.push(() => ledger.close());

      let nowMs = 21_000_000;
      const sent: Array<{ readonly deliveryId: string; readonly token?: string }> = [];
      const server = stubExecutionServer();
      const bot = new BotCollaboration(server, ledger, {
        ...testProviderOptions(),
        botId: 'main',
        execution: template('device-1'),
        now: () => nowMs,
        dreaming: false,
        connector: { start: () => {} },
        channel: {
          port: {
            send: async input => {
              sent.push({ deliveryId: input.deliveryId, token: input.route.kind === 'reply' ? input.route.token : undefined });
              return { result: 'accepted', platformMessageId: `plat-ok-${sent.length}` };
            },
          },
          self: { fake: ['own-bot'] },
          sendTimeoutMs: 5_000,
        },
      });
      cleanups.push(() => bot.close());

      const mainId = mainThreadId('main');
      ledger.transaction(s => {
        const st = stateOf(s.application);
        const doneTurn = addTurn(st, { id: 't-retry-root', root: 't-retry-root', botId: 'main', threadId: mainId, source: 'user', request: 'hi', authority: 'owner' });
        doneTurn.createdAt = nowMs - 10_000;
        doneTurn.status = 'succeeded';
        doneTurn.conclusion = 'succeeded';
        doneTurn.reported = true;
        doneTurn.endedAt = nowMs - 5_000;
        doneTurn.endSeq = ++st.sequence;
        st.channel = {
          inbounds: {
            'in-retry': {
              id: 'in-retry', root: 't-retry-root', conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
              sequence: ++st.sequence, projectedDisposition: 'answered',
              reply: { kind: 'reply', channel: 'fake', inboundId: 'in-retry', token: 'tok-retry', expiresAt: nowMs + 60_000 },
            },
          },
          pushRoutes: {},
          deliveries: {
            'del-retry': {
              id: 'del-retry', taskId: 'task-retry', turnId: 't-retry-root', messageId: 'm-retry', body: 'Retry me',
              conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
              route: { kind: 'reply', inboundId: 'in-retry' },
              state: 'pending', attempts: 1, nextAttemptAt: nowMs + 500,
            },
          },
        };
      });

      if (unknownBacklog > 0) {
        ledger.rowTransaction(tx => {
          const base = {
            taskId: 't-unk-bg', turnId: 'turn-bg', messageId: 'm-bg', body: 'bg',
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: 'in-other' }, state: 'unknown', attempts: 1, code: 'timeout',
          };
          for (let i = 0; i < unknownBacklog; i += 1) {
            const key = `a-unk-${String(i).padStart(5, '0')}`;
            tx.putRow({
              area: 'k8.delivery',
              key,
              expected: null,
              wake: null,
              body: JSON.stringify({ id: key, ...base }),
              places: [
                { index: 'open', group: '', at: 0n },
                { index: 'unknown', group: '', at: 0n },
                { index: 'by_inbound', group: 'in-other', at: 0n },
              ],
            });
          }
        });
      }

      // Flush BEFORE retry is due: must NOT scan 10,005 unknowns and must preserve `in-retry`'s reserved reply token!
      metrics.rowsRead = 0;
      metrics.placesRead = 0;
      await bot.drain();
      const beforeDue = { rowsRead: metrics.rowsRead, placesRead: metrics.placesRead };
      expect(sent).toEqual([]);
      expect(bot.snapshot().channel!.inbounds['in-retry']!.reply?.token).toBe('tok-retry');
      expect(bot.snapshot().channel!.deliveries['del-retry']!.state).toBe('pending');

      // Advance clock to due time: pending retry sends with intact reply token and token cleans after acceptance!
      nowMs += 500;
      metrics.rowsRead = 0;
      metrics.placesRead = 0;
      await bot.drain();
      const atDue = { rowsRead: metrics.rowsRead, placesRead: metrics.placesRead };
      expect(sent).toEqual([{ deliveryId: 'del-retry', token: 'tok-retry' }]);
      expect(bot.snapshot().channel!.deliveries['del-retry']!.state).toBe('accepted');
      expect(bot.snapshot().channel!.inbounds['in-retry']!.reply?.token).toBeUndefined();
      return { beforeDue, atDue };
    };

    const control = await runBacklogFlush(0);
    const with10k = await runBacklogFlush(10_005);
    expect(with10k).toEqual(control);

    // A quiet host must finish the untouched tail, even if the first batch cannot settle.
    for (const mode of ['manual', 'accepted', 'unsupported'] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b5-002-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b5-002', botLedgerOptions);
      cleanups.push(() => ledger.close());

      const nowMs = 22_000_000;
      const attempted: string[] = [];
      const total = UNKNOWN_READBACK_BATCH_LIMIT + 5;
      const tailStart = UNKNOWN_READBACK_BATCH_LIMIT;
      const server = stubExecutionServer();
      const bot = new BotCollaboration(server, ledger, {
        ...testProviderOptions(),
        botId: 'main',
        execution: template('device-1'),
        now: () => nowMs,
        dreaming: false,
        connector: { start: () => {} },
        channel: {
          port: {
            send: async () => ({ result: 'accepted', platformMessageId: 'unused' }),
            readback: async id => {
              attempted.push(id);
              const idx = Number(id.slice('u-'.length));
              if (idx < tailStart && mode === 'manual') throw new Error('transient readback outage');
              if (idx < tailStart && mode === 'unsupported') return 'unsupported';
              return 'accepted';
            },
          },
          self: { fake: ['own-bot'] },
          sendTimeoutMs: 5_000,
        },
      });
      cleanups.push(() => bot.close());

      ledger.rowTransaction(tx => {
        const base = {
          taskId: 't-rb', turnId: 'turn-rb', messageId: 'm-rb', body: 'rb',
          conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
          route: { kind: 'push', pushRouteId: 'pr-rb' }, state: 'unknown', attempts: 1, code: 'timeout',
        };
        for (let i = 0; i < total; i += 1) {
          const key = `u-${String(i).padStart(5, '0')}`;
          tx.putRow({
            area: 'k8.delivery',
            key,
            expected: null,
            wake: null,
            body: JSON.stringify({ id: key, ...base }),
            places: [
              { index: 'open', group: '', at: 0n },
              { index: 'unknown', group: '', at: 0n },
            ],
          });
        }
      });

      vi.useFakeTimers();
      try {
        await bot.drain();
        expect(attempted).toHaveLength(UNKNOWN_READBACK_BATCH_LIMIT);
        expect(new Set(attempted).size).toBe(UNKNOWN_READBACK_BATCH_LIMIT);
        if (mode === 'manual') await bot.drain();
        else await vi.advanceTimersByTimeAsync(60_001);
        expect(attempted).toHaveLength(total);
        const snap = bot.snapshot();
        for (let i = 0; i < total; i += 1) {
          const key = `u-${String(i).padStart(5, '0')}`;
          const deferred = i < tailStart && mode !== 'accepted';
          expect(snap.channel!.deliveries[key]!.state).toBe(deferred ? 'unknown' : 'accepted');
        }
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('GK4B5-003: SQLite report ordinal lookup seeks places_of_rows in O(loaded) at 1,000 vs 10,000 historical reports and preserves Alpha < Beta < Gamma order', async () => {
    const runAtReportHistory = async (historicalReports: number) => {
      const dir = mkdtempSync(join(tmpdir(), `byok-k8-gk4b5-003-${historicalReports}-`));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const metrics: ExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
      const ledger = new HostLedger(join(dir, 'ledger.db'), `gk4b5-003-${historicalReports}`, { ...botLedgerOptions, rowMetrics: metrics });
      cleanups.push(() => ledger.close());

      const server = stubExecutionServer();
      let now = 23_000_000;
      const bot = new BotCollaboration(server, ledger, {
        ...testProviderOptions(),
        botId: 'main',
        execution: template('device'),
        now: () => now,
        dreaming: false,
        connector: { start: () => {} },
      });
      cleanups.push(() => bot.close());

      ledger.transaction(s => {
        const st = stateOf(s.application);
        const mainId = mainThreadId('main');
        const blocker = addTurn(st, { id: 't-blocker', root: 't-blocker', botId: 'main', threadId: mainId, source: 'user', request: 'busy', authority: 'owner' });
        blocker.createdAt = now;
        for (const [id, title, note] of [
          ['bg-1', 'Alpha', 'Alpha done'],
          ['bg-2', 'Beta', 'Beta done'],
          ['bg-3', 'Gamma', 'Gamma done'],
        ] as const) {
          st.threads[id] = { id, botId: 'main', origin: 'bot', state: 'open', title, createdAt: now, lastTurnOrdinal: 0 };
          const t = addTurn(st, { id: `t-${id}`, root: 'root-shared', botId: 'main', threadId: id, source: 'thread_open', request: title, authority: 'owner' });
          t.createdAt = now;
          t.conclusion = 'succeeded';
          t.outcome = { status_note: note };
          t.endedAt = now + 10;
        }
        recordThreadTurnReport(st, st.turns['t-bg-1']!, { threadId: 'bg-1', status: 'ready_for_review', reason: { kind: 'reply', turnId: 't-bg-1', seq: 1 } }, 'Alpha done', now + 10, () => false);
        recordThreadTurnReport(st, st.turns['t-bg-2']!, { threadId: 'bg-2', status: 'ready_for_review', reason: { kind: 'reply', turnId: 't-bg-2', seq: 2 } }, 'Beta done', now + 10, () => false);
        expect(flushThreadReports(st, () => false, now + 5_000)).toHaveLength(1);
        const rep3Id = hash(['thread-report', 't-bg-3']);
        st.mailbox!.reports[rep3Id] = {
          id: rep3Id, botId: 'main', threadId: 'bg-3', status: 'ready_for_review',
          turnId: 't-bg-3', root: 'root-shared', authority: 'owner', createdAt: now + 5_100,
        };
      });

      // Seed N historical consumed k8.report rows directly into SQLite (each with an `ord` place after mailbox frame exists).
      ledger.rowTransaction(tx => {
        for (let i = 0; i < historicalReports; i += 1) {
          const key = `hist-rep-${String(i).padStart(6, '0')}`;
          tx.putRow({
            area: 'k8.report',
            key,
            expected: null,
            wake: null,
            body: JSON.stringify({
              id: key, botId: 'main', threadId: 'hist-th', status: 'ready_for_review',
              turnId: `hist-t-${i}`, root: 'hist-root', authority: 'owner', createdAt: 1000 + i, consumedBy: 'hist-consumed-turn',
            }),
            places: [{ index: 'ord', group: '', at: BigInt(100 + i) }],
          });
        }
      });

      // Verify EXPLAIN QUERY PLAN uses `places_of_rows` index seek (never PK ordinal scan).
      const planDetail = ledger.readRows(tx => {
        const rows = tx.db.prepare(
          `EXPLAIN QUERY PLAN
           SELECT at FROM extension_places INDEXED BY places_of_rows
           WHERE tenant_id = ? AND area = 'k8.report' AND key = ? AND name = 'ord' AND grp = ''`,
        ).all(tx.tenant, hash(['thread-report', 't-bg-1'])) as Array<{ detail: string }>;
        return rows.map(r => r.detail).join(' | ');
      });
      expect(planDetail).toContain('USING INDEX places_of_rows');

      now += 10_000;
      const txSpy = vi.spyOn(ledger, 'transaction');
      const snapSpy = vi.spyOn(ledger, 'snapshot');
      metrics.rowsRead = 0;
      metrics.rowsWritten = 0;
      metrics.placesRead = 0;
      metrics.placesWritten = 0;
      await bot.drain();
      const drainStats = {
        rowsRead: metrics.rowsRead,
        rowsWritten: metrics.rowsWritten,
        placesRead: metrics.placesRead,
        placesWritten: metrics.placesWritten,
        fullTransactions: txSpy.mock.calls.length,
        snapshots: snapSpy.mock.calls.length,
      };
      txSpy.mockRestore();
      snapSpy.mockRestore();
      const snap = bot.snapshot();
      const reportTurn = Object.values(snap.turns).find(t => t.source === 'thread_report')!;
      expect(reportTurn.request.indexOf('Alpha done')).toBeLessThan(reportTurn.request.indexOf('Beta done'));
      expect(reportTurn.request.indexOf('Beta done')).toBeLessThan(reportTurn.request.indexOf('Gamma done'));
      return drainStats;
    };

    const at1k = await runAtReportHistory(1_000);
    const at10k = await runAtReportHistory(10_000);
    expect(at10k).toEqual(at1k);
    expect(at10k.fullTransactions).toBe(0);
    expect(at10k.snapshots).toBe(0);
  });

  it('GK4B5-004 & GK4B5-005: shared nonblank actionDigest & target validators agree across outcomeOffer, decideCommand, standingRuleKey, allowStoredStandingRule, and validateCardClaim', () => {
    const now = 24_000_000;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const validDigest = confirmableActionDigest(spec);

    // GK4B5-004: whitespace-only digest rejected everywhere.
    expect(isValidActionDigest('   ')).toBe(false);
    expect(() => outcomeOffer({ confirmable: [{ ...spec, actionDigest: '   ' }] })).toThrow();
    expect(() => standingRuleKey('owner', { scope: 'all' }, spec.action, '   ', NO_ACCOUNT_TARGET)).toThrow('Invalid standing rule actionDigest');
    expect(() => allowStoredStandingRule({}, { owner: 'owner', scope: { scope: 'all' }, action: spec.action, actionDigest: '   ', now })).toThrow('Invalid standing rule actionDigest');

    // GK4B5-005: empty/whitespace connection label rejected at outcomeOffer admission too (matching isValidStandingRuleTarget / validateCardClaim).
    expect(() => outcomeOffer({ confirmable: [{ ...spec, target: { target: 'connection', id: 'c', label: '' } }] })).toThrow('invalid target');
    expect(() => outcomeOffer({ confirmable: [{ ...spec, target: { target: 'connection', id: 'c', label: '   ' } }] })).toThrow('invalid target');
    expect(() => outcomeOffer({ confirmable: [{ ...spec, target: { target: 'connection', id: 'c', label: 'Work' } }] })).not.toThrow();

    const state = stateOf({});
    state.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    const mainId = mainThreadId('main');
    state.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const t = addTurn(state, { id: 't-ws', root: 't-ws', botId: 'main', threadId: mainId, source: 'user', request: 'go', authority: 'owner' });

    state.cards['c-ws-always'] = {
      id: 'c-ws-always', turnId: t.id,
      action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
      actionDigest: '   ', target: NO_ACCOUNT_TARGET,
      state: 'pending', expiresAt: now + 86_400_000,
    };
    state.cards['c-ws-propose'] = {
      id: 'c-ws-propose', turnId: t.id,
      action: { action: PROPOSE_RULE_ACTION, summary: 'allow', draft: { botId: 'main', action: spec.action, reason: 'allow', actionDigest: validDigest, target: NO_ACCOUNT_TARGET } },
      actionDigest: '   ', target: NO_ACCOUNT_TARGET,
      state: 'pending', expiresAt: now + 86_400_000,
    };

    const ports = { now: () => now + 100, publish: () => {} };
    expect(decideCommand(state, { kind: 'decide', cardId: 'c-ws-always', decision: 'confirmed', always: true }, ports, () => {}))
      .toMatchObject({ outcome: 'refused', reasonCode: 'contract_changed' });
    expect(state.cards['c-ws-always']!.state).toBe('pending');
    expect(decideCommand(state, { kind: 'decide', cardId: 'c-ws-propose', decision: 'confirmed' }, ports, () => {}))
      .toMatchObject({ outcome: 'refused', reasonCode: 'contract_changed' });
    expect(state.cards['c-ws-propose']!.state).toBe('pending');
    expect(Object.keys(state.standingRules ?? {})).toEqual([]);

    expect(validateCardClaim(state, { ...state.cards['c-ws-always']!, state: 'confirmed', decidedAt: now }, spec, now + 100))
      .toMatchObject({ ok: false, reason: 'contract_changed' });
  });

  it('GK4B6-001: SQLite sync loads by_inbound for open_disposition inbounds beyond the 10,000 has_reply page so unexpired tokens survive until retry sends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b6-001-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b6-001', botLedgerOptions);
    cleanups.push(() => ledger.close());

    let now = 27_000_000;
    const sent: Array<{ route: { kind: string; token?: string }; body: string }> = [];
    const server = stubExecutionServer();
    const bot = new BotCollaboration(server, ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      connector: { start: () => {} },
      channel: {
        port: {
          send: async ({ route, body }) => {
            sent.push({ route, body });
            return { result: 'accepted', platformMessageId: `sent-${sent.length}` };
          },
        },
      },
    });
    cleanups.push(() => bot.close());

    const mainId = mainThreadId('main');
    ledger.transaction(s => {
      const st = stateOf(s.application);
      const t = addTurn(st, { id: 't-open-disp', root: 't-open-disp', botId: 'main', threadId: mainId, source: 'user', request: 'hi', authority: 'owner' });
      t.status = 'succeeded';
      t.conclusion = 'succeeded';
      t.reported = true;
      t.endSeq = ++st.sequence;
      t.endedAt = now - 5_000;
      st.threads['pad-th'] = { id: 'pad-th', botId: 'main', origin: 'bot', state: 'open', title: 'Pad', createdAt: now, lastTurnOrdinal: 0 };
      const padTurn = addTurn(st, { id: 't-pad-open', root: 't-pad-open', botId: 'main', threadId: 'pad-th', source: 'thread_open', request: 'pad', authority: 'owner' });
      padTurn.status = 'succeeded';
      padTurn.conclusion = 'succeeded';
      padTurn.reported = true;
      padTurn.endSeq = ++st.sequence;
      padTurn.endedAt = now - 5_000;
      st.mailbox = {
        reports: {
          'rep-pad-open': {
            id: 'rep-pad-open', botId: 'main', threadId: 'pad-th', status: 'ready_for_review',
            turnId: 't-pad-open', root: 't-pad-open', authority: 'owner', createdAt: now + 60_000,
          },
        },
      };
      st.channel = {
        inbounds: {
          'in-open-disp': {
            id: 'in-open-disp', root: 't-open-disp', conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            sequence: ++st.sequence,
            // Intentionally omit projectedDisposition so it enters sync via `open_disposition`,
            // while its later expiresAt puts it behind the 10,000-row `has_reply` page!
            reply: { kind: 'reply', channel: 'fake', inboundId: 'in-open-disp', token: 'tok-open-disp', expiresAt: now + 600_000 },
          },
        },
        pushRoutes: {},
        deliveries: {
          'del-open-disp': {
            id: 'del-open-disp', taskId: 'task-open-disp', turnId: 't-open-disp', messageId: 'm-open-disp', body: 'Open disp retry',
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: 'in-open-disp' },
            state: 'pending', attempts: 1, nextAttemptAt: now + 500,
          },
        },
      };
    });

    // Seed 10,000 earlier-expiring active `has_reply` inbounds so `in-open-disp` stays outside the 10,000-row `has_reply` page.
    ledger.rowTransaction(tx => {
      const insertRow = tx.db.prepare(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body) VALUES (?, 'k8.inbound', ?, 1, NULL, ?)`,
      );
      const insertPlace = tx.db.prepare(
        `INSERT INTO extension_places (tenant_id, area, name, grp, at, key) VALUES (?, 'k8.inbound', 'has_reply', '', ?, ?)`,
      );
      for (let i = 0; i < 10_000; i += 1) {
        const key = `in-pad-${String(i).padStart(5, '0')}`;
        const exp = now + 10_000 + i;
        insertRow.run(
          tx.tenant,
          key,
          JSON.stringify({
            id: key, root: 't-pad-open', conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            sequence: 100 + i, projectedDisposition: 'answered',
            reply: { kind: 'reply', channel: 'fake', inboundId: key, token: `tok-pad-${i}`, expiresAt: exp },
          }),
        );
        insertPlace.run(tx.tenant, BigInt(exp), key);
      }
    });

    // Drain before retry is due: `in-open-disp` enters via `open_disposition`, its `by_inbound` reservation MUST load and preserve its token!
    await bot.drain();
    expect(sent).toEqual([]);
    expect(bot.snapshot().channel!.inbounds['in-open-disp']!.reply?.token).toBe('tok-open-disp');

    // Advance to retry due time: delivery sends once with the intact reply token!
    now += 500;
    await bot.drain();
    expect(sent).toEqual([{ route: expect.objectContaining({ kind: 'reply', token: 'tok-open-disp' }), body: 'Open disp retry' }]);
    expect(bot.snapshot().channel!.deliveries['del-open-disp']!.state).toBe('accepted');
  });

  it('GK4B6-002: BotCollaboration.allowRule rejects explicit null actionDigest or target fail-closed instead of substituting card contract defaults', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b6-002-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b6-002', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const spec = DEFAULT_CONFIRMABLE[0]!;
    const validDigest = confirmableActionDigest(spec);
    const bot = new BotCollaboration(stubExecutionServer(), ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => 28_000_000,
      dreaming: false,
      connector: { start: () => {} },
    });
    cleanups.push(() => bot.close());

    await expect(
      bot.allowRule({ scope: { scope: 'bot', botId: 'main' }, action: spec.action, actionDigest: null as never }),
    ).rejects.toThrow('Invalid standing rule actionDigest');
    await expect(
      bot.allowRule({ scope: { scope: 'bot', botId: 'main' }, action: spec.action, actionDigest: validDigest, target: null as never }),
    ).rejects.toThrow('Invalid standing rule target');
    expect(bot.standingRules()).toEqual([]);
  });

  it('GK4B6-003: matchStoredStandingRule validates stored rule record fields across both bot and all scopes and fails closed on tampered records', () => {
    const now = 29_000_000;
    const connTarget = { target: 'connection', id: 'conn-1', label: 'Work' } as const;
    const spec = { ...DEFAULT_CONFIRMABLE[0]!, target: connTarget };
    const validDigest = confirmableActionDigest(spec);
    const mainId = mainThreadId('main');

    for (const scope of [{ scope: 'bot', botId: 'main' } as const, { scope: 'all' } as const]) {
      const ruleId = standingRuleKey('owner', scope, spec.action, validDigest, connTarget);
      const baseRule = {
        id: ruleId,
        owner: 'owner',
        scope,
        action: spec.action,
        actionDigest: validDigest,
        target: connTarget,
        createdAt: now,
        changedAt: now,
      };
      const tamperCases = [
        { label: 'whitespace actionDigest', rule: { ...baseRule, actionDigest: '   ' } },
        { label: 'whitespace connection label', rule: { ...baseRule, target: { target: 'connection', id: 'conn-1', label: '   ' } as const } },
        { label: 'mismatched connectionId', rule: { ...baseRule, target: { target: 'connection', id: 'conn-other', label: 'Work' } as const } },
      ];
      for (const tc of tamperCases) {
        const st = stateOf({});
        st.team.bots.main = {
          id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
          mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
        };
        st.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
        const origin = addTurn(st, { id: 't-tamper', root: 't-tamper', botId: 'main', threadId: mainId, source: 'user', request: 'go', authority: 'owner' });
        st.standingRules = { [ruleId]: tc.rule };
        const card = {
          id: 'c-tamper', turnId: origin.id,
          action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
          actionDigest: validDigest, target: connTarget,
          state: 'confirmed' as const, confirmedBy: 'rule' as const, confirmedRuleId: ruleId,
          decidedAt: now, expiresAt: now + 86_400_000,
        };
        expect(matchStoredStandingRule(st, 'owner', 'main', spec.action, validDigest, connTarget), `${scope.scope}: ${tc.label}`).toBeUndefined();
        expect(validateCardClaim(st, card, spec, now + 100), `${scope.scope}: ${tc.label}`).toMatchObject({ ok: false, reason: 'rule_revoked' });
      }

      // Settled #12 sanity: valid rule still matches when the connection's nonblank display label is renamed.
      const cleanState = stateOf({});
      cleanState.standingRules = { [ruleId]: baseRule };
      expect(
        matchStoredStandingRule(cleanState, 'owner', 'main', spec.action, validDigest, { target: 'connection', id: 'conn-1', label: 'Work Renamed' })?.id,
      ).toBe(ruleId);
    }
  });

  it('GK4B6-004: applyK8DeliveryReadback settles unsuperseded rows and ignores superseded rows with ZERO by_resend_of place queries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b6-004-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const metrics: ExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b6-004', { ...botLedgerOptions, rowMetrics: metrics });
    cleanups.push(() => ledger.close());

    const now = 30_000_000;
    ledger.transaction(s => {
      const st = stateOf(s.application);
      st.channel = {
        inbounds: {},
        pushRoutes: {},
        deliveries: {
          'd-active': {
            id: 'd-active', taskId: 't-1', turnId: 'turn-1', messageId: 'm-1', body: 'hi',
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'push', pushRouteId: 'pr-1' },
            state: 'unknown', attempts: 1, code: 'timeout',
          },
          'd-superseded': {
            id: 'd-superseded', taskId: 't-2', turnId: 'turn-2', messageId: 'm-2', body: 'old',
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'push', pushRouteId: 'pr-1' },
            state: 'unknown', attempts: 1, code: 'timeout', supersededBy: 'd-replacement',
          },
        },
      };
    });

    metrics.placesRead = 0;
    applyK8DeliveryReadback(ledger, 'd-active', 1, 'accepted', now);
    applyK8DeliveryReadback(ledger, 'd-superseded', 1, 'accepted', now);
    expect(metrics.placesRead).toBe(0);

    const snap = stateOf(ledger.snapshot().application);
    expect(snap.channel!.deliveries['d-active']!.state).toBe('accepted');
    expect(snap.channel!.deliveries['d-superseded']!.state).toBe('unknown');
  });

  it('GK4B6-005: cleanReplyTokens indexes reserving deliveries once in O(D + I) linear time rather than quadratic O(I * D)', () => {
    const runLinearCheck = (count: number) => {
      const now = 31_000_000;
      const st = stateOf({});
      const inbounds: NonNullable<typeof st.channel>['inbounds'] = {};
      const deliveries: NonNullable<typeof st.channel>['deliveries'] = {};
      let routeReads = 0;
      for (let i = 0; i < count; i += 1) {
        const iid = `lin-in-${i}`;
        const did = `lin-del-${i}`;
        inbounds[iid] = {
          id: iid, root: `lin-root-${i}`, conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
          sequence: i + 1,
          reply: { kind: 'reply', channel: 'fake', inboundId: iid, token: `tok-${i}`, expiresAt: now + 60_000 },
        };
        const backingRoute = { kind: 'reply' as const, inboundId: iid };
        const delivery = {
          id: did, taskId: `task-${i}`, turnId: `lin-root-${i}`, messageId: `m-${i}`, body: 'hi',
          conversation: { kind: 'direct' as const, id: 'main' }, channel: 'fake',
          state: 'pending' as const, attempts: 1, nextAttemptAt: now + 500,
        } as NonNullable<typeof st.channel>['deliveries'][string];
        Object.defineProperty(delivery, 'route', {
          enumerable: true,
          get() {
            routeReads += 1;
            return backingRoute;
          },
        });
        deliveries[did] = delivery;
      }
      st.channel = { inbounds, deliveries, pushRoutes: {} };
      cleanReplyTokens({ intents: {} }, st, now);
      const surviving = Object.values(st.channel.inbounds).filter(r => Boolean(r.reply?.token)).length;
      expect(surviving).toBe(count);
      return routeReads;
    };

    expect(runLinearCheck(100)).toBe(100);
    expect(runLinearCheck(1_000)).toBe(1_000);
  });

  it('GK4B7-001: outcome resolver and validateCardClaim reject explicit null actionDigest or target fail-closed across commitCommand, ApproveAlways, propose_rule, and claim', () => {
    const now = 32_000_000;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const validDigest = confirmableActionDigest(spec);
    const makeEnv = () => {
      const st = stateOf({});
      st.team.bots.main = {
        id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
        mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
      };
      const mainId = mainThreadId('main');
      st.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
      const workId = 'th-work-gk4b7-001';
      st.threads[workId] = { id: workId, botId: 'main', origin: 'owner', state: 'open', title: 'Work', createdAt: now, lastTurnOrdinal: 0 };
      const turn = addTurn(st, { id: 't-null-contract', root: 't-null-contract', botId: 'main', threadId: workId, source: 'user', request: 'go', authority: 'owner' });
      st.schemas[turn.id] = outcomeSchema('main', st, turn, ['default'], [], outcomeOffer({ confirmable: [spec] }), undefined, undefined, ['default']);
      return { st, turn };
    };

    const badContracts = [
      { label: 'valid digest + target null', contract: { actionDigest: validDigest, target: null as never } },
      { label: 'actionDigest null + valid target', contract: { actionDigest: null as never, target: NO_ACCOUNT_TARGET } },
    ] as const;

    for (const bad of badContracts) {
      for (const mode of ['confirmable_action', 'propose_rule'] as const) {
        const { st, turn } = makeEnv();
        // Seed an active no_account standing rule to prove a null target NEVER falls back to NO_ACCOUNT_TARGET and auto-confirms!
        const existingRule = allowStoredStandingRule(st, {
          owner: 'owner', scope: { scope: 'bot', botId: 'main' }, action: spec.action,
          actionDigest: validDigest, target: NO_ACCOUNT_TARGET, now: now - 1_000,
        });
        const document: Json = mode === 'confirmable_action'
          ? { confirmable_action: [{ action: spec.action, summary: 'send', draft: { text: 'hi' } }] }
          : { propose_rule: { action: spec.action, reason: 'allow always' } };
        const res = commitCommand(
          st,
          { scope: 'test', commandId: `cmd-${mode}-${bad.label}`, command: { kind: 'outcome', turnId: turn.id, taskId: `task-${mode}`, document } },
          { scope: 'test', recordCallbacks: false, archived: () => undefined, admitted: () => {} },
          {
            now: () => now,
            publish: () => {},
            outcome: {
              manage: () => {},
              createRoutine: () => { throw new Error('unused'); },
              updateRoutine: () => {},
              cancelRoutine: () => {},
              resolveCardContract: () => bad.contract,
            },
          },
        );
        expect(res.disposition.outcome, `${mode} (${bad.label})`).toBe('accepted');
        expect(Object.keys(st.cards), `${mode} (${bad.label}) must stage zero cards`).toEqual([]);
        expect(Object.keys(st.pendingCards ?? {}), `${mode} (${bad.label}) must stage zero pendingCards`).toEqual([]);
        expect(st.rejected, `${mode} (${bad.label}) must record invalid_card_contract`).toEqual([
          expect.objectContaining({ action: mode, reason: 'invalid_card_contract' }),
        ]);
        expect(Object.keys(st.standingRules ?? {})).toEqual([existingRule.id]);
      }
    }

    // ApproveAlways & propose_rule confirm fail closed on null frozen card contract fields.
    const { st, turn } = makeEnv();
    const ports = { now: () => now + 100, publish: () => {} };
    st.cards['c-null-target'] = {
      id: 'c-null-target', turnId: turn.id,
      action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
      actionDigest: validDigest, target: null as never,
      state: 'pending', expiresAt: now + 86_400_000,
    };
    st.cards['c-null-digest'] = {
      id: 'c-null-digest', turnId: turn.id,
      action: { action: PROPOSE_RULE_ACTION, summary: 'allow', draft: { botId: 'main', action: spec.action, reason: 'allow' } },
      actionDigest: null as never, target: NO_ACCOUNT_TARGET,
      state: 'pending', expiresAt: now + 86_400_000,
    };
    expect(decideCommand(st, { kind: 'decide', cardId: 'c-null-target', decision: 'confirmed', always: true }, ports, () => {}))
      .toMatchObject({ outcome: 'refused', reasonCode: 'contract_changed' });
    expect(decideCommand(st, { kind: 'decide', cardId: 'c-null-digest', decision: 'confirmed' }, ports, () => {}))
      .toMatchObject({ outcome: 'refused', reasonCode: 'contract_changed' });
    expect(Object.keys(st.standingRules ?? {})).toEqual([]);

    // validateCardClaim refuses explicit null live target or null live actionDigest BEFORE comparison!
    const validCard = {
      id: 'c-valid-live-null', turnId: turn.id,
      action: { action: spec.action, summary: 'send', draft: { recipient: 'a', text: 'hi' } },
      actionDigest: validDigest, target: NO_ACCOUNT_TARGET,
      state: 'confirmed' as const, confirmedBy: 'owner' as const, decidedAt: now, expiresAt: now + 86_400_000,
    };
    expect(validateCardClaim(st, validCard, { ...spec, target: null as never }, now + 100))
      .toMatchObject({ ok: false, reason: 'contract_changed' });
    expect(validateCardClaim(st, validCard, { ...spec, actionDigest: null as never }, now + 100))
      .toMatchObject({ ok: false, reason: 'contract_changed' });
  });

  it('GK4B7-002: prepared-card staging in host-flush requires canonical stored-rule match even with a permissive matchStandingRule callback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-k8-gk4b7-002-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = new HostLedger(join(dir, 'ledger.db'), 'gk4b7-002', botLedgerOptions);
    cleanups.push(() => ledger.close());

    const now = 33_000_000;
    const connA = { target: 'connection', id: 'conn-A', label: 'Account A' } as const;
    const connB = { target: 'connection', id: 'conn-B', label: 'Account B' } as const;
    const specA = { ...DEFAULT_CONFIRMABLE[0]!, target: connA };
    const specB = { ...DEFAULT_CONFIRMABLE[0]!, target: connB };
    const digest = confirmableActionDigest(specA);
    let ruleAId = '';
    const started: string[] = [];
    const bot = new BotCollaboration(stubExecutionServer(), ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      now: () => now,
      dreaming: false,
      outcome: { confirmable: [specA] },
      matchStandingRule: (botId, action) => (botId === 'main' && action === specA.action ? ruleAId : undefined),
      connector: {
        needsPrepare: () => true,
        prepareCard: async () => ({ ok: true }),
        start: card => { started.push(card.id); },
      },
    });
    cleanups.push(() => bot.close());

    const ruleA = await bot.allowRule({ scope: { scope: 'bot', botId: 'main' }, action: specA.action, actionDigest: digest, target: connA });
    ruleAId = ruleA.id;
    await bot.setOffer({ confirmable: [specB] });

    // Seed a pending card for connection B (same action + digest, different connection) and let host-flush prepare & stage it.
    ledger.transaction(s => {
      const st = stateOf(s.application);
      const workId = 'th-prep-gk4b7-002';
      st.threads[workId] = { id: workId, botId: 'main', origin: 'owner', state: 'open', title: 'Prep', createdAt: now, lastTurnOrdinal: 0 };
      const origin = addTurn(st, { id: 't-prep-b', root: 't-prep-b', botId: 'main', threadId: workId, source: 'user', request: 'go', authority: 'owner' });
      st.pendingCards = {
        'pc-conn-b': {
          id: 'pc-conn-b', turnId: origin.id, botId: 'main', threadId: workId, taskId: 'task-prep-b',
          action: { action: specB.action, summary: 'send on B', draft: { recipient: 'b', text: 'hi' } },
          actionDigest: digest, target: connB, createdAt: now,
        },
      };
    });

    await bot.drain();
    const staged = bot.snapshot().cards['pc-conn-b']!;
    expect(staged).toBeDefined();
    expect(staged.state).toBe('pending');
    expect(staged.confirmedBy).toBeUndefined();
    expect(started).toEqual([]);
  });

  it('GK4B7-003: cleanReplyTokens precomputes open roots once so unreserved inbound cleanup runs in O(N) without quadratic turn-root scans', () => {
    const measureUnreserved = (count: number, openRoots: boolean) => {
      const now = 34_000_000;
      const st = stateOf({});
      const inbounds: NonNullable<typeof st.channel>['inbounds'] = {};
      const intents: Record<string, { readonly conclusion?: 'succeeded' }> = {};
      let turnRootReads = 0;

      const mainId = mainThreadId('main');
      for (let i = 0; i < count; i += 1) {
        const rid = `unres-root-${i}`;
        const iid = `unres-in-${i}`;
        const turn: NonNullable<typeof st.turns[string]> = {
          id: rid, root: rid, botId: 'main', threadId: mainId, ordinal: i + 1,
          source: 'user', request: `msg ${i}`, status: 'queued', authority: 'owner',
        };
        st.turns[rid] = turn;
        if (!openRoots) {
          // Conclude via intent conclusion (leaving turn.conclusion unset) to exercise the intent check branch too!
          intents[hash(rid)] = { conclusion: 'succeeded' };
        }
        let backingRoot = rid;
        Object.defineProperty(turn, 'root', {
          enumerable: true,
          get() {
            turnRootReads += 1;
            return backingRoot;
          },
          set(v: string) { backingRoot = v; },
        });
        inbounds[iid] = {
          id: iid, root: rid, conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
          sequence: i + 1,
          reply: { kind: 'reply', channel: 'fake', inboundId: iid, token: `tok-${i}`, expiresAt: now + 60_000 },
        };
      }
      st.channel = { inbounds, deliveries: {}, pushRoutes: {} };
      cleanReplyTokens({ intents }, st, now);
      const surviving = Object.values(st.channel.inbounds).filter(r => Boolean(r.reply?.token)).length;
      expect(surviving).toBe(openRoots ? count : 0);
      return turnRootReads;
    };

    // Concluded roots: 0 turn.root reads (vs 10,000 / 1,000,000 before GK4B7-003)!
    expect(measureUnreserved(100, false)).toBe(0);
    expect(measureUnreserved(1_000, false)).toBe(0);
    // Open roots: strictly linear 1 turn.root read per turn (100 and 1,000 — NEVER quadratic)!
    expect(measureUnreserved(100, true)).toBe(100);
    expect(measureUnreserved(1_000, true)).toBe(1_000);

    // Semantics parity: group conversations do NOT match direct bot turns/reports, but DO match open batches.
    const now = 34_000_000;
    const st = stateOf({});
    const mainId = mainThreadId('main');
    st.threads[mainId] = { id: mainId, botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    addTurn(st, { id: 't-open', root: 'r-direct', botId: 'main', threadId: mainId, source: 'user', request: 'hi', authority: 'owner' });
    st.inputBatches = {
      'r-batch': { id: 'r-batch', botId: 'main', threadId: mainThreadId('main'), key: 'k', inputIds: [], bytes: 0, openedAt: now, sealAt: now + 60_000, state: 'open' },
    };
    st.mailbox = {
      reports: {
        'rep-open': { id: 'rep-open', botId: 'main', threadId: 'bg', status: 'ready_for_review', turnId: 't-bg', root: 'r-report', authority: 'owner', createdAt: now },
      },
    };
    st.channel = {
      deliveries: {},
      pushRoutes: {},
      inbounds: {
        'in-direct-turn': { id: 'in-direct-turn', root: 'r-direct', conversation: { kind: 'direct', id: 'main' }, channel: 'fake', sequence: 1, reply: { kind: 'reply', channel: 'fake', inboundId: 'in-direct-turn', token: 't1', expiresAt: now + 60_000 } },
        'in-group-turn': { id: 'in-group-turn', root: 'r-direct', conversation: { kind: 'group', id: 'main' }, channel: 'fake', sequence: 2, reply: { kind: 'reply', channel: 'fake', inboundId: 'in-group-turn', token: 't2', expiresAt: now + 60_000 } },
        'in-group-batch': { id: 'in-group-batch', root: 'r-batch', conversation: { kind: 'group', id: 'g1' }, channel: 'fake', sequence: 3, reply: { kind: 'reply', channel: 'fake', inboundId: 'in-group-batch', token: 't3', expiresAt: now + 60_000 } },
        'in-direct-report': { id: 'in-direct-report', root: 'r-report', conversation: { kind: 'direct', id: 'main' }, channel: 'fake', sequence: 4, reply: { kind: 'reply', channel: 'fake', inboundId: 'in-direct-report', token: 't4', expiresAt: now + 60_000 } },
        'in-other-bot-report': { id: 'in-other-bot-report', root: 'r-report', conversation: { kind: 'direct', id: 'other' }, channel: 'fake', sequence: 5, reply: { kind: 'reply', channel: 'fake', inboundId: 'in-other-bot-report', token: 't5', expiresAt: now + 60_000 } },
      },
    };
    cleanReplyTokens({ intents: {} }, st, now);
    expect(st.channel.inbounds['in-direct-turn']!.reply?.token).toBe('t1');
    expect(st.channel.inbounds['in-group-turn']!.reply?.token).toBeUndefined();
    expect(st.channel.inbounds['in-group-batch']!.reply?.token).toBe('t3');
    expect(st.channel.inbounds['in-direct-report']!.reply?.token).toBe('t4');
    expect(st.channel.inbounds['in-other-bot-report']!.reply?.token).toBeUndefined();
  });

  it('GK4B8-001: validateCardClaim and claimK8CardRunsInRows recheck the exact approving confirmedRuleId and refuse alternate-scope replacement after revocation', async () => {
    const now = 35_000_000;
    const spec = DEFAULT_CONFIRMABLE[0]!;
    const digest = confirmableActionDigest(spec);
    const offer = outcomeOffer({ confirmable: [spec] });
    const botScope = { scope: 'bot', botId: 'main' } as const;
    const allScope = { scope: 'all' } as const;

    // Product matcher mirroring desktop's StandingRulesService.match (prioritizing bot over all from passed storedRules).
    const productMatcher = (
      botId: string,
      action: string,
      actionDigest?: string,
      target?: typeof NO_ACCOUNT_TARGET,
      storedRules?: Readonly<Record<string, ReturnType<typeof allowStoredStandingRule>>>,
    ) => matchStoredStandingRule({ standingRules: storedRules ? { ...storedRules } : {} }, 'owner', botId, action, actionDigest, target)?.id;

    for (const staging of ['immediate', 'prepared'] as const) {
      for (const direction of ['bot_to_all', 'all_to_bot'] as const) {
        for (const withMatcher of [false, true] as const) {
          const initialScope = direction === 'bot_to_all' ? botScope : allScope;
          const replacementScope = direction === 'bot_to_all' ? allScope : botScope;
          const label = `${staging}/${direction}/matcher=${withMatcher}`;
          const dir = mkdtempSync(join(tmpdir(), `byok-k8-gk4b8-001-${staging}-`));
          cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
          const ledger = new HostLedger(join(dir, 'ledger.db'), `gk4b8-${label}`, botLedgerOptions);
          cleanups.push(() => ledger.close());

          const started: string[] = [];
          const bot = new BotCollaboration(stubExecutionServer(), ledger, {
            ...testProviderOptions(),
            botId: 'main',
            execution: template('device'),
            now: () => now,
            dreaming: false,
            outcome: { confirmable: [spec] },
            ...(withMatcher ? { matchStandingRule: productMatcher } : {}),
            connector: {
              ...(staging === 'prepared'
                ? { needsPrepare: () => true, prepareCard: async () => ({ ok: true }) }
                : {}),
              start: card => { started.push(card.id); },
            },
          });
          cleanups.push(() => bot.close());

          const initialRule = await bot.allowRule({ scope: initialScope, action: spec.action, actionDigest: digest, target: NO_ACCOUNT_TARGET });

          // Stage & auto-confirm a card under `initialRule` WITHOUT running connector claim yet.
          const workId = 'th-gk4b8-001';
          const cardId = staging === 'immediate' ? hash(['task-gk4b8-imm', 'confirmable_action', 0]) : 'pc-gk4b8-prep';
          ledger.transaction(s => {
            const st = stateOf(s.application);
            st.threads[workId] = { id: workId, botId: 'main', origin: 'owner', state: 'open', title: 'Work', createdAt: now, lastTurnOrdinal: 0 };
            const origin = addTurn(st, { id: 't-gk4b8', root: 't-gk4b8', botId: 'main', threadId: workId, source: 'user', request: 'go', authority: 'owner' });
            st.schemas[origin.id] = outcomeSchema('main', st, origin, ['default'], [], offer, undefined, undefined, ['default']);
            if (staging === 'immediate') {
              applyTurnOutcome(
                st,
                origin.id,
                'task-gk4b8-imm',
                { confirmable_action: [{ action: spec.action, summary: 'send', draft: { text: 'hi' } }] },
                {
                  now: () => now,
                  publish: () => {},
                  manage: () => {},
                  createRoutine: () => { throw new Error('unused'); },
                  updateRoutine: () => {},
                  cancelRoutine: () => {},
                  resolveCardContract: () => ({ actionDigest: digest, target: NO_ACCOUNT_TARGET }),
                  ...(withMatcher ? { matchStandingRule: productMatcher } : {}),
                },
              );
            } else {
              st.pendingCards = {
                [cardId]: {
                  id: cardId, turnId: origin.id, botId: 'main', threadId: workId, taskId: 'task-gk4b8-prep',
                  action: { action: spec.action, summary: 'send', draft: { text: 'hi' } },
                  actionDigest: digest, target: NO_ACCOUNT_TARGET, createdAt: now,
                },
              };
            }
          });
          if (staging === 'prepared') {
            const flushed = await flushHostPendingCards({
              ledger,
              now: () => now,
              owner: { id: 'owner', kind: 'human' },
              offer: () => offer,
              options: {
                connector: { needsPrepare: () => true, prepareCard: async () => ({ ok: true }), start: () => {} },
                ...(withMatcher ? { matchStandingRule: productMatcher } : {}),
              },
              isClosed: () => false,
              write: (work: Parameters<HostLedger['transaction']>[0]) => ledger.transaction(work),
              deliverPort: () => ({}),
            } as never);
            expect(flushed, `${label} prepared flush`).toEqual({ touched: true, autoConfirmed: true });
          }

          const stagedCard = bot.snapshot().cards[cardId]!;
          expect(stagedCard, label).toMatchObject({ state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: initialRule.id });

          // Add the alternate-scope rule FIRST (without running bot.process() yet): while initialRule is still active, claim validation succeeds!
          const replacementRule = ledger.transaction(s => allowStoredStandingRule(stateOf(s.application), {
            owner: 'owner',
            scope: replacementScope,
            action: spec.action,
            actionDigest: digest,
            target: NO_ACCOUNT_TARGET,
            now: now + 25,
          }));
          expect(replacementRule.id).not.toBe(initialRule.id);
          expect(
            validateCardClaim(bot.snapshot(), stagedCard, spec, now + 50, { owner: 'owner', ...(withMatcher ? { matchStandingRule: productMatcher } : {}) }),
            `${label} while approving rule still active`,
          ).toMatchObject({ ok: true });

          // Now revoke the original approving rule while the alternate-scope rule remains active!
          expect(await bot.revokeRule(initialRule.id)).toBe(true);

          // Direct validateCardClaim, SQLite claimK8CardRunsInRows, AND bot.revokeRule's process() MUST refuse with `rule_revoked` and 0 starts!
          expect(
            validateCardClaim(bot.snapshot(), stagedCard, spec, now + 100, { owner: 'owner', ...(withMatcher ? { matchStandingRule: productMatcher } : {}) }),
            `${label} after revoking approving rule`,
          ).toMatchObject({ ok: false, reason: 'rule_revoked' });

          const claimed = claimK8CardRunsInRows(
            ledger,
            offer,
            now + 100,
            () => false,
            undefined,
            { owner: 'owner', ...(withMatcher ? { matchStandingRule: productMatcher } : {}) },
          );
          expect(claimed, `${label} must start 0 cards`).toEqual([]);
          expect(started, `${label} connector starts`).toEqual([]);
          expect(bot.snapshot().cards[cardId]!.outcome, `${label} card outcome`).toMatchObject({ kind: 'not_run', reason: 'rule_revoked' });
        }
      }
    }

    // Missing or substituted confirmedRuleId also fails closed as rule_revoked.
    const st = stateOf({});
    st.team.bots.main = {
      id: 'main', name: 'Main', role: 'Lead', persona: 'Helpful', model: 'default',
      mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device'),
    };
    st.threads[mainThreadId('main')] = { id: mainThreadId('main'), botId: 'main', origin: 'main', state: 'open', title: 'Main', createdAt: now, lastTurnOrdinal: 0 };
    const t = addTurn(st, { id: 't-missing-id', root: 't-missing-id', botId: 'main', threadId: mainThreadId('main'), source: 'user', request: 'hi', authority: 'owner' });
    allowStoredStandingRule(st, { owner: 'owner', scope: botScope, action: spec.action, actionDigest: digest, target: NO_ACCOUNT_TARGET, now });
    expect(validateCardClaim(st, {
      id: 'c-no-rule-id', turnId: t.id,
      action: { action: spec.action, summary: 'send', draft: { text: 'hi' } },
      actionDigest: digest, target: NO_ACCOUNT_TARGET,
      state: 'confirmed', confirmedBy: 'rule', decidedAt: now, expiresAt: now + 86_400_000,
    }, spec, now + 100)).toMatchObject({ ok: false, reason: 'rule_revoked' });
  });
});
