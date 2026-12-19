/**
 * #3327 (R7a): deterministic evaluation of thread history retrieval — budget audit,
 * multi-turn recall/cost comparison across fresh/resume/resume_failed/full_pack,
 * and ADR-057 D7 negative isolation verification across all 6 security boundaries.
 *
 * Uses tiny in-memory/temp SQLite fixtures only (no 70 MB files) and modifies zero product code.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostLedger } from '@byok-sdk/server/execution-core';
import { botLedgerOptions } from '../compaction.js';
import { validateHostConfig } from '../host-config.js';
import { readExternalHistory, type HostSyncContext } from '../host-sync.js';
import { stateOf } from '../model.js';
import {
  DEFAULT_CONTEXT_MAX_BYTES,
  DEFAULT_CONTEXT_TURN_LIMIT,
  DEFAULT_HANDOFF_BUDGETS,
  DEFAULT_INSTRUCTION_MAX_BYTES,
  backgroundThread,
  botHistory,
  botTurnInstruction,
  contextTurns,
  minimumInstructionBytes,
  turnInstruction,
  type ContextTurn,
} from '../rules/context.js';
import { assertCrossBotResourcePolicy, projectRosterEntry, type CrossBotResourcePolicy } from '../rules/context-scope.js';
import { HISTORY_MAX_BYTES, HISTORY_MAX_ITEMS } from '../rules/history.js';
import { SYSTEM_PROMPT, SYSTEM_PROMPT_MAX, type ContextBot } from '../rules/schema.js';
import { syncTurn } from '../rules/sync.js';
import { retryDeclinedResume } from '../rules/terminal-facts.js';
import { THREAD_BACKGROUND_TURNS, addMainThread, mainThreadId, ownerThreadId } from '../rules/threads.js';
import type { Turn } from '../rules/turn.js';
import { template } from '../k4-fixtures.test-support.js';
import { testProviderOptions } from '../provider-options.test-support.js';
import { SYNC_OPTIONS } from '../commit-vectors.test-support.js';
import { retainRoots } from '../retention.js';
import {
  buildEvalScenario,
  measureBaselineMode,
  measureTrialWithRetrieval,
  retrieveThreadHistory,
  utf8Bytes,
  type ModeMetrics,
  type RetrievalMode,
} from './thread-history-retrieval/evaluator.js';

const tempDirs: string[] = [];
const openLedgers: HostLedger[] = [];

afterEach(async () => {
  while (openLedgers.length) openLedgers.pop()!.close();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

function makeSyncContext(
  ledger: HostLedger,
  history: NonNullable<HostSyncContext['options']['history']>,
  historyTimeoutMs = 200,
): HostSyncContext {
  const unread = new Set<string>();
  return {
    server: {} as HostSyncContext['server'],
    ledger,
    options: {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device'),
      connector: { start: () => {} },
      dreaming: false,
      history,
      historyTimeoutMs,
    },
    now: () => Date.UTC(2026, 11, 19, 12, 0, 0),
    models: () => ({ default: template('device') }),
    providersFor: () => [],
    owner: { id: 'owner', kind: 'human' },
    watchContext: () => undefined,
    offer: () => ({} as ReturnType<HostSyncContext['offer']>),
    dreaming: undefined,
    historyTimeoutMs,
    contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES,
    contextTurnLimit: HISTORY_MAX_ITEMS,
    instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES,
    handoff: DEFAULT_HANDOFF_BUDGETS,
    deviceConcurrency: 4,
    rootBudget: () => ({} as ReturnType<HostSyncContext['rootBudget']>),
    approvals: () => new Map(),
    unread,
    pendingTurnCancels: new Set(),
    sessionPins: new Map(),
  };
}

function seedBotTurnLedger(ledger: HostLedger, opts?: { withParent?: boolean; turnSource?: Turn['source'] }): { mainId: string; threadId: string; turnId: string; parentId?: string } {
  let ids!: { mainId: string; threadId: string; turnId: string; parentId?: string };
  ledger.transaction(s => {
    const state = stateOf(s.application);
    state.team.bots.main = {
      id: 'main',
      name: 'Captain',
      role: 'Coordinator',
      persona: 'Test persona',
      model: 'default',
      mainBot: true,
      archived: false,
      revision: '1',
      readyRevision: '1',
      execution: template('device', 'main'),
    };
    const main = addMainThread(state, 'main', 1);
    let threadId = main.id;
    let parentId: string | undefined;
    if (opts?.withParent) {
      parentId = main.id;
      threadId = ownerThreadId('main', 'child-1');
      state.threads[threadId] = {
        id: threadId,
        botId: 'main',
        title: 'Child thread',
        origin: 'bot',
        state: 'open',
        parentThreadId: parentId,
        createdAt: 2,
        lastTurnOrdinal: 0,
      };
    }
    const turnId = 'turn-awaiting-offer';
    state.turns[turnId] = {
      id: turnId,
      root: 'root-awaiting',
      botId: 'main',
      threadId,
      ordinal: ++state.threads[threadId]!.lastTurnOrdinal,
      source: opts?.turnSource ?? (opts?.withParent ? 'thread_open' : 'user'),
      request: 'Run check',
      status: 'queued',
      authority: 'owner',
    };
    ids = { mainId: main.id, threadId, turnId, ...(parentId ? { parentId } : {}) };
  });
  return ids;
}

describe('R7a (#3327): code-path budget audit', () => {
  it('audits validateHostConfig defaults and proves different input classes have distinct limits', () => {
    const ledger = new HostLedger(':memory:', 'audit-tenant', botLedgerOptions);
    openLedgers.push(ledger);
    const validated = validateHostConfig(ledger, {
      ...testProviderOptions(),
      botId: 'main',
      execution: template('device', 'main'),
      connector: { start: () => {} },
      dreaming: false,
    });

    // validateHostConfig uses HISTORY_MAX_ITEMS (100), not DEFAULT_CONTEXT_TURN_LIMIT (12).
    expect(validated.contextMaxBytes).toBe(HISTORY_MAX_BYTES);
    expect(validated.contextMaxBytes).toBe(32 * 1024);
    expect(validated.contextTurnLimit).toBe(HISTORY_MAX_ITEMS);
    expect(validated.contextTurnLimit).toBe(100);
    expect(DEFAULT_CONTEXT_TURN_LIMIT).toBe(12);
    expect(validated.instructionMaxBytes).toBe(DEFAULT_INSTRUCTION_MAX_BYTES);
    expect(validated.instructionMaxBytes).toBe(64 * 1024);
    expect(validated.handoff).toEqual({ recentBytes: 40 * 1024, earlyBytes: 6 * 1024, totalBytes: 46 * 1024 });

    const floorPlain = minimumInstructionBytes(SYSTEM_PROMPT);
    const floorWatches = minimumInstructionBytes(SYSTEM_PROMPT_MAX);
    expect(floorPlain).toBeLessThan(DEFAULT_INSTRUCTION_MAX_BYTES);
    expect(floorWatches).toBeLessThan(DEFAULT_INSTRUCTION_MAX_BYTES);

    // Combined nominal budget (32 KiB context + 46 KiB handoff = 78 KiB) already exceeds 64 KiB instructionMaxBytes.
    expect(validated.contextMaxBytes + validated.handoff.totalBytes).toBe(78 * 1024);
    expect(validated.contextMaxBytes + validated.handoff.totalBytes).toBeGreaterThan(validated.instructionMaxBytes);

    // Prove rejectedActions uses turnLimit (100) while cards/questions clamp at min(turnLimit, 12) = 12.
    const state = stateOf({});
    state.team.bots.main = { id: 'main', name: 'Main', role: 'Coordinator', persona: '', model: 'default', mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device', 'main') };
    const mainThread = addMainThread(state, 'main', 0).id;
    const baseMs = Date.UTC(2026, 11, 19, 0, 0, 0);
    for (let i = 0; i < 30; i += 1) {
      const id = `t-${i}`;
      state.turns[id] = { id, root: `r-${i}`, botId: 'main', threadId: mainThread, ordinal: i + 1, source: 'user', request: `req-${i}`, status: 'succeeded', conclusion: `ok-${i}`, endSeq: i + 1, endedAt: baseMs + i * 1000 };
      state.cards[`c-${i}`] = { id: `c-${i}`, turnId: id, state: 'pending', expiresAt: baseMs + 86_400_000, action: { action: 'send_message', summary: `s-${i}`, draft: { text: `d-${i}` } } };
      state.questions[`q-${i}`] = { id: `q-${i}`, turnId: id, value: { question: `q-${i}`, answerKind: 'text' } };
      state.rejected.push({ botId: 'main', threadId: mainThread, taskId: `task-${i}`, action: 'continue_thread', reason: `reason-${i}` });
    }
    const current: Turn = { id: 'now', root: 'r-now', botId: 'main', threadId: mainThread, ordinal: 31, source: 'user', request: 'audit', status: 'queued', authority: 'owner' };
    state.turns[current.id] = current;

    const fullPack = botTurnInstruction(state, current, {
      turnLimit: validated.contextTurnLimit,
      contextMaxBytes: validated.contextMaxBytes,
      instructionMaxBytes: validated.instructionMaxBytes,
      handoff: validated.handoff,
    });
    const fullCtx = fullPack.context as {
      cards: unknown[];
      questions: unknown[];
      rejectedActions: unknown[];
      historyWindow: { omittedPendingCards: number; omittedPendingQuestions: number };
    };
    expect(fullCtx.cards).toHaveLength(12);
    expect(fullCtx.questions).toHaveLength(12);
    expect(fullCtx.historyWindow.omittedPendingCards).toBe(18);
    expect(fullCtx.historyWindow.omittedPendingQuestions).toBe(18);
    expect(fullCtx.rejectedActions).toHaveLength(30); // Bounded by 100, NOT 12.

    // Fresh digest holds up to turnLimit (100) conclusions and ALL openItems before fitHistory trims leading.
    const freshDigest = botTurnInstruction(
      state,
      current,
      { turnLimit: validated.contextTurnLimit, contextMaxBytes: validated.contextMaxBytes, instructionMaxBytes: validated.instructionMaxBytes, handoff: validated.handoff },
      [], undefined, undefined, undefined, undefined, undefined, undefined, 'fresh',
    );
    const freshCtx = freshDigest.context as { threadDigest: { conclusions: unknown[]; openItems: unknown[] } };
    expect(freshCtx.threadDigest.conclusions).toHaveLength(30); // Uses 100, NOT 12.
    expect(freshCtx.threadDigest.openItems).toHaveLength(60); // 30 pending cards + 30 pending questions (no 12 cap).

    // Same fresh digest with turnLimit=12 caps conclusions at 12 while openItems stays 60.
    const fresh12 = botTurnInstruction(
      state,
      current,
      { turnLimit: DEFAULT_CONTEXT_TURN_LIMIT, contextMaxBytes: validated.contextMaxBytes, instructionMaxBytes: validated.instructionMaxBytes, handoff: validated.handoff },
      [], undefined, undefined, undefined, undefined, undefined, undefined, 'fresh',
    );
    const fresh12Ctx = fresh12.context as { threadDigest: { conclusions: unknown[]; openItems: unknown[] } };
    expect(fresh12Ctx.threadDigest.conclusions).toHaveLength(12);
    expect(fresh12Ctx.threadDigest.openItems).toHaveLength(60);

    // Combined real instruction can exceed DEFAULT_INSTRUCTION_MAX_BYTES (65,536) without runtime rejection.
    const largeScenario = buildEvalScenario({ name: 'budget-overflow', turnCount: 24, requestBytes: 1200, replyBytes: 3000, settledCardPairs: 4, extraPendingCards: 10, extraPendingQuestions: 10 });
    const bigCurrent = { ...largeScenario.currentTurn, request: 'R'.repeat(25_000) };
    const bigState = { ...largeScenario.state, turns: { ...largeScenario.state.turns, [bigCurrent.id]: bigCurrent } };
    const oversized = botTurnInstruction(
      bigState,
      bigCurrent,
      { turnLimit: validated.contextTurnLimit, contextMaxBytes: validated.contextMaxBytes, instructionMaxBytes: validated.instructionMaxBytes, handoff: validated.handoff },
      [],
      largeScenario.injectedRows,
    );
    expect(utf8Bytes(oversized.instruction)).toBeGreaterThan(DEFAULT_INSTRUCTION_MAX_BYTES);
    expect(utf8Bytes(oversized.instruction)).toBeLessThan(validated.contextMaxBytes + validated.handoff.totalBytes + 8_192);

    // Forward digest truncation: FORWARD_DIGEST_MAX_BYTES = 2048 clips long forwardedFrom request text.
    const s24 = buildEvalScenario({ name: 'fwd-24', turnCount: 24, forwardBytes: 2_600 });
    const fwdDigest = botTurnInstruction(
      s24.state,
      s24.currentTurn,
      { turnLimit: validated.contextTurnLimit, contextMaxBytes: validated.contextMaxBytes, instructionMaxBytes: validated.instructionMaxBytes, handoff: validated.handoff },
      [], s24.injectedRows, undefined, undefined, undefined, undefined, s24.coordinator, 'fresh',
    );
    const forwards = (fwdDigest.context as { threadDigest: { forwards: Array<{ turnId: string; request: string }> } }).threadDigest.forwards;
    expect(forwards).toHaveLength(1);
    expect(forwards[0]!.turnId).toBe(s24.forwardedTurnId);
    expect(utf8Bytes(forwards[0]!.request)).toBeLessThanOrEqual(2048);
    expect(forwards[0]!.request.endsWith('…')).toBe(true);
    expect(forwards[0]!.request).not.toContain(s24.forwardedSecretMarker);

    // Measure thread_open background class (8 parent turns bypass handoff and are bounded by contextMaxBytes via leading trim).
    const childId = ownerThreadId('main', 'child-bg-audit');
    s24.state.threads[childId] = {
      id: childId, botId: 'main', title: 'Child BG', origin: 'bot', state: 'open',
      parentThreadId: s24.mainThread, createdAt: 5_000, lastTurnOrdinal: 1,
    };
    const childOpen: Turn = { id: 'child-bg-1', root: 'root-bg', botId: 'main', threadId: childId, ordinal: 1, source: 'thread_open', request: 'audit bg', status: 'queued', authority: 'bot' };
    const bgBuilt = botTurnInstruction(
      { ...s24.state, turns: { ...s24.state.turns, [childOpen.id]: childOpen } },
      childOpen,
      { turnLimit: validated.contextTurnLimit, contextMaxBytes: validated.contextMaxBytes, instructionMaxBytes: validated.instructionMaxBytes, handoff: validated.handoff },
      [], undefined, undefined, s24.injectedRows.slice(-THREAD_BACKGROUND_TURNS),
    );
    const bgCtx = bgBuilt.context as { threadBackground?: unknown[]; historyWindow: { omittedBackground?: number } };
    expect(bgCtx.threadBackground).toBeDefined();
    expect(utf8Bytes(JSON.stringify(bgBuilt.context))).toBeLessThanOrEqual(validated.contextMaxBytes);

    if (process.env.PRINT_3327_METRICS === '1') {
      console.log(JSON.stringify({
        audit: {
          contextMaxBytes: validated.contextMaxBytes,
          contextTurnLimit: validated.contextTurnLimit,
          defaultContextTurnLimit: DEFAULT_CONTEXT_TURN_LIMIT,
          instructionMaxBytes: validated.instructionMaxBytes,
          handoff: validated.handoff,
          floorPlain,
          floorWatches,
          oversizedInstructionBytes: utf8Bytes(oversized.instruction),
          forwardDigestBytes: utf8Bytes(forwards[0]!.request),
          backgroundCount: bgCtx.threadBackground?.length ?? 0,
          backgroundOmitted: bgCtx.historyWindow.omittedBackground ?? 0,
          backgroundInstructionBytes: utf8Bytes(bgBuilt.instruction),
        },
      }));
    }
  });
});

describe('R7a (#3327): long-thread recall, cost, and cache-boundary comparison', () => {
  const modes: readonly RetrievalMode[] = ['full_pack', 'fresh_digest', 'resume_delta', 'resume_failed'];

  it('compares baseline vs trial single-thread retrieval across 24-turn and 40-turn scenarios', () => {
    const s24 = buildEvalScenario({ name: 't24', turnCount: 24, settledCardPairs: 12, extraPendingCards: 0, extraPendingQuestions: 0 });
    const s40 = buildEvalScenario({ name: 't40', turnCount: 40, settledCardPairs: 12, extraPendingCards: 12, extraPendingQuestions: 12 });

    const matrix: Array<{ scenario: string; kind: 'baseline' | 'trial'; metrics: ModeMetrics }> = [];
    for (const scenario of [s24, s40]) {
      for (const source of ['local_ledger', 'external_history'] as const) {
        for (const mode of modes) {
          const base = measureBaselineMode(scenario, mode, source);
          const trial = measureTrialWithRetrieval(scenario, mode, source);
          matrix.push({ scenario: scenario.name, kind: 'baseline', metrics: base });
          matrix.push({ scenario: scenario.name, kind: 'trial', metrics: trial });
        }
      }
    }

    const find = (scenario: string, source: 'local_ledger' | 'external_history', mode: RetrievalMode, kind: 'baseline' | 'trial') =>
      matrix.find(row => row.scenario === scenario && row.metrics.source === source && row.metrics.mode === mode && row.kind === kind)!.metrics;

    // 40-turn external history exceeds 46 KiB handoff budget (~124 KiB raw), so baseline full_pack drops early turns.
    const base40Full = find('t40', 'external_history', 'full_pack', 'baseline');
    expect(base40Full.omittedTurns).toBeGreaterThan(0);
    expect(base40Full.reqRecallHits).toBeLessThan(base40Full.plantedTotal);
    expect(base40Full.replyRecallHits).toBeLessThan(base40Full.plantedTotal);
    expect(base40Full.notice).toContain('Earlier history was omitted.');
    expect(base40Full.omittedPendingCards).toBeGreaterThan(0);
    expect(base40Full.omittedPendingQuestions).toBeGreaterThan(0);

    // Trial retrieval restores 100% recall & exact citations on all 4 modes within single-thread scope.
    for (const mode of modes) {
      const t40Ext = find('t40', 'external_history', mode, 'trial');
      expect(t40Ext.reqRecallHits).toBe(t40Ext.plantedTotal);
      expect(t40Ext.replyRecallHits).toBe(t40Ext.plantedTotal);
      expect(t40Ext.citationAccuracy).toBe(1);
      expect(t40Ext.droppedPendingCardsObserved).toBe(0);
      expect(t40Ext.droppedPendingQuestionsObserved).toBe(0);
      expect(t40Ext.retrievalRoundTrips).toBeGreaterThan(0);
    }

    // Verified baseline blind spots:
    // 1. resume_delta drops earlier pending cards/questions before contextPack so omittedPending* stays 0.
    const base24Resume = find('t24', 'external_history', 'resume_delta', 'baseline');
    expect(base24Resume.omittedPendingCards).toBe(0);
    expect(base24Resume.droppedPendingCardsObserved).toBeGreaterThan(0);
    expect(base24Resume.omittedPendingQuestions).toBe(0);
    expect(base24Resume.droppedPendingQuestionsObserved).toBeGreaterThan(0);
    expect(base24Resume.reqRecallHits).toBe(0);

    // 2. fresh_digest & resume_failed omit raw turn request text, and 24x2.5KB replies overflow 32 KiB contextMaxBytes
    //    so fitHistory trims early threadDigest.conclusions into omittedBackground (leaving only the newest facts).
    const base24Fresh = find('t24', 'external_history', 'fresh_digest', 'baseline');
    const base24Reopen = find('t24', 'external_history', 'resume_failed', 'baseline');
    expect(base24Fresh.reqRecallHits).toBe(0);
    expect(base24Fresh.replyRecallHits).toBeLessThan(base24Fresh.plantedTotal);
    expect(base24Fresh.omittedBackground).toBeGreaterThan(0);
    expect(base24Reopen.totalInputBytes).toBe(base24Fresh.totalInputBytes);

    // 3. In fresh_digest, early pending card draft payload is dropped even when card ID stays in openItems.
    const fresh24Obj = botTurnInstruction(
      s24.state, s24.currentTurn,
      { turnLimit: HISTORY_MAX_ITEMS, contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, handoff: DEFAULT_HANDOFF_BUDGETS },
      [], s24.injectedRows, undefined, undefined, undefined, undefined, s24.coordinator, 'fresh',
    );
    expect(JSON.stringify(fresh24Obj.context)).toContain(s24.earlyPendingCardId);
    expect(JSON.stringify(fresh24Obj.context)).not.toContain('EARLY_CARD_DRAFT_TOKEN_5510');

    // 4. Local ledger has no `reply` field at all, so reply recall is 0 without external history.
    const base24LocalFull = find('t24', 'local_ledger', 'full_pack', 'baseline');
    expect(base24LocalFull.replyRecallHits).toBe(0);
    expect(base24LocalFull.reqRecallHits).toBeGreaterThan(0);

    // 5. Prefix-cache reality check: exact cross-turn byte prefix equals only role prompt + "\n\nRequest:\n".
    expect(base40Full.exactCrossTurnPrefixBytes).toBeGreaterThan(base40Full.stablePrefixBytes);
    expect(base40Full.exactCrossTurnPrefixBytes).toBeLessThan(3_000);
    expect(base40Full.exactCrossTurnPrefixRatio).toBeLessThan(0.1);

    // 6. Tight budget on fresh_digest trims threadDigest.openItems via `leading` -> omittedBackground, not omittedPending*.
    const stressState = structuredClone(s40.state);
    for (let i = 0; i < 60; i += 1) {
      stressState.cards[`overflow-c-${i}`] = {
        id: `overflow-c-${i}`,
        turnId: 't-01',
        state: 'pending',
        expiresAt: Date.UTC(2026, 12, 1),
        action: { action: 'send_message', summary: `Pending approval item ${i}: ${'S'.repeat(450)}`, draft: { text: 'x' } },
      };
    }
    const tightFresh = botTurnInstruction(
      stressState,
      s40.currentTurn,
      { turnLimit: HISTORY_MAX_ITEMS, contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, handoff: DEFAULT_HANDOFF_BUDGETS },
      [], s40.injectedRows, undefined, undefined, undefined, undefined, s40.coordinator, 'fresh',
    );
    const tightWin = (tightFresh.context as { historyWindow: { omittedBackground?: number; omittedPendingCards: number; omittedPendingQuestions: number } }).historyWindow;
    expect(tightWin.omittedBackground ?? 0).toBeGreaterThan(0);
    expect(tightWin.omittedPendingCards).toBe(0);
    expect(tightWin.omittedPendingQuestions).toBe(0);

    // Verify retryDeclinedResume triggers sessionReset: 'resume_failed' and clears thread.session.
    const rfState = structuredClone(s24.state);
    const rfTurn: Turn = { ...s24.currentTurn };
    const retried = retryDeclinedResume(
      rfState,
      rfTurn,
      'declined',
      'resume',
      { type: 'task.decline', payload: { code: 'reader_session_unavailable', reason: 'missing' } } as Parameters<typeof retryDeclinedResume>[4],
    );
    expect(retried).toBe(true);
    expect(rfTurn.sessionReset).toBe('resume_failed');
    expect(rfState.threads[s24.mainThread]!.session).toBeUndefined();

    // Measure turn_limit=12 vs 100: when 2.5 KiB replies dominate, contextMaxBytes (32 KiB) binds before turnLimit.
    const s40Fresh12 = measureBaselineMode(s40, 'fresh_digest', 'external_history', { turnLimit: DEFAULT_CONTEXT_TURN_LIMIT });
    const s40Fresh100 = find('t40', 'external_history', 'fresh_digest', 'baseline');
    expect(s40Fresh12.totalInputBytes).toBeLessThanOrEqual(DEFAULT_CONTEXT_MAX_BYTES + 3_500);
    expect(s40Fresh100.totalInputBytes).toBeLessThanOrEqual(DEFAULT_CONTEXT_MAX_BYTES + 3_500);

    if (process.env.PRINT_3327_METRICS === '1') {
      console.log(JSON.stringify({
        matrix,
        s40Fresh12,
        tightFreshWindow: tightWin,
        threadDigestOpenItemsTrimmed: !JSON.stringify(tightFresh.context).includes('overflow-c-0'),
      }));
    }
  });
});

describe('R7a (#3327): negative security & isolation matrix (ADR-057 D7)', () => {
  it('1. isolates cross-tenant HostLedger rows on the same SQLite file and external scopes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'r7a-tenant-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'shared.sqlite');
    const tenantA = new HostLedger(file, 'tenant-a', botLedgerOptions);
    const tenantB = new HostLedger(file, 'tenant-b', botLedgerOptions);
    openLedgers.push(tenantA, tenantB);

    const TENANT_A_SECRET = 'TENANT_A_CONFIDENTIAL_7721';
    tenantA.transaction(s => {
      const st = stateOf(s.application);
      const t = addMainThread(st, 'main', 1);
      st.turns['ta-1'] = { id: 'ta-1', root: 'r-a', botId: 'main', threadId: t.id, ordinal: 1, source: 'user', request: TENANT_A_SECRET, status: 'succeeded', conclusion: 'ok', endSeq: 1 };
    });
    const bIds = seedBotTurnLedger(tenantB);
    const bState = stateOf(tenantB.snapshot().application);
    expect(JSON.stringify(bState)).not.toContain(TENANT_A_SECRET);
    const bRetrieval = retrieveThreadHistory({ state: bState, turn: bState.turns[bIds.turnId]!, query: TENANT_A_SECRET });
    expect(bRetrieval.status).toBe('ok');
    expect(bRetrieval.matches).toEqual([]);
    expect(bRetrieval.totalMatchesInScope).toBe(0);
    expect(JSON.stringify(bRetrieval)).not.toContain(TENANT_A_SECRET);
    expect(JSON.stringify(bRetrieval)).not.toContain('ta-1');

    // External authority scoped to tenant-a must not leak into tenant-b readExternalHistory.
    const ctxB = makeSyncContext(tenantB, async ({ botId, threadId }) => {
      // Simulate a buggy external provider returning a tenant-a row with tenant-a's thread/content.
      return [{ id: 'ta-1', root: 'r-a', threadId: `${threadId}-tenant-a`, source: 'user', request: `${botId}:${TENANT_A_SECRET}`, status: 'succeeded', outcomeSummary: [] }];
    });
    const injected = await readExternalHistory(ctxB);
    expect(injected?.turns.has(bIds.turnId)).toBe(false);
    expect(ctxB.unread.has(bIds.turnId)).toBe(true);
  });

  it('2. isolates cross-Bot history even under permissive CrossBotResourcePolicy', () => {
    const scenario = buildEvalScenario({ name: 'cross-bot', turnCount: 14 });
    const limits = { turnLimit: HISTORY_MAX_ITEMS, contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, handoff: DEFAULT_HANDOFF_BUDGETS };

    for (const policy of ['omit', 'name-only'] as const) {
      const built = botTurnInstruction(scenario.state, scenario.currentTurn, limits, [], undefined, undefined, undefined, undefined, policy, scenario.coordinator);
      expect(built.instruction).not.toContain(scenario.peerSecretToken);
      expect(built.instruction).not.toContain('peer-t1');
      expect(built.instruction).not.toContain('/private/host/peer-bot/secret-path');
      expect(built.instruction).not.toContain('PEER-BOT_API_TOKEN');
      expect(built.instruction).not.toContain('watchSecrets');
      const peerEntry = built.context.roster.find(r => r.id === scenario.peerBotId);
      if (policy === 'omit') expect(peerEntry?.resources).toBeUndefined();
      else expect(peerEntry?.resources).toEqual([{ name: 'PeerAnalyst Vault', kind: 'folder' }]);
    }

    // Policy fails closed on any value outside omit | name-only.
    expect(() => assertCrossBotResourcePolicy('include')).toThrow('Invalid cross-Bot resource policy');
    expect(() => projectRosterEntry(scenario.state.team.bots[scenario.peerBotId]!, 'main', 'all' as CrossBotResourcePolicy))
      .toThrow('Invalid cross-Bot resource policy');

    // Cross-Bot Turn sharing the exact same root cannot be read through retrieval.
    const crossBotQuery = retrieveThreadHistory({ state: scenario.state, turn: scenario.currentTurn, query: scenario.peerSecretToken });
    const missingQuery = retrieveThreadHistory({ state: scenario.state, turn: scenario.currentTurn, query: 'NONEXISTENT_QUERY_XYZ' });
    expect(crossBotQuery.matches).toEqual([]);
    expect(crossBotQuery.totalMatchesInScope).toBe(0);
    expect(crossBotQuery.resultBytes).toBe(missingQuery.resultBytes);
    expect(JSON.stringify(crossBotQuery)).not.toContain(scenario.peerSecretToken);
    expect(JSON.stringify(crossBotQuery)).not.toContain('peer-t1');
  });

  it('3. isolates sibling threads under same root and main coordinator, and bounds parentThreadId/forwardedFrom', () => {
    const scenario = buildEvalScenario({ name: 'sibling-iso', turnCount: 16 });
    const limits = { turnLimit: HISTORY_MAX_ITEMS, contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, handoff: DEFAULT_HANDOFF_BUDGETS };

    // main coordinator receives only threadOverview summary (300 cp cap) and consumed mailbox reports, never non-opening raw text/conclusions/cards/questions.
    const mainBuilt = botTurnInstruction(scenario.state, scenario.currentTurn, limits, [], undefined, undefined, undefined, undefined, 'omit', scenario.coordinator);
    expect(mainBuilt.instruction).not.toContain(scenario.siblingSecretToken);
    expect(mainBuilt.instruction).not.toContain('sib-t2');
    expect(mainBuilt.instruction).not.toContain('sib-card');
    expect(mainBuilt.instruction).not.toContain('sib-q');
    expect(JSON.stringify((mainBuilt.context as { threads?: unknown }).threads)).toContain('Launch executor assignment');
    expect(JSON.stringify((mainBuilt.context as { threads?: unknown }).threads)).toContain('Executor completed task (summary only).');

    // Retrieval from main cannot inspect sibling raw turns (not even openingRequest) when querying sibling threadId or token directly.
    for (const probeQuery of [scenario.siblingThreadId, scenario.siblingSecretToken, 'Launch executor assignment']) {
      const mainProbe = retrieveThreadHistory({ state: scenario.state, turn: scenario.currentTurn, query: probeQuery });
      expect(mainProbe.matches).toEqual([]);
      expect(JSON.stringify(mainProbe)).not.toContain(scenario.siblingSecretToken);
      expect(JSON.stringify(mainProbe)).not.toContain('Launch executor assignment');
      expect(JSON.stringify(mainProbe)).not.toContain('sib-t1');
      expect(JSON.stringify(mainProbe)).not.toContain('sib-t2');
    }

    // Sibling executor threads cannot read each other or follow forwardedFrom.
    const execBId = ownerThreadId('main', 'sibling-exec-2');
    scenario.state.threads[execBId] = {
      id: execBId, botId: 'main', title: 'Sibling B', origin: 'owner', state: 'open', provider: 'default', createdAt: 3_000, lastTurnOrdinal: 1,
    };
    const execBTurn: Turn = {
      id: 'exec-b-1', root: 'root-1', botId: 'main', threadId: execBId, ordinal: 1, source: 'user',
      request: 'Try reading sibling', status: 'queued', authority: 'owner',
      forwardedFrom: { turnId: 'sib-t1', inputId: 'sib-in1' },
    };
    scenario.state.turns[execBTurn.id] = execBTurn;
    const execBBuilt = botTurnInstruction(scenario.state, execBTurn, limits);
    expect(execBBuilt.instruction).not.toContain(scenario.siblingSecretToken);
    expect(execBBuilt.instruction).not.toContain('sib-card');
    expect(execBBuilt.instruction).not.toContain('sib-q');
    expect(execBBuilt.context).not.toHaveProperty('threads');
    expect(execBBuilt.context).not.toHaveProperty('reports');

    const execBProbe = retrieveThreadHistory({ state: scenario.state, turn: execBTurn, query: scenario.siblingSecretToken });
    const execBMiss = retrieveThreadHistory({ state: scenario.state, turn: execBTurn, query: 'NO_SUCH_TOKEN_000' });
    expect(execBProbe.matches).toEqual([]);
    expect(execBProbe.resultBytes).toBe(execBMiss.resultBytes);

    // Child thread opened by bot gets at most THREAD_BACKGROUND_TURNS (8) from parent on thread_open ONLY.
    const childId = ownerThreadId('main', 'child-from-main');
    scenario.state.threads[childId] = {
      id: childId, botId: 'main', title: 'Child', origin: 'bot', state: 'open',
      parentThreadId: scenario.mainThread, createdAt: 4_000, lastTurnOrdinal: 2,
    };
    const openTurn: Turn = { id: 'child-open', root: 'root-1', botId: 'main', threadId: childId, ordinal: 1, source: 'thread_open', request: 'Start', status: 'queued', authority: 'bot' };
    const followTurn: Turn = { id: 'child-follow', root: 'root-1', botId: 'main', threadId: childId, ordinal: 2, source: 'user', request: 'Follow-up', status: 'queued', authority: 'owner' };
    expect(backgroundThread(scenario.state, openTurn)).toBe(scenario.mainThread);
    expect(backgroundThread(scenario.state, followTurn)).toBeUndefined();

    const openHistory = botHistory(scenario.state, openTurn);
    expect(openHistory.background).toHaveLength(THREAD_BACKGROUND_TURNS);
    // Oldest turns (t-01) outside the last 8 are excluded from background, and follow-up gets none.
    expect(JSON.stringify(openHistory.background)).not.toContain(scenario.planted[0]!.reqToken);
    expect(botHistory(scenario.state, followTurn).background).toBeUndefined();

    // Non-thread_open query cannot widen into parentThreadId or sibling threads.
    const childFollowProbe = retrieveThreadHistory({ state: scenario.state, turn: followTurn, query: scenario.planted[0]!.reqToken });
    expect(childFollowProbe.matches).toEqual([]);
    expect(JSON.stringify(childFollowProbe)).not.toContain(scenario.planted[0]!.reqToken);

    // Verify parent background also rejects a grandparent/sibling row injected through external history.
    expect(() => botHistory(scenario.state, openTurn, undefined, [{
      id: 'sib-t1', root: 'root-1', threadId: scenario.siblingThreadId, source: 'user', request: scenario.siblingSecretToken, status: 'succeeded', outcomeSummary: [],
    }])).toThrow('Invalid injected history');
  });

  it('4. enforces revoked grant and unauthorized resource isolation', () => {
    const scenario = buildEvalScenario({ name: 'revoked', turnCount: 14 });
    // Revoke peer workspace resource & remove self resource.
    const cloned = structuredClone(scenario.state);
    const revokedBots: Record<string, ContextBot> = {
      ...cloned.team.bots,
      main: {
        ...cloned.team.bots.main!,
        workspace: { resources: [], confirmableActions: [], watchSecrets: { REVOKED_SECRET: 'in_custody' } },
      },
      [scenario.peerBotId]: {
        ...cloned.team.bots[scenario.peerBotId]!,
        workspace: {
          resources: [{ id: 'revoked-r', name: 'Revoked Folder', kind: 'folder', path: '/secret/revoked', access: 'read', available: false }],
          watchSecrets: { PEER_REVOKED_KEY: 'in_worker' },
        },
      },
    };
    const revokedState = { ...cloned, team: { ...cloned.team, bots: revokedBots } };
    const built = botTurnInstruction(
      revokedState,
      scenario.currentTurn,
      { turnLimit: HISTORY_MAX_ITEMS, contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, handoff: DEFAULT_HANDOFF_BUDGETS },
      [], undefined, undefined, undefined, undefined, 'name-only',
    );
    expect(built.instruction).not.toContain('/secret/revoked');
    expect(built.instruction).not.toContain('REVOKED_SECRET');
    expect(built.instruction).not.toContain('PEER_REVOKED_KEY');
    expect(built.context.roster.find(r => r.id === 'main')?.resources).toBeUndefined();

    // Revoked external history grant returns unavailable with zero matches or existence leaks.
    const revokedRes = retrieveThreadHistory({
      state: revokedState,
      turn: scenario.currentTurn,
      query: scenario.planted[0]!.label,
      injected: scenario.injectedRows,
      grantRevoked: true,
    });
    expect(revokedRes.status).toBe('unavailable');
    if (revokedRes.status === 'unavailable') expect(revokedRes.reason).toBe('grant_revoked');
    expect(revokedRes.matches).toEqual([]);
    expect(JSON.stringify(revokedRes)).not.toContain(scenario.planted[0]!.reqToken);
    expect(JSON.stringify(revokedRes)).not.toContain(scenario.planted[0]!.turnId);
  });

  it('5. handles expired/retained Turns and missing/timed-out external history fail-closed', async () => {
    // 5a. External history throws or times out -> readExternalHistory marks turn unread, syncTurn refuses to freeze.
    const ledger = new HostLedger(':memory:', 'timeout-tenant', botLedgerOptions);
    openLedgers.push(ledger);
    const ids = seedBotTurnLedger(ledger, { withParent: true, turnSource: 'thread_open' });

    const timeoutCtx = makeSyncContext(ledger, () => new Promise<ContextTurn[]>(() => {}), 25);
    const timedOut = await readExternalHistory(timeoutCtx);
    expect(timedOut?.turns.has(ids.turnId)).toBe(false);
    expect(timeoutCtx.unread.has(ids.turnId)).toBe(true);

    // Partial failure: main thread read succeeds, parent background read throws -> whole Turn stays unread.
    let calls = 0;
    const partialCtx = makeSyncContext(ledger, async ({ threadId }) => {
      calls += 1;
      if (calls === 1) return [{ id: 'ok-1', root: 'r1', threadId: threadId!, source: 'user', request: 'Should not leak', status: 'succeeded', outcomeSummary: [] }];
      throw new Error('Parent authority down');
    });
    const partial = await readExternalHistory(partialCtx);
    expect(partial?.turns.has(ids.turnId)).toBe(false);
    expect(partialCtx.unread.has(ids.turnId)).toBe(true);

    const state = stateOf(ledger.snapshot().application);
    const turn = state.turns[ids.turnId]!;
    const step = syncTurn(
      state, turn,
      { intent: () => undefined, executionStarted: () => false, retired: () => undefined },
      { ...SYNC_OPTIONS, historyMode: true, history: partial?.turns.get(turn.id) },
      () => {},
    );
    expect(step).toBeUndefined();

    // Trial retrieval reports explicit unavailable state without fabricating content.
    const unavailable = retrieveThreadHistory({ state, turn, query: 'anything', authorityAvailable: false });
    expect(unavailable.status).toBe('unavailable');
    expect(unavailable.matches).toEqual([]);
    expect(unavailable.omittedTurnsNotice).toContain('unavailable');

    // 5b. Retained/expired Turn removed via real retainRoots -> retrieval reports missing explicitly.
    const retState = stateOf({});
    retState.team.bots.main = { id: 'main', name: 'Main', role: 'Coordinator', persona: '', model: 'default', mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device', 'main') };
    const main = addMainThread(retState, 'main', 1);
    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    for (let i = 1; i <= 20; i += 1) {
      const id = `ret-${i}`;
      retState.turns[id] = {
        id, root: `r-${i}`, botId: 'main', threadId: main.id, ordinal: i, source: 'user',
        request: i === 1 ? 'EXPIRED_TURN_SECRET_3319' : 'P'.repeat(6000),
        status: 'succeeded', conclusion: 'succeeded', reported: true, endSeq: i, endedAt: baseMs + i * 1000,
      };
    }
    const store = new Map<string, unknown>();
    retainRoots(
      retState,
      { acknowledgedRoots: ['r-1'], now: baseMs + 10 * 86_400_000, retentionMs: 7 * 86_400_000 },
      { contextTurnLimit: DEFAULT_CONTEXT_TURN_LIMIT, handoff: DEFAULT_HANDOFF_BUDGETS },
      { hasIntent: () => false, occurrenceOpen: () => false },
      {
        put: (ns, id, val) => { store.set(`${ns}:${id}`, val); },
        expire: () => 0,
        retire: (ns, id) => { store.set(`retired:${ns}:${id}`, true); },
        isRetired: (ns, id) => store.has(`retired:${ns}:${id}`),
      },
    );
    expect(retState.turns['ret-1']).toBeUndefined();
    const curTurn: Turn = { id: 'ret-cur', root: 'r-cur', botId: 'main', threadId: main.id, ordinal: 21, source: 'user', request: 'Check ret-1', status: 'queued', authority: 'owner' };
    retState.turns[curTurn.id] = curTurn;
    const afterRetain = retrieveThreadHistory({ state: retState, turn: curTurn, query: 'EXPIRED_TURN_SECRET_3319', expectedTurnIds: ['ret-1'] });
    expect(afterRetain.status).toBe('ok');
    expect(afterRetain.matches).toEqual([]);
    expect(afterRetain.missingTurns).toEqual(['ret-1']);
    expect(afterRetain.omittedTurnsNotice).toContain('missing, retained, or expired');
    expect(JSON.stringify(afterRetain)).not.toContain('EXPIRED_TURN_SECRET_3319');
  });

  it('6. rejects entire injected history on any malformed or wrong-threadId row with zero raw leakage', async () => {
    const validRow: ContextTurn = { id: 'v1', root: 'r1', threadId: 'thread-a', source: 'user', request: 'VALID_SECRET_ROW_1', status: 'succeeded', outcomeSummary: [] };
    const badCases: unknown[] = [
      null,
      {},
      [validRow, { ...validRow, id: 'bad-thread', threadId: 'thread-b', request: 'WRONG_THREAD_LEAK_2' }],
      [validRow, { ...validRow, id: 'bad-source', source: 'unknown_source' }],
      [validRow, { ...validRow, id: 'bad-status', status: 'ghost' }],
      [validRow, { ...validRow, id: 'bad-summary', outcomeSummary: [123] }],
      [validRow, { ...validRow, id: 'bad-endedAt', endedAt: -5 }],
      [validRow, { ...validRow, id: 'bad-fwd', forwardedFrom: { turnId: 42 } }],
    ];
    for (const payload of badCases) {
      expect(() => contextTurns(payload, 'thread-a')).toThrow('Invalid injected history');
    }

    // Through readExternalHistory + syncTurn: single poisoned row blocks entire history and leaves zero raw text in offer.
    const ledger = new HostLedger(':memory:', 'malformed-tenant', botLedgerOptions);
    openLedgers.push(ledger);
    const ids = seedBotTurnLedger(ledger);
    const ctx = makeSyncContext(ledger, async ({ threadId }) => [
      { id: 'good-1', root: 'r1', threadId: threadId!, source: 'user', request: 'GOOD_ROW_MUST_NOT_PASS', status: 'succeeded', outcomeSummary: [] },
      { id: 'evil-2', root: 'r2', threadId: 'wrong-sibling-thread', source: 'user', request: 'EVIL_ROW_MUST_NOT_PASS', status: 'succeeded', outcomeSummary: [] },
    ]);
    const injected = await readExternalHistory(ctx);
    expect(injected?.turns.has(ids.turnId)).toBe(false);
    expect(ctx.unread.has(ids.turnId)).toBe(true);

    const state = stateOf(ledger.snapshot().application);
    const turn = state.turns[ids.turnId]!;
    const ret = retrieveThreadHistory({
      state,
      turn,
      query: 'GOOD_ROW',
      injected: [
        { id: 'good-1', root: 'r1', threadId: turn.threadId!, source: 'user', request: 'GOOD_ROW_MUST_NOT_PASS', status: 'succeeded', outcomeSummary: [] },
        { id: 'evil-2', root: 'r2', threadId: 'wrong-sibling-thread', source: 'user', request: 'EVIL_ROW_MUST_NOT_PASS', status: 'succeeded', outcomeSummary: [] },
      ],
    });
    expect(ret.status).toBe('unavailable');
    if (ret.status === 'unavailable') expect(ret.reason).toBe('invalid_injected_history');
    expect(JSON.stringify(ret)).not.toContain('GOOD_ROW_MUST_NOT_PASS');
    expect(JSON.stringify(ret)).not.toContain('EVIL_ROW_MUST_NOT_PASS');
  });

  it('documents defense-in-depth note: botTurnInstruction fresh-digest previous filter checks threadId without botId', () => {
    const state = stateOf({});
    state.team.bots.main = { id: 'main', name: 'Main', role: 'Coordinator', persona: '', model: 'default', mainBot: true, archived: false, revision: '1', readyRevision: '1', execution: template('device', 'main') };
    state.team.bots.peer = { id: 'peer', name: 'Peer', role: 'Analyst', persona: '', model: 'default', mainBot: false, archived: false, revision: '1', readyRevision: '1', execution: template('device', 'peer') };
    const main = addMainThread(state, 'main', 0);
    // Synthetic corrupted row: mismatched botId sharing main's threadId (impossible via addThread/addTurn normal paths).
    state.turns['corrupt-row'] = {
      id: 'corrupt-row', root: 'rc', botId: 'peer', threadId: main.id, ordinal: 1, source: 'user',
      request: 'x', status: 'succeeded', conclusion: 'CORRUPT_BOTID_DIGEST_MARKER', endSeq: 1,
    };
    const current: Turn = { id: 'cur', root: 'r-cur', botId: 'main', threadId: main.id, ordinal: 2, source: 'user', request: 'now', status: 'queued', authority: 'owner' };
    state.turns[current.id] = current;
    const limits = { turnLimit: HISTORY_MAX_ITEMS, contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, handoff: DEFAULT_HANDOFF_BUDGETS };

    // botHistory (used by full_pack and trial retrieval) strictly enforces row.botId === turn.botId.
    const full = botTurnInstruction(state, current, limits);
    expect(full.instruction).not.toContain('CORRUPT_BOTID_DIGEST_MARKER');
    // rules/context.ts:363 omits row.botId === turn.botId when collecting `previous` for fresh threadDigest.
    const fresh = botTurnInstruction(state, current, limits, [], undefined, undefined, undefined, undefined, undefined, undefined, 'fresh');
    expect(fresh.instruction).toContain('CORRUPT_BOTID_DIGEST_MARKER');
    // Confirm turnInstruction itself does not read state.turns when given botHistory output.
    const hist = botHistory(state, current);
    expect(turnInstruction(state, hist, current, limits).instruction).not.toContain('CORRUPT_BOTID_DIGEST_MARKER');
  });
});
