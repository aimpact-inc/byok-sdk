import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tenantId, agentId, installationId } from '@byok-sdk/kernel';
import { extensionRowMapKey } from '@byok-sdk/store/internal';
import { HostLedger } from '@byok-sdk/host/node';
import type { ExtensionRowMetrics } from '@byok-sdk/store/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { LATER_MS } from '../rules/cards.js';
import {
  BOT_AREAS,
  BotRowRefusalError,
  BotRowStore,
  CARD_APPROVAL_START_MS,
  ROOT_THREAD_CONTINUATIONS_MAX,
  ROOT_TOTAL_CONTINUATIONS_MAX,
  THREAD_ASKS_MAX,
  THREAD_QUEUE_MAX,
  THREAD_REPORT_DEBOUNCE_MS,
  rootContinuationTotal,
  ruleRowKey,
  threadRemembers,
  type CardTarget,
  type RunSetup,
} from '../row-store/index.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function openRowStore() {
  const dir = mkdtempSync(join(tmpdir(), 'bot-row-store-'));
  dirs.push(dir);
  const dbPath = join(dir, 'bot.sqlite');
  const metrics: ExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
  const ledger = new HostLedger(dbPath, 'default-tenant', { rowMetrics: metrics });
  const ext = ledger.extensionRows;
  const runStore = ledger.runs;
  const store = new BotRowStore(ext, { runStore });
  const resetMetrics = () => {
    metrics.rowsRead = 0;
    metrics.rowsWritten = 0;
    metrics.placesRead = 0;
    metrics.placesWritten = 0;
    metrics.checksRun = 0;
  };
  const runDb = <T>(fn: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(dbPath);
    try { return fn(db); } finally { db.close(); }
  };
  return { dir, dbPath, ledger, ext, runStore, store, metrics, resetMetrics, runDb, close: async () => ledger.close() };
}

const DEFAULT_SETUP: RunSetup = {
  provider: 'claude',
  runtime: 'claude',
  account: { kind: 'default' },
  opening: 'sha256:opening-v1',
  canResume: true,
};

const TARGET_NONE: CardTarget = { target: 'no_account' };
const TARGET_CONN = (id: string, label: string): CardTarget => ({ target: 'connection', id, label });
const digestOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

describe('BotRowStore (13 row types, 20 improvements w/ 5 corrections, 18 settled rules, B-2 RowCheck matrix)', () => {
  it('enforces Settled #1 (64 queue max) & #6 / Correction #20 (max 16 open asks reserving queue slots)', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('tenant-caps');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await env.store.openThread(t, { botId: 'b1', threadId: 'w1', title: 'Work', origin: { kind: 'owner' }, now: 1_001 });

      // Start one turn that proposes 17 questions -> 16 accepted, 17th refused with open_asks_limit!
      await env.store.send(t, { threadId: 'w1', turnId: 't0', messageId: 'msg-0', sender: 'owner', text: 'ask many', now: 1_010 });
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't0', runId: 'r0', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_011 });
      const asks = Array.from({ length: THREAD_ASKS_MAX + 2 }, (_, i) => ({
        kind: 'question' as const,
        id: `q-${i}`,
        owner: 'owner',
        text: `Question ${i}?`,
        answers: { answers: 'text' as const },
      }));
      await env.store.end(t, { threadId: 'w1', runId: 'r0', report: { kind: 'succeeded', asks }, now: 1_012 });

      const th = (await env.store.loadThread(t, 'w1'))!.value;
      expect(th.state.state === 'open' && th.state.asks.length).toBe(THREAD_ASKS_MAX);
      const tEnd = (await env.store.loadTurnEnd(t, 't0'))!.value;
      expect(tEnd.refused.filter((r) => r.reason === 'open_asks_limit')).toHaveLength(2);

      // Those 16 open asks reserve 16 slots out of 64 -> only 48 queued turns fit!
      for (let i = 0; i < THREAD_QUEUE_MAX - THREAD_ASKS_MAX; i += 1) {
        await env.store.send(t, { threadId: 'w1', turnId: `qturn-${i}`, messageId: `m-${i}`, sender: 'owner', text: `hi ${i}`, now: 2_000 + i });
      }
      await expect(
        env.store.send(t, { threadId: 'w1', turnId: 'overflow', messageId: 'm-ovf', sender: 'owner', text: 'overflow', now: 3_000 }),
      ).rejects.toMatchObject({ code: 'queue_full' });

      // Answering one open question ALWAYS succeeds even at 64 (frees its reserved ask slot into a queued turn!).
      const ans = await env.store.answerQuestion(t, {
        questionId: 'q-0',
        by: 'owner',
        answer: 'yes',
        answerTurnId: 'ans-0',
        now: 3_100,
      });
      expect(ans.reply).toEqual({ kind: 'turn', turnId: 'ans-0' });
    } finally {
      await env.close();
    }
  });

  it('enforces Settled #2 (coalesce across model/profile change), #3 (body-only bytes), #4 (cancel preserves last), #5 (main canResume)', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('tenant-coalesce');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await env.store.send(t, { threadId: 'm1', turnId: 't1', messageId: 'm1', sender: 'owner', text: 'first', now: 1_001 });
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 't1', runId: 'r1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_002 });

      // While t1 runs, send 2 messages with 10-byte body cap (5 + 5 = 10 fits even though framing would exceed 10!).
      const policy = { windowMs: 10_000, maxItems: 4, maxBytes: 10 };
      const rA = await env.store.send(t, { threadId: 'm1', turnId: 't2', messageId: 'm2', sender: 'owner', text: 'hello', coalesce: policy, now: 1_010 });
      const rB = await env.store.send(t, { threadId: 'm1', turnId: 't3', messageId: 'm3', sender: 'owner', text: 'world', coalesce: policy, now: 1_020 });
      expect(rA.reply).toEqual({ kind: 'turn', turnId: 't2' });
      expect(rB.reply).toEqual({ kind: 'turn', turnId: 't2' });
      const merged = (await env.store.loadTurn(t, 't2'))!.value;
      expect(merged.source.kind === 'send' && merged.source.messages.map((m) => m.text)).toEqual(['hello', 'world']);
      expect(merged.source.kind === 'send' && merged.source.bodyBytes).toBe(10);

      // End t1 with sessionRef -> main resumes when Setup.canResume = true (Settled #5)!
      await env.store.end(t, { threadId: 'm1', runId: 'r1', report: { kind: 'succeeded', reply: 'ok', sessionRef: 'sess-main-1' }, now: 1_030 });
      const afterEnd = (await env.store.loadThread(t, 'm1'))!.value;
      expect(afterEnd.last?.turn).toBe('t1');

      // Cancel unstarted queued t2 -> does NOT overwrite thread.last (Settled #4), updates quietSince!
      await env.store.cancelTurn(t, { threadId: 'm1', turnId: 't2', now: 1_040 });
      const afterCancel = (await env.store.loadThread(t, 'm1'))!.value;
      expect(afterCancel.last?.turn).toBe('t1');
      expect(afterCancel.quietSince).toBe(1_040);

      // Next main turn resumes sess-main-1 when canResume=true!
      await env.store.send(t, { threadId: 'm1', turnId: 't4', messageId: 'm4', sender: 'owner', text: 'again', now: 1_050 });
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 't4', runId: 'r4', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_051 });
      expect((await env.store.loadThread(t, 'm1'))!.value.running?.session).toEqual({ mode: 'resume', sessionRef: 'sess-main-1' });
    } finally {
      await env.close();
    }
  });

  it('enforces Corrections #10, #13, #18, #19 + Improvements #14, #15, #16, #17 + Settled #7, #8, #9, #12, #13, #14, #15, #16, #17, #18', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('tenant-rules');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await env.store.openThread(t, { botId: 'b1', threadId: 'w1', title: 'Worker 1', origin: { kind: 'owner' }, now: 1_001 });

      // Settled #17: 'outside' authority refuses ALL deeds & cards before checking any deed; allows ask_user!
      await env.store.send(t, { threadId: 'w1', turnId: 't-out', messageId: 'm-out', sender: 'ext', authority: 'outside', text: 'untrusted', now: 1_010 });
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't-out', runId: 'r-out', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_011 });
      await env.store.end(t, {
        threadId: 'w1',
        runId: 'r-out',
        report: {
          kind: 'succeeded',
          deeds: [{ kind: 'continue_thread', turnId: 'c-bad', request: 'loop' }],
          asks: [
            { kind: 'question', id: 'q-out', owner: 'owner', text: 'Approve?', answers: { answers: 'choice', options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }], recommended: 'n', undoable: true, default: { option: 'n', afterMs: 300_000 } } },
            { kind: 'card', id: 'c-out', owner: 'owner', digest: 'd1', proposal: { proposal: 'action', kind: { action: 'send', actionDigest: 'v1', repeatable: true }, target: TARGET_NONE, summary: 'send', draft: {} } },
          ],
        },
        now: 1_012,
      });
      const outEnd = (await env.store.loadTurnEnd(t, 't-out'))!.value;
      expect(outEnd.refused.map((r) => [r.action, r.reason])).toEqual([
        ['continue_thread', 'outside_authority'],
        ['card', 'outside_authority'],
      ]);

      // Settled #10: expired question default answer inherits 'outside' authority & original root!
      await env.store.expireQuestion(t, { questionId: 'q-out', answerTurnId: 't-out-def', now: 1_012 + 300_001 });
      const defTurn = (await env.store.loadTurn(t, 't-out-def'))!.value;
      expect(defTurn.authority).toBe('outside');
      expect(defTurn.root).toBe('t-out');

      // Settled #18: Report::NotStarted requeues ONCE at lane head, 2nd time ends Declined!
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't-out-def', runId: 'r-ns1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 302_000 });
      await env.store.end(t, { threadId: 'w1', runId: 'r-ns1', report: { kind: 'not_started', reason: 'busy', sessionLost: false }, now: 302_001 });
      const requeuedTh = (await env.store.loadThread(t, 'w1'))!.value;
      expect(requeuedTh.state.state === 'open' && requeuedTh.state.queue[0]?.tries).toBe(1);
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't-out-def', runId: 'r-ns2', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 302_002 });
      await env.store.end(t, { threadId: 'w1', runId: 'r-ns2', report: { kind: 'not_started', reason: 'busy' }, now: 302_003 });
      expect((await env.store.loadTurnEnd(t, 't-out-def'))!.value.ending.kind).toBe('declined');

      // Improvement #14 (single-commit propose_rule) + #15 (ApproveAlways) + Settled #8 (actionDigest) + #9 ('bot' authority) + #12 (connection target id)!
      const kindV1 = { action: 'post_msg', actionDigest: 'digest-v1', repeatable: true };
      const kindV2 = { action: 'post_msg', actionDigest: 'digest-v2', repeatable: true };
      await env.store.send(t, { threadId: 'w1', turnId: 't-prop', messageId: 'mp', sender: 'owner', text: 'go', now: 400_000 });
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't-prop', runId: 'r-prop', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 400_001 });
      await env.store.end(t, {
        threadId: 'w1',
        runId: 'r-prop',
        report: {
          kind: 'succeeded',
          deeds: [{ kind: 'resolve_thread', threadId: 'w1' }], // Correction #10: intentionally refused!
          asks: [
            { kind: 'card', id: 'c-rule', owner: 'owner', digest: 'dr', proposal: { proposal: 'rule', kind: kindV1, target: TARGET_CONN('acct-1', 'Work Slack'), reason: 'Auto-post' } },
          ],
        },
        now: 400_002,
      });
      expect((await env.store.loadTurnEnd(t, 't-prop'))!.value.refused).toContainEqual(
        expect.objectContaining({ action: 'resolve_thread', reason: 'not_own_thread' }),
      );

      // Single-commit propose_rule approval writes Rule + CardEnd(done) + action_result Turn!
      await env.store.decideCard(t, {
        cardId: 'c-rule',
        by: 'owner',
        shownDigest: 'dr',
        verdict: 'approve',
        actionResultTurnId: 't-rule-res',
        now: 400_010,
      });
      expect((await env.store.loadCardEnd(t, 'c-rule'))!.value.ending.ending).toBe('approved');
      expect((await env.store.loadTurn(t, 't-rule-res'))!.value.source).toEqual({ kind: 'action_result', cardId: 'c-rule' });
      const rules = await env.store.listRules(t, 'owner');
      expect(rules).toHaveLength(1);
      expect(rules[0]!.allowedDigest).toBe('digest-v1');

      // Settled #8, #9, #12: 'bot' authority turn proposing same actionDigest + same connection id (renamed label!) auto-approves; changed actionDigest stays pending!
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't-rule-res', runId: 'r-rr', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 400_020 });
      await env.store.end(t, {
        threadId: 'w1',
        runId: 'r-rr',
        report: {
          kind: 'succeeded',
          asks: [
            { kind: 'card', id: 'c-auto', owner: 'owner', digest: 'da', proposal: { proposal: 'action', kind: kindV1, target: TARGET_CONN('acct-1', 'Renamed Slack'), summary: 'auto', draft: {} } },
            { kind: 'card', id: 'c-v2', owner: 'owner', digest: 'dv2', proposal: { proposal: 'action', kind: kindV2, target: TARGET_CONN('acct-1', 'Renamed Slack'), summary: 'v2', draft: {} } },
          ],
        },
        now: 400_021,
      });
      const thCards = (await env.store.loadThread(t, 'w1'))!.value;
      const askAuto = thCards.state.state === 'open' ? thCards.state.asks.find((a) => a.id === 'c-auto') : undefined;
      const askV2 = thCards.state.state === 'open' ? thCards.state.asks.find((a) => a.id === 'c-v2') : undefined;
      expect(askAuto?.kind === 'card' && askAuto.step.step).toBe('approved');
      expect(askV2?.kind === 'card' && askV2.step.step).toBe('pending');

      // Settled #7: 24h Approved start deadline -> NotRun(too_late)!
      await env.store.startCard(t, {
        cardId: 'c-auto',
        claim: 'claim-late',
        offer: { kind: kindV1, target: TARGET_CONN('acct-1', 'Work'), runMs: 5_000 },
        actionResultTurnId: 't-late-res',
        now: 400_021 + CARD_APPROVAL_START_MS,
      });
      expect((await env.store.loadCardEnd(t, 'c-auto'))!.value.ending).toMatchObject({
        ending: 'approved',
        outcome: { outcome: 'not_run', why: 'too_late' },
      });

      // Improvement #15 (ApproveAlways single commit) + Settled #13 (Unknown -> Later::Learned -> ignore 2nd -> no new turn; deadline emits NO stop_action)!
      await env.store.decideCard(t, {
        cardId: 'c-v2',
        by: 'owner',
        shownDigest: 'dv2',
        verdict: 'approve_always',
        actionResultTurnId: 'unused',
        now: 400_030,
      });
      expect((await env.store.listRules(t, 'owner'))[0]!.allowedDigest).toBe('digest-v2');
      const act = await env.store.startCard(t, {
        cardId: 'c-v2',
        claim: 'claim-1',
        offer: { kind: kindV2, target: TARGET_CONN('acct-1', 'Work Renamed Label'), runMs: 5_000 },
        actionResultTurnId: 'unused',
        now: 400_031,
      });
      expect(act.reply).toMatchObject({ kind: 'act', cardId: 'c-v2', claim: 'claim-1' });
      const exp = await env.store.expireCard(t, { cardId: 'c-v2', actionResultTurnId: 't-v2-unk', now: 405_031 });
      expect(exp.effects).toEqual([]); // Settled #13: deadline emits NO stop_action!
      expect((await env.store.findUnclearCards(t, 'b1')).map((c) => c.card)).toEqual(['c-v2']);
      const turnsBeforeLate = (await env.store.loadThread(t, 'w1'))!.value.turns;
      await env.store.endCard(t, { cardId: 'c-v2', report: { kind: 'done', result: { ok: true } }, actionResultTurnId: 't-never', now: 406_000 });
      // Second late report ignored, first kept, NO new turn created!
      await env.store.endCard(t, { cardId: 'c-v2', report: { kind: 'failed', error: 'ignored' }, actionResultTurnId: 't-never2', now: 406_001 });
      const learnedEnd = (await env.store.loadCardEnd(t, 'c-v2'))!.value;
      expect(learnedEnd.ending).toMatchObject({
        ending: 'approved',
        outcome: { outcome: 'unknown', later: { later: 'learned', report: { kind: 'done', result: { ok: true } } } },
      });
      expect((await env.store.loadThread(t, 'w1'))!.value.turns).toBe(turnsBeforeLate);
      expect(await env.store.loadTurn(t, 't-never')).toBeNull();

      // Settled #13 NotFoundOut after 24h on another unknown card:
      await env.store.openThread(t, { botId: 'b1', threadId: 'w2', title: 'W2', origin: { kind: 'owner' }, now: 500_000 });
      await env.store.send(t, { threadId: 'w2', turnId: 't-u2', messageId: 'mu2', sender: 'owner', text: 'go', now: 500_001 });
      await env.store.start(t, { threadId: 'w2', expectedTurnId: 't-u2', runId: 'r-u2', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 500_002 });
      await env.store.end(t, {
        threadId: 'w2',
        runId: 'r-u2',
        report: {
          kind: 'succeeded',
          asks: [{ kind: 'card', id: 'c-nfo', owner: 'owner', digest: 'dnfo', proposal: { proposal: 'action', kind: kindV2, target: TARGET_CONN('acct-1', 'S'), summary: 's', draft: {} } }],
        },
        now: 500_003,
      });
      await env.store.startCard(t, { cardId: 'c-nfo', claim: 'cn', offer: { kind: kindV2, target: TARGET_CONN('acct-1', 'S'), runMs: 1_000 }, actionResultTurnId: 'unused', now: 500_004 });
      await env.store.expireCard(t, { cardId: 'c-nfo', actionResultTurnId: 't-nfo-res', now: 501_004 });
      await env.store.expireUnknownCard(t, { cardId: 'c-nfo', now: 501_004 + LATER_MS });
      expect((await env.store.loadCardEnd(t, 'c-nfo'))!.value.ending).toMatchObject({
        ending: 'approved',
        outcome: { outcome: 'unknown', later: { later: 'learned', report: { kind: 'not_found_out' } } },
      });

      // Settled #15 + Correction #19 (Root.ofMain, per-root completion, 3s debounce, turnIds only) + Correction #18 (4 per thread, 16 per root)!
      await env.store.send(t, { threadId: 'm1', turnId: 'root-main', messageId: 'mm1', sender: 'owner', text: 'delegate', now: 600_000 });
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 'root-main', runId: 'rm1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 600_001 });
      await env.store.end(t, {
        threadId: 'm1',
        runId: 'rm1',
        report: {
          kind: 'succeeded',
          deeds: [{ kind: 'open_thread', threadId: 'sub1', turnId: 'sub1-t1', title: 'Sub 1', provider: 'claude', reason: 'fast', request: 'do work' }],
        },
        now: 600_002,
      });
      // Run sub1-t1 with continue_thread 4 times -> 5th refused by per-thread cap 4!
      let curTurn = 'sub1-t1';
      for (let i = 0; i < ROOT_THREAD_CONTINUATIONS_MAX; i += 1) {
        const nextT = `sub1-c${i + 1}`;
        await env.store.start(t, { threadId: 'sub1', expectedTurnId: curTurn, runId: `rs-${i}`, deviceId: 'dev1', setup: DEFAULT_SETUP, now: 600_100 + i * 10 });
        await env.store.end(t, {
          threadId: 'sub1',
          runId: `rs-${i}`,
          report: { kind: 'succeeded', deeds: [{ kind: 'continue_thread', turnId: nextT, request: `step ${i}` }] },
          now: 600_105 + i * 10,
        });
        // While sub1 still works for root-main, root.reports is still null (Settled #15 per-root completion!).
        expect((await env.store.loadRoot(t, 'root-main'))!.value.reports).toBeNull();
        curTurn = nextT;
      }
      await env.store.start(t, { threadId: 'sub1', expectedTurnId: curTurn, runId: 'rs-final', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 600_200 });
      await env.store.end(t, {
        threadId: 'sub1',
        runId: 'rs-final',
        report: { kind: 'succeeded', deeds: [{ kind: 'continue_thread', turnId: 'sub1-over', request: 'too many' }] },
        now: 600_205,
      });
      expect((await env.store.loadTurnEnd(t, curTurn))!.value.refused).toContainEqual(
        expect.objectContaining({ action: 'continue_thread', reason: 'thread_continuation_limit' }),
      );
      const mainRoot = (await env.store.loadRoot(t, 'root-main'))!.value;
      expect(rootContinuationTotal(mainRoot)).toBe(ROOT_THREAD_CONTINUATIONS_MAX);
      expect(ROOT_TOTAL_CONTINUATIONS_MAX).toBe(16);
      // Now that sub1 finished all work for root-main, ALL 5 turns flushed to root.reports with 3s debounce!
      expect(mainRoot.reports?.turns).toEqual(['sub1-t1', 'sub1-c1', 'sub1-c2', 'sub1-c3', 'sub1-c4']);
      expect(mainRoot.reports?.dueAt).toBe(600_205 + THREAD_REPORT_DEBOUNCE_MS);
      await env.store.report(t, { rootId: 'root-main', newTurnId: 'main-rep-1', now: 600_205 + THREAD_REPORT_DEBOUNCE_MS });
      expect((await env.store.loadTurn(t, 'main-rep-1'))!.value.source).toEqual({
        kind: 'reports',
        turnIds: ['sub1-t1', 'sub1-c1', 'sub1-c2', 'sub1-c3', 'sub1-c4'],
      });

      // Settled #16: ClearContext on main thread keeps queued turns in waitingTurnIds and filters older turns!
      await env.store.clearContext(t, { threadId: 'm1', now: 700_000 });
      const mCleared = (await env.store.loadThread(t, 'm1'))!.value;
      expect(threadRemembers(mCleared, (await env.store.loadTurn(t, 'root-main'))!.value)).toBe(false);
      expect(threadRemembers(mCleared, (await env.store.loadTurn(t, 'main-rep-1'))!.value)).toBe(true);

      // Settled #14: SetStanding(suspended) + Withdraw interrupts running run & advances Bot.clock strictly > stoppedAt!
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 'main-rep-1', runId: 'r-stop', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 700_010 });
      const paused = await env.store.setStanding(t, { botId: 'b1', standing: 'suspended', now: 700_020 });
      expect(paused.effects).toEqual([{ effect: 'withdraw_work', bot: 'b1' }]);
      const withdrawn = await env.store.withdraw(t, { threadId: 'm1', now: 700_021 });
      expect(withdrawn.effects).toEqual([{ effect: 'cancel_run', run: 'r-stop', device: 'dev1' }]);
      await env.store.setStanding(t, { botId: 'b1', standing: 'active', now: 700_000 }); // stale clock behind stoppedAt!
      const afterResume = await env.store.send(t, { threadId: 'm1', turnId: 't-post', messageId: 'mpost', sender: 'owner', text: 'back', now: 699_000 });
      expect(afterResume.reply).toEqual({ kind: 'turn', turnId: 't-post' });
      expect((await env.store.loadTurn(t, 't-post'))!.value.createdAt).toBeGreaterThan(700_020);

      // Improvement #17: repeated owner forward of SAME message with a new note creates a new Turn via Receipt!
      const f1 = await env.store.forward(
        t,
        { threadId: 'w2', turnId: 'fwd-1', quote: { turnId: 'root-main', text: 'delegate', authority: 'owner' }, note: 'note 1', now: 800_000 },
        { request: { key: 'req-fwd-1', digest: digestOf({ n: 1 }) } },
      );
      const f2 = await env.store.forward(
        t,
        { threadId: 'w2', turnId: 'fwd-2', quote: { turnId: 'root-main', text: 'delegate', authority: 'owner' }, note: 'note 2', now: 800_001 },
        { request: { key: 'req-fwd-2', digest: digestOf({ n: 2 }) } },
      );
      expect(f1.reply).toEqual({ kind: 'turn', turnId: 'fwd-1' });
      expect(f2.reply).toEqual({ kind: 'turn', turnId: 'fwd-2' });
      // Replaying req-fwd-1 returns fwd-1 without writing again!
      const f1Replay = await env.store.forward(
        t,
        { threadId: 'w2', turnId: 'fwd-replay', quote: { turnId: 'root-main', text: 'delegate', authority: 'owner' }, note: 'note 1', now: 800_002 },
        { request: { key: 'req-fwd-1', digest: digestOf({ n: 1 }) } },
      );
      expect(f1Replay.replayed).toBe(true);
      expect(f1Replay.reply).toEqual({ kind: 'turn', turnId: 'fwd-1' });
    } finally {
      await env.close();
    }
  });

  it('enforces the B-2 read-only RowCheck matrix (including revision: null absence checks & caller basis Outdated)', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('tenant-checks');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await env.store.openThread(t, { botId: 'b1', threadId: 'w1', title: 'W1', origin: { kind: 'owner' }, now: 1_001 });
      await env.store.send(t, { threadId: 'w1', turnId: 't1', messageId: 'm1', sender: 'owner', text: 'hi', now: 1_002 });

      // Caller basis check on Block: fails with `outdated` when config row changed concurrently!
      await env.ext.writeRows(t, { rows: [{ area: BOT_AREAS.config, key: 'models', expected: null, body: '{"v":1}' }] });
      await env.ext.writeRows(t, { rows: [{ area: BOT_AREAS.config, key: 'models', expected: 1, body: '{"v":2}' }] });
      await expect(
        env.store.block(
          t,
          { threadId: 'w1', turnId: 't1', reason: 'no_model', now: 1_003 },
          { basis: [{ area: BOT_AREAS.config, key: 'models', revision: 1 }] },
        ),
      ).rejects.toThrow(BotRowRefusalError);

      // Absence check (`revision: null`) on Rule rows during `End`:
      // Verify directly via writeRows that a RowCheck with `revision: null` fails once the Rule row is inserted.
      const rKey = ruleRowKey('owner', { scope: 'bot', botId: 'b1' }, 'send_email', TARGET_NONE);
      await env.store.allowRule(t, {
        owner: 'owner',
        scope: { scope: 'bot', botId: 'b1' },
        kind: { action: 'send_email', actionDigest: 'd1', repeatable: true },
        target: TARGET_NONE,
        now: 1_010,
      });
      await expect(
        env.ext.writeRows(t, {
          checks: [{ area: BOT_AREAS.rule, key: rKey, revision: null }],
          rows: [{ area: 'bot.probe', key: 'p1', expected: null, body: '{}' }],
        }),
      ).rejects.toThrow();
    } finally {
      await env.close();
    }
  });

  it('10x-history benchmark: scaling history 10x reads & writes the EXACT same number of rows per command', async () => {
    async function measureAtScale(historyMultiplier: number) {
      const env = openRowStore();
      try {
        const t = tenantId(`bench-${historyMultiplier}x`);
        await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });

        // Populate `10 * historyMultiplier` completed side threads and `20 * historyMultiplier` completed turns + cards!
        const numThreads = 2 * historyMultiplier;
        const turnsPerThread = 10;
        let clock = 2_000;
        for (let thIdx = 0; thIdx < numThreads; thIdx += 1) {
          const tid = `hist-th-${thIdx}`;
          await env.store.openThread(t, { botId: 'b1', threadId: tid, title: `History ${thIdx}`, origin: { kind: 'owner' }, now: ++clock });
          for (let i = 0; i < turnsPerThread; i += 1) {
            const turnId = `h-${thIdx}-${i}`;
            const runId = `r-${thIdx}-${i}`;
            await env.store.send(t, { threadId: tid, turnId, messageId: `m-${turnId}`, sender: 'owner', text: `msg ${i}`, now: ++clock });
            await env.store.start(t, { threadId: tid, expectedTurnId: turnId, runId, deviceId: 'dev1', setup: DEFAULT_SETUP, now: ++clock });
            await env.store.end(t, { threadId: tid, runId, report: { kind: 'succeeded', reply: `ok ${i}` }, now: ++clock });
          }
        }

        // Open one fresh thread to measure steady-state commands cleanly.
        await env.store.openThread(t, { botId: 'b1', threadId: 'target', title: 'Target', origin: { kind: 'owner' }, now: ++clock });

        const measure = async (fn: () => Promise<unknown>) => {
          env.resetMetrics();
          await fn();
          return { ...env.metrics };
        };

        const sendMetrics = await measure(() =>
          env.store.send(
            t,
            { threadId: 'target', turnId: 'probe-1', messageId: 'pm-1', sender: 'owner', text: 'measure', now: ++clock },
            { request: { key: 'req-probe-1', digest: 'dig-1' } },
          ),
        );
        const startMetrics = await measure(() =>
          env.store.start(t, { threadId: 'target', expectedTurnId: 'probe-1', runId: 'pr-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: ++clock }),
        );
        const claimedMetrics = await measure(() =>
          env.store.claimed(t, { threadId: 'target', runId: 'pr-1', now: ++clock }),
        );
        const endMetrics = await measure(() =>
          env.store.end(t, {
            threadId: 'target',
            runId: 'pr-1',
            report: {
              kind: 'succeeded',
              reply: 'done',
              asks: [{
                kind: 'card',
                id: 'pc-1',
                owner: 'owner',
                digest: 'pd-1',
                proposal: { proposal: 'action', kind: { action: 'send', actionDigest: 'v1', repeatable: true }, target: TARGET_NONE, summary: 'go', draft: {} },
              }],
            },
            now: ++clock,
          }),
        );
        const decideMetrics = await measure(() =>
          env.store.decideCard(t, { cardId: 'pc-1', by: 'owner', shownDigest: 'pd-1', verdict: 'approve_always', actionResultTurnId: 'unused', now: ++clock }),
        );
        const startCardMetrics = await measure(() =>
          env.store.startCard(t, { cardId: 'pc-1', claim: 'cl-1', offer: { kind: { action: 'send', actionDigest: 'v1', repeatable: true }, target: TARGET_NONE, runMs: 5_000 }, actionResultTurnId: 'unused', now: ++clock }),
        );
        const endCardMetrics = await measure(() =>
          env.store.endCard(t, { cardId: 'pc-1', report: { kind: 'done', result: { sent: true } }, actionResultTurnId: 'pr-card-res', now: ++clock }),
        );
        const statusMetrics = await measure(() => env.store.getThreadStatus(t, 'target'));
        const viewMetrics = await measure(() => env.store.viewThread(t, { threadId: 'target', turnId: 'probe-1', now: ++clock }));

        return {
          send: sendMetrics,
          start: startMetrics,
          claimed: claimedMetrics,
          end: endMetrics,
          decide: decideMetrics,
          startCard: startCardMetrics,
          endCard: endCardMetrics,
          status: statusMetrics,
          view: viewMetrics,
        };
      } finally {
        await env.close();
      }
    }

    const oneX = await measureAtScale(1);   // 20 history turns
    const tenX = await measureAtScale(10);  // 200 history turns (10x!)

    expect(tenX).toEqual(oneX);
    // Sanity bound: every single operation reads/writes O(1) rows (well under 15 rows)!
    expect(oneX.send.rowsRead).toBeLessThanOrEqual(5);
    expect(oneX.send.rowsWritten).toBeLessThanOrEqual(5);
    expect(oneX.status.rowsRead).toBe(1);
    expect(oneX.status.rowsWritten).toBe(0);
  });

  it('crash-atomicity: fault injection at every write point in BotRowStore leaves zero half-done rows', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('tenant-crash');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await env.store.openThread(t, { botId: 'b1', threadId: 'w1', title: 'W1', origin: { kind: 'owner' }, now: 1_001 });
      await env.store.send(t, { threadId: 'w1', turnId: 't1', messageId: 'm1', sender: 'owner', text: 'go', now: 1_002 });
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't1', runId: 'r1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_003 });
      await env.store.end(t, {
        threadId: 'w1',
        runId: 'r1',
        report: {
          kind: 'succeeded',
          asks: [{
            kind: 'card',
            id: 'c-atomic',
            owner: 'owner',
            digest: 'da',
            proposal: { proposal: 'action', kind: { action: 'deploy', actionDigest: 'v1', repeatable: true }, target: TARGET_NONE, summary: 'deploy', draft: {} },
          }],
        },
        now: 1_004,
      });

      const snapshotTable = () => env.runDb((db) => ({
        rows: db.prepare("SELECT area, key, revision, body FROM extension_rows WHERE area LIKE 'bot%' ORDER BY area, key").all(),
        places: db.prepare("SELECT area, name, grp, CAST(at AS TEXT) AS at, key FROM extension_places WHERE area LIKE 'bot%' ORDER BY area, name, grp, at, key").all(),
      }));

      const beforeDecide = snapshotTable();
      // Inject fault on Rule write during ApproveAlways (multi-row commit: Rule + Thread + Receipt)!
      env.runDb((db) =>
        db.exec("CREATE TRIGGER fail_rule BEFORE INSERT ON extension_rows WHEN NEW.area = 'bot.rule' BEGIN SELECT RAISE(ABORT, 'fault:rule'); END;"),
      );
      await expect(
        env.store.decideCard(
          t,
          { cardId: 'c-atomic', by: 'owner', shownDigest: 'da', verdict: 'approve_always', actionResultTurnId: 'unused', now: 1_010 },
          { request: { key: 'req-approve-always', digest: 'd-aa' } },
        ),
      ).rejects.toThrow('fault:rule');
      env.runDb((db) => db.exec('DROP TRIGGER fail_rule'));
      // Zero partial writes (Thread untouched, Receipt absent, Rule absent)!
      expect(snapshotTable()).toEqual(beforeDecide);

      // Inject fault on extension_places write during ApproveAlways!
      env.runDb((db) =>
        db.exec("CREATE TRIGGER fail_places BEFORE INSERT ON extension_places WHEN NEW.area = 'bot.thread' BEGIN SELECT RAISE(ABORT, 'fault:places'); END;"),
      );
      await expect(
        env.store.decideCard(
          t,
          { cardId: 'c-atomic', by: 'owner', shownDigest: 'da', verdict: 'approve_always', actionResultTurnId: 'unused', now: 1_010 },
          { request: { key: 'req-approve-always', digest: 'd-aa' } },
        ),
      ).rejects.toThrow('fault:places');
      env.runDb((db) => db.exec('DROP TRIGGER fail_places'));
      expect(snapshotTable()).toEqual(beforeDecide);

      // Now commit succeeds cleanly and atomically!
      await env.store.decideCard(
        t,
        { cardId: 'c-atomic', by: 'owner', shownDigest: 'da', verdict: 'approve_always', actionResultTurnId: 'unused', now: 1_010 },
        { request: { key: 'req-approve-always', digest: 'd-aa' } },
      );
      expect(await env.store.listRules(t, 'owner')).toHaveLength(1);

      // Fault injection during card settle + action_result Turn creation (Correction #13)!
      await env.store.startCard(t, { cardId: 'c-atomic', claim: 'cl1', offer: { kind: { action: 'deploy', actionDigest: 'v1', repeatable: true }, target: TARGET_NONE, runMs: 5_000 }, actionResultTurnId: 'unused', now: 1_011 });
      const beforeEndCard = snapshotTable();
      env.runDb((db) =>
        db.exec("CREATE TRIGGER fail_turn BEFORE INSERT ON extension_rows WHEN NEW.area = 'bot.turn' BEGIN SELECT RAISE(ABORT, 'fault:turn'); END;"),
      );
      await expect(
        env.store.endCard(t, { cardId: 'c-atomic', report: { kind: 'done', result: { ok: true } }, actionResultTurnId: 't-res', now: 1_012 }),
      ).rejects.toThrow('fault:turn');
      env.runDb((db) => db.exec('DROP TRIGGER fail_turn'));
      // Zero CardEnd left behind without its action_result Turn!
      expect(snapshotTable()).toEqual(beforeEndCard);
    } finally {
      await env.close();
    }
  });

  it('refuses invalid deed titles non-throwing inside end(), fails closed on runChange without RunStore, guards closeIdleThread atomically, and respects bot stop in closeThread', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('bot-preaudit-edge');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await env.store.openThread(t, { botId: 'b1', threadId: 'w1', title: 'Valid', origin: { kind: 'owner' }, now: 1_001 });

      // 1. P1 #4: BotRowStore without RunStore fails closed when start() carries a runChange instead of silently dropping it.
      const rowsOnlyBot = new BotRowStore(env.ext);
      await rowsOnlyBot.send(t, { threadId: 'm1', turnId: 'm-t0', messageId: 'mm0', sender: 'owner', text: 'hello', now: 1_010 });
      await expect(
        rowsOnlyBot.start(t, {
          threadId: 'm1',
          expectedTurnId: 'm-t0',
          runId: 'r-m0',
          deviceId: 'dev1',
          setup: DEFAULT_SETUP,
          now: 1_011,
          runChange: {
            key: { installation: installationId('dev1'), agent: agentId('b1'), home: { access: 'writer' } },
            change: { runs: [], queue: null, attempt: null, started: null, messages: [] },
            expectedQueue: null,
            expectedAttempt: null,
          },
        }),
      ).rejects.toThrow(/requires a RunStore/i);

      // 2. P1 #5: Blank or >80-code-point deed titles in open_thread / retitle_thread settle running cleanly and record refused invalid_title.
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 'm-t0', runId: 'r-m0', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_012 });
      await env.store.end(t, {
        threadId: 'm1',
        runId: 'r-m0',
        report: {
          kind: 'succeeded',
          deeds: [
            { kind: 'open_thread', threadId: 'bad-sub', turnId: 'bad-t1', title: '   ', provider: 'claude', reason: 'r', request: 'go' },
            { kind: 'retitle_thread', threadId: 'w1', title: 'x'.repeat(81) },
          ],
        },
        now: 1_013,
      });
      expect((await env.store.loadThread(t, 'm1'))!.value.running).toBeNull();
      const endRow = (await env.store.loadTurnEnd(t, 'm-t0'))!.value;
      expect(endRow.refused).toEqual([
        expect.objectContaining({ action: 'open_thread', reason: 'invalid_title' }),
        expect.objectContaining({ action: 'retitle_thread', reason: 'invalid_title' }),
      ]);
      expect(await env.store.loadThread(t, 'bad-sub')).toBeNull();
      expect((await env.store.loadThread(t, 'w1'))!.value.title).toBe('Valid');

      // 3. P1 #6: closeIdleThread re-checks idleness inside #run so a thread that just received work is refused with not_due.
      const idleNow = 1_001 + 31 * 86_400_000;
      await env.store.send(t, { threadId: 'w1', turnId: 'w-t1', messageId: 'wm1', sender: 'owner', text: 'still active', now: idleNow - 10 });
      await expect(env.store.closeIdleThread(t, { threadId: 'w1', now: idleNow })).rejects.toMatchObject({ code: 'not_due' });

      // 4. P2 #7: closeThread loads bot and suppresses pre-stop untold reports on a stopped/restarted bot (Settled #15).
      await env.store.send(t, { threadId: 'm1', turnId: 'r-main', messageId: 'rm-1', sender: 'owner', text: 'delegate', now: 2_000 });
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 'r-main', runId: 'run-main', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 2_001 });
      await env.store.end(t, {
        threadId: 'm1',
        runId: 'run-main',
        report: {
          kind: 'succeeded',
          deeds: [
            { kind: 'open_thread', threadId: 'sub-stop-a', turnId: 'sa-1', title: 'Sub A', provider: 'claude', reason: 'r', request: 'work a' },
            { kind: 'open_thread', threadId: 'sub-stop-b', turnId: 'sb-1', title: 'Sub B', provider: 'claude', reason: 'r', request: 'work b' },
          ],
        },
        now: 2_002,
      });
      await env.store.start(t, { threadId: 'sub-stop-a', expectedTurnId: 'sa-1', runId: 'run-sa', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 2_010 });
      await env.store.end(t, {
        threadId: 'sub-stop-a',
        runId: 'run-sa',
        report: { kind: 'succeeded', deeds: [{ kind: 'continue_thread', turnId: 'sa-2', request: 'more work' }] },
        now: 2_015,
      });
      // Because sa-2 is still queued for r-main, sa-1 stays in sub-stop-a.untold (`at: 2_015`).
      expect((await env.store.loadThread(t, 'sub-stop-a'))!.value.untold).toHaveLength(1);
      expect((await env.store.loadRoot(t, 'r-main'))!.value.reports).toBeNull();
      // Stop bot after sa-1 ended (so sa-1's untold entry is pre-stop!).
      await env.store.setStanding(t, { botId: 'b1', standing: 'suspended', now: 2_020 });
      await env.store.closeThread(t, { threadId: 'sub-stop-a', now: 2_030 });
      expect((await env.store.loadRoot(t, 'r-main'))!.value.reports).toBeNull();
    } finally {
      await env.close();
    }
  });

  it('GK4B-010, GK4B-011, GK4B-012: reserves NotStarted requeue slot in 64-cap, preserves ofMain on answerQuestion, flushes untold on block/cancel/final NotStarted', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('tenant-gk4b-rowstore');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });

      // 1. GK4B-010: Running turn with tries=0 reserves 1 of the 64 queue slots so NotStarted requeue NEVER exceeds 64!
      await env.store.openThread(t, { botId: 'b1', threadId: 'cap-th', title: 'Cap', origin: { kind: 'owner' }, now: 1_001 });
      await env.store.send(t, { threadId: 'cap-th', turnId: 'cap-run', messageId: 'cm-0', sender: 'owner', text: 'run', now: 1_002 });
      await env.store.start(t, { threadId: 'cap-th', expectedTurnId: 'cap-run', runId: 'run-cap', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_003 });
      for (let i = 1; i <= 63; i += 1) {
        await env.store.send(t, { threadId: 'cap-th', turnId: `cap-q-${i}`, messageId: `cm-${i}`, sender: 'owner', text: `q ${i}`, now: 1_003 + i });
      }
      // 63 queued + 1 running (tries=0) = 64 reserved slots -> both foreground send AND background trigger refuse with queue_full!
      await expect(
        env.store.send(t, { threadId: 'cap-th', turnId: 'cap-over-fg', messageId: 'cm-over-fg', sender: 'owner', text: 'over', now: 2_000 }),
      ).rejects.toMatchObject({ code: 'queue_full' });
      await expect(
        env.store.trigger(t, { threadId: 'cap-th', turnId: 'cap-over-bg', request: 'over bg', authority: 'bot', now: 2_001 }),
      ).rejects.toMatchObject({ code: 'queue_full' });
      // Now running turn ends NotStarted -> requeues at lane head -> queue.length is EXACTLY 64 (never 65!).
      await env.store.end(t, { threadId: 'cap-th', runId: 'run-cap', report: { kind: 'not_started', sessionLost: false }, now: 2_002 });
      const capAfter = (await env.store.loadThread(t, 'cap-th'))!.value;
      expect(capAfter.running).toBeNull();
      expect(capAfter.state.state === 'open' ? capAfter.state.queue.length : -1).toBe(64);
      expect(capAfter.state.state === 'open' ? capAfter.state.queue[0]?.turn : null).toBe('cap-run');

      // 2. GK4B-011: answerQuestion on a main-origin executor thread preserves `ofMain: true` on the new answer root!
      await env.store.send(t, { threadId: 'm1', turnId: 'r-ask', messageId: 'ma-1', sender: 'owner', text: 'ask me', now: 3_000 });
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 'r-ask', runId: 'run-ask-m', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 3_001 });
      await env.store.end(t, {
        threadId: 'm1',
        runId: 'run-ask-m',
        report: {
          kind: 'succeeded',
          deeds: [{ kind: 'open_thread', threadId: 'sub-q', turnId: 'sq-1', title: 'Sub Q', provider: 'claude', reason: 'r', request: 'check' }],
        },
        now: 3_002,
      });
      await env.store.start(t, { threadId: 'sub-q', expectedTurnId: 'sq-1', runId: 'run-sq-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 3_003 });
      await env.store.end(t, {
        threadId: 'sub-q',
        runId: 'run-sq-1',
        report: {
          kind: 'succeeded',
          asks: [{ kind: 'question', id: 'q-main', owner: 'owner', text: 'Proceed?', answers: { answers: 'text' } }],
        },
        now: 3_004,
      });
      await env.store.answerQuestion(t, { questionId: 'q-main', by: 'owner', answer: 'Yes', answerTurnId: 'sq-ans', now: 3_010 });
      const ansRoot = (await env.store.loadRoot(t, 'sq-ans'))!.value;
      expect(ansRoot.ofMain).toBe(true);
      await env.store.start(t, { threadId: 'sub-q', expectedTurnId: 'sq-ans', runId: 'run-sq-ans', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 3_011 });
      await env.store.end(t, { threadId: 'sub-q', runId: 'run-sq-ans', report: { kind: 'succeeded', reply: 'All done' }, now: 3_012 });
      expect((await env.store.loadRoot(t, 'sq-ans'))!.value.reports?.turns).toEqual(['sq-ans']);

      // 3. GK4B-012: untold reports flush on block(), cancelTurn(), and final NotStarted decline!
      await env.store.send(t, { threadId: 'm1', turnId: 'r-fl', messageId: 'mf-1', sender: 'owner', text: 'delegate 3', now: 4_000 });
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 'r-fl', runId: 'run-fl-m', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 4_001 });
      await env.store.end(t, {
        threadId: 'm1',
        runId: 'run-fl-m',
        report: {
          kind: 'succeeded',
          deeds: [
            { kind: 'open_thread', threadId: 'sub-blk', turnId: 'sb-1', title: 'Block', provider: 'claude', reason: 'r', request: 'work' },
            { kind: 'open_thread', threadId: 'sub-can', turnId: 'sc-1', title: 'Cancel', provider: 'claude', reason: 'r', request: 'work' },
            { kind: 'open_thread', threadId: 'sub-ns', turnId: 'sn-1', title: 'NS', provider: 'claude', reason: 'r', request: 'work' },
          ],
        },
        now: 4_002,
      });

      // 3a. block(): sub-blk finishes sb-1 with continuation sb-2 (sb-1 sits in untold), then sb-2 is blocked -> sb-1 flushes!
      await env.store.start(t, { threadId: 'sub-blk', expectedTurnId: 'sb-1', runId: 'run-sb-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 4_010 });
      await env.store.end(t, {
        threadId: 'sub-blk', runId: 'run-sb-1',
        report: { kind: 'succeeded', deeds: [{ kind: 'continue_thread', turnId: 'sb-2', request: 'next' }] },
        now: 4_011,
      });
      expect((await env.store.loadThread(t, 'sub-blk'))!.value.untold).toHaveLength(1);
      expect((await env.store.loadRoot(t, 'r-fl'))!.value.reports).toBeNull();
      await env.store.block(t, { threadId: 'sub-blk', turnId: 'sb-2', reason: 'no_model', now: 4_012 });
      expect((await env.store.loadThread(t, 'sub-blk'))!.value.untold).toEqual([]);
      expect((await env.store.loadRoot(t, 'r-fl'))!.value.reports?.turns).toContain('sb-1');

      // 3b. cancelTurn(): sub-can finishes sc-1 with continuation sc-2 (sc-1 sits in untold), then sc-2 is cancelled -> sc-1 flushes!
      await env.store.start(t, { threadId: 'sub-can', expectedTurnId: 'sc-1', runId: 'run-sc-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 4_020 });
      await env.store.end(t, {
        threadId: 'sub-can', runId: 'run-sc-1',
        report: { kind: 'succeeded', deeds: [{ kind: 'continue_thread', turnId: 'sc-2', request: 'next' }] },
        now: 4_021,
      });
      expect((await env.store.loadThread(t, 'sub-can'))!.value.untold).toHaveLength(1);
      await env.store.cancelTurn(t, { threadId: 'sub-can', turnId: 'sc-2', now: 4_022 });
      expect((await env.store.loadThread(t, 'sub-can'))!.value.untold).toEqual([]);
      expect((await env.store.loadRoot(t, 'r-fl'))!.value.reports?.turns).toContain('sc-1');

      // 3c. final NotStarted decline: sub-ns finishes sn-1 with continuation sn-2, sn-2 fails NotStarted twice -> sn-1 flushes!
      await env.store.start(t, { threadId: 'sub-ns', expectedTurnId: 'sn-1', runId: 'run-sn-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 4_030 });
      await env.store.end(t, {
        threadId: 'sub-ns', runId: 'run-sn-1',
        report: { kind: 'succeeded', deeds: [{ kind: 'continue_thread', turnId: 'sn-2', request: 'next' }] },
        now: 4_031,
      });
      // First NotStarted requeues (tries 0 -> 1); sn-1 stays untold because sn-2 is still queued.
      await env.store.start(t, { threadId: 'sub-ns', expectedTurnId: 'sn-2', runId: 'run-sn-2a', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 4_032 });
      await env.store.end(t, { threadId: 'sub-ns', runId: 'run-sn-2a', report: { kind: 'not_started', sessionLost: false }, now: 4_033 });
      expect((await env.store.loadThread(t, 'sub-ns'))!.value.untold).toHaveLength(1);
      // Second NotStarted ends permanently (tries === 1) -> sn-1 flushes to r-fl.reports!
      await env.store.start(t, { threadId: 'sub-ns', expectedTurnId: 'sn-2', runId: 'run-sn-2b', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 4_034 });
      await env.store.end(t, { threadId: 'sub-ns', runId: 'run-sn-2b', report: { kind: 'not_started', sessionLost: false, reason: 'offline' }, now: 4_035 });
      expect((await env.store.loadThread(t, 'sub-ns'))!.value.untold).toEqual([]);
      expect((await env.store.loadRoot(t, 'r-fl'))!.value.reports?.turns).toContain('sn-1');

      // 3d. start() budget_exhausted block: sub-bgt finishes bg-1 with continuation bg-2 (bg-1 sits in untold),
      // then bg-2 blocks on budget_exhausted -> bg-1 flushes to r-bgt.reports!
      await env.store.send(t, { threadId: 'm1', turnId: 'r-bgt', messageId: 'mb-1', sender: 'owner', text: 'delegate budget', now: 5_000 });
      await env.store.start(t, { threadId: 'm1', expectedTurnId: 'r-bgt', runId: 'run-bgt-m', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 5_001 });
      await env.store.end(t, {
        threadId: 'm1',
        runId: 'run-bgt-m',
        report: {
          kind: 'succeeded',
          deeds: [{ kind: 'open_thread', threadId: 'sub-bgt', turnId: 'bg-1', title: 'Budget', provider: 'claude', reason: 'r', request: 'work' }],
        },
        now: 5_002,
      });
      await env.store.start(t, { threadId: 'sub-bgt', expectedTurnId: 'bg-1', runId: 'run-bg-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 5_010 });
      await env.store.end(t, {
        threadId: 'sub-bgt',
        runId: 'run-bg-1',
        report: { kind: 'succeeded', deeds: [{ kind: 'continue_thread', turnId: 'bg-2', request: 'next' }], usage: { durationMs: 2_000 } },
        now: 6_500,
      });
      expect((await env.store.loadThread(t, 'sub-bgt'))!.value.untold).toHaveLength(1);
      expect((await env.store.loadRoot(t, 'r-bgt'))!.value.reports).toBeNull();
      await env.store.setLimits(t, { rootId: 'r-bgt', limits: { maxDurationMs: 1_000 }, now: 6_501 });
      await env.store.start(t, {
        threadId: 'sub-bgt',
        expectedTurnId: 'bg-2',
        runId: 'run-bg-2',
        deviceId: 'dev1',
        setup: DEFAULT_SETUP,
        now: 6_505,
      });
      expect((await env.store.loadThread(t, 'sub-bgt'))!.value.untold).toEqual([]);
      expect((await env.store.loadThread(t, 'sub-bgt'))!.value.state).toMatchObject({
        state: 'open',
        queue: [expect.objectContaining({ turn: 'bg-2', block: { why: 'budget_exhausted' } })],
      });
      expect((await env.store.loadRoot(t, 'r-bgt'))!.value.reports?.turns).toContain('bg-1');
    } finally {
      await env.close();
    }
  });

  it('GK4B2-013 & GK4B2-018: startCard rejects changed account target while allowing label-only changes, and endCard enforces 24h unknown cutoff', async () => {
    const env = openRowStore();
    try {
      const t = tenantId('gk4b2-013-018');
      await env.store.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await env.store.openThread(t, { botId: 'b1', threadId: 'w1', title: 'W1', origin: { kind: 'owner' }, now: 1_001 });
      const kind = { action: 'send_email', actionDigest: 'digest-1', repeatable: true };

      // 1. Account connectionId change at startCard -> settles as not_run (contract_changed).
      await env.store.send(t, { threadId: 'w1', turnId: 't1', messageId: 'm1', sender: 'owner', text: 'mail', now: 1_002 });
      await env.store.start(t, { threadId: 'w1', expectedTurnId: 't1', runId: 'r1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_003 });
      await env.store.end(t, {
        threadId: 'w1', runId: 'r1',
        report: {
          kind: 'succeeded',
          asks: [{ kind: 'card', id: 'c-acct', owner: 'owner', digest: 'd1', proposal: { proposal: 'action', kind, target: TARGET_CONN('acct-A', 'Work A'), summary: 'send', draft: {} } }],
        },
        now: 1_004,
      });
      await env.store.decideCard(t, { cardId: 'c-acct', by: 'owner', shownDigest: 'd1', verdict: 'approve', actionResultTurnId: 'unused', now: 1_005 });
      const rejected = await env.store.startCard(t, {
        cardId: 'c-acct', claim: 'claim-bad-conn',
        offer: { kind, target: TARGET_CONN('acct-B', 'Work B'), runMs: 5_000 },
        actionResultTurnId: 't-res-bad-conn', now: 1_006,
      });
      expect(rejected.reply).toEqual({ kind: 'done' });
      expect((await env.store.loadCardEnd(t, 'c-acct'))!.value.ending).toMatchObject({
        ending: 'approved',
        outcome: { outcome: 'not_run', why: 'contract_changed' },
      });

      // 2. Target kind change (account -> no_account) at startCard -> settles as not_run (contract_changed).
      await env.store.openThread(t, { botId: 'b1', threadId: 'w2', title: 'W2', origin: { kind: 'owner' }, now: 1_999 });
      await env.store.send(t, { threadId: 'w2', turnId: 't2', messageId: 'm2', sender: 'owner', text: 'mail2', now: 2_000 });
      await env.store.start(t, { threadId: 'w2', expectedTurnId: 't2', runId: 'r2', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 2_001 });
      await env.store.end(t, {
        threadId: 'w2', runId: 'r2',
        report: {
          kind: 'succeeded',
          asks: [{ kind: 'card', id: 'c-kind', owner: 'owner', digest: 'd2', proposal: { proposal: 'action', kind, target: TARGET_CONN('acct-A', 'Work A'), summary: 'send', draft: {} } }],
        },
        now: 2_002,
      });
      await env.store.decideCard(t, { cardId: 'c-kind', by: 'owner', shownDigest: 'd2', verdict: 'approve', actionResultTurnId: 'unused', now: 2_003 });
      const kindRejected = await env.store.startCard(t, {
        cardId: 'c-kind', claim: 'claim-bad-kind',
        offer: { kind, target: TARGET_NONE, runMs: 5_000 },
        actionResultTurnId: 't-res-bad-kind', now: 2_004,
      });
      expect(kindRejected.reply).toEqual({ kind: 'done' });
      expect((await env.store.loadCardEnd(t, 'c-kind'))!.value.ending).toMatchObject({
        ending: 'approved',
        outcome: { outcome: 'not_run', why: 'contract_changed' },
      });

      // 3. Label-only change succeeds, and endCard late discovery at/beyond 24h closes as not_found_out without creating a Turn (GK4B2-018).
      await env.store.openThread(t, { botId: 'b1', threadId: 'w3', title: 'W3', origin: { kind: 'owner' }, now: 2_999 });
      await env.store.send(t, { threadId: 'w3', turnId: 't3', messageId: 'm3', sender: 'owner', text: 'mail3', now: 3_000 });
      await env.store.start(t, { threadId: 'w3', expectedTurnId: 't3', runId: 'r3', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 3_001 });
      await env.store.end(t, {
        threadId: 'w3', runId: 'r3',
        report: {
          kind: 'succeeded',
          asks: [{ kind: 'card', id: 'c-late', owner: 'owner', digest: 'd3', proposal: { proposal: 'action', kind, target: TARGET_CONN('acct-A', 'Old Label'), summary: 'send', draft: {} } }],
        },
        now: 3_002,
      });
      await env.store.decideCard(t, { cardId: 'c-late', by: 'owner', shownDigest: 'd3', verdict: 'approve', actionResultTurnId: 'unused', now: 3_003 });
      const act = await env.store.startCard(t, {
        cardId: 'c-late', claim: 'claim-ok',
        offer: { kind, target: TARGET_CONN('acct-A', 'Renamed Label'), runMs: 5_000 },
        actionResultTurnId: 'unused', now: 3_004,
      });
      expect(act.reply).toMatchObject({ kind: 'act', cardId: 'c-late', claim: 'claim-ok' });
      await env.store.expireCard(t, { cardId: 'c-late', actionResultTurnId: 't-res-unk', now: 8_004 });
      const turnsBefore = (await env.store.loadThread(t, 'w3'))!.value.turns;
      await env.store.endCard(t, {
        cardId: 'c-late',
        report: { kind: 'done', result: { delivered: true } },
        actionResultTurnId: 't-never-late',
        now: 8_004 + LATER_MS,
      });
      expect((await env.store.loadCardEnd(t, 'c-late'))!.value.ending).toMatchObject({
        ending: 'approved',
        outcome: { outcome: 'unknown', later: { later: 'learned', report: { kind: 'not_found_out' } } },
      });
      expect((await env.store.loadThread(t, 'w3'))!.value.turns).toBe(turnsBefore);
      expect(await env.store.loadTurn(t, 't-never-late')).toBeNull();

      // GK4B3-004: BotRowStore withdraws all 16 pre-stop unanswered questions on main in withdrawWork and refuses answerQuestion with bot_stopped!
      await env.store.createBot(t, { botId: 'b-qstop', mainThreadId: 'm-qstop', now: 10_000 });
      await env.store.send(t, { threadId: 'm-qstop', turnId: 'tq-1', messageId: 'mq-1', sender: 'owner', text: 'ask 16', now: 10_001 });
      await env.store.start(t, { threadId: 'm-qstop', expectedTurnId: 'tq-1', runId: 'rq-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 10_002 });
      const sixteenAsks = Array.from({ length: 16 }, (_, i) => ({
        kind: 'question' as const,
        id: `qs-${i}`,
        owner: 'owner',
        text: `Q${i}?`,
        answers: { answers: 'text' as const },
      }));
      await env.store.end(t, { threadId: 'm-qstop', runId: 'rq-1', report: { kind: 'succeeded', asks: sixteenAsks }, now: 10_003 });
      expect((await env.store.loadThread(t, 'm-qstop'))!.value.state).toMatchObject({ state: 'open', asks: expect.any(Array) });
      // Suspend then resume Bot.
      await env.store.setStanding(t, { botId: 'b-qstop', standing: 'suspended', now: 10_004 });
      await env.store.setStanding(t, { botId: 'b-qstop', standing: 'active', now: 10_005 });
      // Answering a pre-stop question refuses with bot_stopped even before withdrawWork runs!
      await expect(
        env.store.answerQuestion(t, { questionId: 'qs-0', by: 'owner', answer: 'late', answerTurnId: 'ta-late', now: 10_006 }),
      ).rejects.toThrow(BotRowRefusalError);
      // withdraw closes all 16 pre-stop questions atomically, freeing all 16 ask slots on main!
      await env.store.withdraw(t, { threadId: 'm-qstop', now: 10_007 });
      const afterWithdraw = (await env.store.loadThread(t, 'm-qstop'))!.value;
      expect(afterWithdraw.state.state === 'open' ? afterWithdraw.state.asks : []).toEqual([]);
      const qEndLoaded = await env.ext.loadRows(t, [{ area: BOT_AREAS.questionEnd, key: 'qs-0' }]);
      const qEndRaw = qEndLoaded.get(extensionRowMapKey(BOT_AREAS.questionEnd, 'qs-0'));
      expect(qEndRaw).toBeDefined();
      expect(JSON.parse(qEndRaw!.value)).toMatchObject({ ending: { ending: 'closed', reason: 'bot_stopped' } });
      // Answering after withdraw also refuses with bot_stopped, and fresh post-resume ask succeeds!
      await expect(
        env.store.answerQuestion(t, { questionId: 'qs-0', by: 'owner', answer: 'late2', answerTurnId: 'ta-late2', now: 10_008 }),
      ).rejects.toThrow(/Bot stopped/);
      await env.store.send(t, { threadId: 'm-qstop', turnId: 'tq-2', messageId: 'mq-2', sender: 'owner', text: 'new ask', now: 10_009 });
      await env.store.start(t, { threadId: 'm-qstop', expectedTurnId: 'tq-2', runId: 'rq-2', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 10_010 });
      await env.store.end(t, {
        threadId: 'm-qstop', runId: 'rq-2',
        report: { kind: 'succeeded', asks: [{ kind: 'question', id: 'qs-new', owner: 'owner', text: 'Fresh?', answers: { answers: 'text' } }] },
        now: 10_011,
      });
      const afterNewAsk = (await env.store.loadThread(t, 'm-qstop'))!.value;
      expect(afterNewAsk.state.state === 'open' ? afterNewAsk.state.asks.map(a => a.id) : []).toEqual(['qs-new']);
    } finally {
      await env.close();
    }
  });

  it('GK4B4-002: concurrent SetStanding(suspended)+active between question read and writeRows conflicts on Bot RowCheck for both answerQuestion and expireQuestion', async () => {
    const env = openRowStore();
    const t = tenantId('t-gk4b4-002');
    try {
      // 1. Interleave suspend+resume right before answerQuestion's writeRows commit.
      await env.store.createBot(t, { botId: 'b-ans-race', mainThreadId: 'm-ans-race', now: 1_000 });
      await env.store.send(t, { threadId: 'm-ans-race', turnId: 't-ans-1', messageId: 'm-1', sender: 'owner', text: 'ask', now: 1_001 });
      await env.store.start(t, { threadId: 'm-ans-race', expectedTurnId: 't-ans-1', runId: 'r-ans-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 1_002 });
      await env.store.end(t, {
        threadId: 'm-ans-race', runId: 'r-ans-1',
        report: { kind: 'succeeded', asks: [{ kind: 'question', id: 'q-ans-race', owner: 'owner', text: 'Proceed?', answers: { answers: 'text' } }] },
        now: 1_003,
      });

      const origWriteRows = env.ext.writeRows.bind(env.ext);
      let injectedAnsRace = false;
      env.ext.writeRows = async (tenant, write) => {
        if (!injectedAnsRace && write.rows.some(c => c.area === BOT_AREAS.questionEnd && c.key === 'q-ans-race')) {
          injectedAnsRace = true;
          // Temporarily restore writeRows so concurrent SetStanding commits cleanly before the stale answer commit!
          env.ext.writeRows = origWriteRows;
          await env.store.setStanding(t, { botId: 'b-ans-race', standing: 'suspended', now: 1_004 });
          await env.store.setStanding(t, { botId: 'b-ans-race', standing: 'active', now: 1_005 });
        }
        return origWriteRows(tenant, write);
      };

      await expect(
        env.store.answerQuestion(t, { questionId: 'q-ans-race', by: 'owner', answer: 'yes', answerTurnId: 'ta-stale-race', now: 1_006 }),
      ).rejects.toThrow(BotRowRefusalError);
      expect(injectedAnsRace).toBe(true);
      expect(await env.store.loadTurn(t, 'ta-stale-race')).toBeNull();
      const qAnsEnd = await env.ext.loadRows(t, [{ area: BOT_AREAS.questionEnd, key: 'q-ans-race' }]);
      expect(qAnsEnd.get(extensionRowMapKey(BOT_AREAS.questionEnd, 'q-ans-race'))).toBeUndefined();

      // 2. Interleave suspend+resume right before expireQuestion's writeRows commit.
      await env.store.createBot(t, { botId: 'b-exp-race', mainThreadId: 'm-exp-race', now: 2_000 });
      await env.store.send(t, { threadId: 'm-exp-race', turnId: 't-exp-1', messageId: 'm-2', sender: 'owner', text: 'ask exp', now: 2_001 });
      await env.store.start(t, { threadId: 'm-exp-race', expectedTurnId: 't-exp-1', runId: 'r-exp-1', deviceId: 'dev1', setup: DEFAULT_SETUP, now: 2_002 });
      await env.store.end(t, {
        threadId: 'm-exp-race', runId: 'r-exp-1',
        report: {
          kind: 'succeeded',
          asks: [{
            kind: 'question',
            id: 'q-exp-race',
            owner: 'owner',
            text: 'Auto-default?',
            answers: {
              answers: 'choice',
              options: [{ id: 'yes', label: 'Yes' }],
              recommended: 'yes',
              undoable: true,
              default: { option: 'yes', afterMs: 60_000 },
            },
          }],
        },
        now: 2_003,
      });

      let injectedExpRace = false;
      env.ext.writeRows = async (tenant, write) => {
        if (!injectedExpRace && write.rows.some(c => c.area === BOT_AREAS.questionEnd && c.key === 'q-exp-race')) {
          injectedExpRace = true;
          env.ext.writeRows = origWriteRows;
          await env.store.setStanding(t, { botId: 'b-exp-race', standing: 'suspended', now: 63_000 });
          await env.store.setStanding(t, { botId: 'b-exp-race', standing: 'active', now: 63_001 });
        }
        return origWriteRows(tenant, write);
      };

      await expect(
        env.store.expireQuestion(t, { questionId: 'q-exp-race', answerTurnId: 'te-stale-race', now: 63_002 }),
      ).rejects.toThrow(BotRowRefusalError);
      expect(injectedExpRace).toBe(true);
      expect(await env.store.loadTurn(t, 'te-stale-race')).toBeNull();
      const qExpEnd = await env.ext.loadRows(t, [{ area: BOT_AREAS.questionEnd, key: 'q-exp-race' }]);
      expect(qExpEnd.get(extensionRowMapKey(BOT_AREAS.questionEnd, 'q-exp-race'))).toBeUndefined();
    } finally {
      await env.close();
    }
  });
});
