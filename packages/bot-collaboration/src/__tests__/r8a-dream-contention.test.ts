import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAgentMemoryHome } from '../../../device/src/daemon/agent-memory-home-check.js';
import { MOST_RESIDENT_BYTES } from '@byok-sdk/wire';
import { validateAgentMemoryPath } from '@byok-sdk/wire/agent-memory';
import { type ExecutionTemplate, type Routine, occurrenceIntentKey } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { botLedgerOptions } from '../compaction';
import { seedCollaboration } from '../commit-vectors.test-support';
import {
  DEFAULT_DREAM_MAX_DURATION_MS,
  dreamHolds,
  dreamPolicy,
  dreamYield,
  reconcileDreamRoutines,
  syncDreams,
} from '../dream';
import { BotCollaboration, type BotOptions } from '../host';
import { template } from '../k4-fixtures.test-support';
import { stateOf } from '../model';
import { testProviderOptions } from '../provider-options.test-support';
import { BOT_DREAM } from '../routines';
import { deliverRoutine, seedRoutine } from '../routines.test-support';
import { DEFAULT_INSTRUCTION_MAX_BYTES } from '../rules/context';
import { isAutonomous } from '../rules/priority';
import { OFFER_WAIT_MS } from '../rules/sync';
import { TURN_SOURCES, type TurnSource } from '../rules/turn';

const ZONE = 'Asia/Hong_Kong';
const TENANT_A = 'tenant-r8a';
const WINDOW_START = Date.UTC(2026, 11, 1, 3);
const WINDOW_END = WINDOW_START + 1000;

let fixture: TestHost | undefined;
let bot: BotCollaboration | undefined;
let clock = 0;

afterEach(async () => {
  vi.restoreAllMocks();
  await bot?.close();
  await fixture?.close();
  bot = undefined;
  fixture = undefined;
  clock = 0;
});

async function open(rest: Partial<BotOptions> = {}): Promise<BotCollaboration> {
  fixture ??= await openHost({
    externalCore: true,
    ledgerOptions: botLedgerOptions,
    consume: (wake, signal) => bot!.consume(wake, signal),
  });
  clock ||= Date.now();
  bot = new BotCollaboration(fixture.server, fixture.ledger, {
    ...testProviderOptions(),
    botId: 'main',
    execution: template(fixture.deviceId),
    connector: { start: () => {} },
    now: () => clock,
    dreaming: { timeZone: ZONE },
    ...rest,
  });
  await bot.recover();
  return bot;
}

const dreamRoutines = () =>
  Object.values(bot!.ledger.snapshot().routines).filter(
    row => row.definition.hostOccurrence?.type === BOT_DREAM && row.lifecycle !== 'completed',
  );
const onlyDreamRoutine = (): Routine => {
  const [routine, ...rest] = dreamRoutines();
  expect(rest).toEqual([]);
  return routine!;
};
const dreamRecord = (botId = 'main') => bot!.snapshot().dreams?.bots[botId];
const latestOccurrenceKey = (routine: Routine) =>
  Object.values(bot!.ledger.snapshot().occurrences)
    .filter(row => row.routineId === routine.definition.id)
    .at(-1)!.key;

async function triggerDreamDue(): Promise<string> {
  const routine = onlyDreamRoutine();
  clock = routine.next!.availableAt;
  await deliverRoutine(bot!, routine.definition.id, clock);
  return occurrenceIntentKey(latestOccurrenceKey(routine));
}

async function waitForClaim(key: string) {
  try {
    await vi.waitFor(
      async () => {
        await bot!.drain();
        const intent = bot!.core.intent(key);
        expect(intent).toBeDefined();
        expect(fixture!.ledger.snapshot().executions[intent!.taskId]?.started).toBe(true);
        expect(fixture!.adapter.sessions.has(intent!.taskId)).toBe(true);
      },
      { timeout: 5000 },
    );
  } catch (error) {
    const intent = bot!.core.intent(key);
    const exec = intent ? fixture!.ledger.snapshot().executions[intent.taskId] : undefined;
    const diag = {
      key,
      clock,
      phase: intent?.phase,
      attempts: intent?.attempts,
      notBefore: intent?.notBefore,
      waitUntil: intent?.waitUntil,
      conclusion: intent?.conclusion,
      submission: exec?.submission,
      started: exec?.started,
      terminal: exec?.terminal?.envelope.type,
      terminalPayload: exec?.terminal?.envelope.payload,
      hasSession: intent ? fixture!.adapter.sessions.has(intent.taskId) : false,
      activeAttempts: fixture!.daemon.status().agentHomeExecution.activeAttempts,
    };
    throw new Error(`waitForClaim failed: ${JSON.stringify(diag)}`, { cause: error });
  }
  const taskId = bot!.core.intent(key)!.taskId;
  return { taskId, session: fixture!.adapter.sessions.get(taskId)! };
}

async function waitForHomeIdle() {
  if (!fixture || fixture.daemon.status().lifecycle.phase !== 'running') return;
  await vi.waitFor(
    () => {
      expect(fixture!.daemon.status().activeTaskCount).toBe(0);
      expect(fixture!.daemon.status().agentHomeExecution.activeAttempts).toBe(0);
    },
    { timeout: 5000, interval: 10 },
  );
}

async function finishSession(key: string, document: unknown = {}, { waitIdle = true }: { waitIdle?: boolean } = {}) {
  const { session } = await waitForClaim(key);
  await session.finish(document);
  await vi.waitFor(
    async () => {
      await bot!.drain();
      expect(bot!.core.intent(key)?.conclusion).toBeDefined();
    },
    { timeout: 5000 },
  );
  // Wait for Session.close() and writer-lease release when no successor writer is already queued in K4.
  await vi.waitFor(() => expect(session.closed).toBe(true), { timeout: 5000, interval: 10 });
  if (waitIdle) await waitForHomeIdle();
}

async function completedTurn(text: string): Promise<string> {
  const turn = await bot!.input(text, text, { threadId: bot!.mainThreadId() });
  await finishSession(turn, {});
  await vi.waitFor(
    async () => {
      await bot!.drain();
      expect(bot!.snapshot().turns[turn]?.status).toBe('succeeded');
    },
    { timeout: 5000 },
  );
  return turn;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

interface SimProfile {
  readonly label: string;
  readonly slot: '03:00' | '14:00';
  readonly turnsPerHour: number;
  readonly claimWindowMs: number;
  readonly dreamDurationMs: number;
  readonly maxDurationMs: number;
  readonly days: number;
}

function simulateDreamContention(profile: SimProfile, seed: number) {
  const rng = createMulberry32(seed);
  const lambdaPerMs = profile.turnsPerHour / 3_600_000;
  const sampleExpMs = () => {
    const u = Math.max(rng(), 1e-12);
    return -Math.log(u) / lambdaPerMs;
  };

  let unclaimedYields = 0;
  let claimedRuns = 0;
  let claimedContendedDays = 0;
  let totalForegroundTurnsInWindow = 0;
  let contendedForegroundTurns = 0;
  const allWaitsMs: number[] = [];
  const contendedWaitsMs: number[] = [];

  for (let day = 0; day < profile.days; day += 1) {
    const windowMs = profile.claimWindowMs + profile.dreamDurationMs;
    const arrivals: number[] = [];
    let t = sampleExpMs();
    while (t < windowMs) {
      arrivals.push(t);
      t += sampleExpMs();
    }
    const first = arrivals[0];
    if (first !== undefined && first < profile.claimWindowMs) {
      unclaimedYields += 1;
      allWaitsMs.push(0);
      totalForegroundTurnsInWindow += 1;
      continue;
    }
    claimedRuns += 1;
    let dayContended = false;
    const dreamEnd = profile.claimWindowMs + profile.dreamDurationMs;
    for (const arrival of arrivals) {
      if (arrival >= profile.claimWindowMs && arrival < dreamEnd) {
        const waitMs = Math.min(profile.maxDurationMs, dreamEnd - arrival);
        allWaitsMs.push(waitMs);
        contendedWaitsMs.push(waitMs);
        totalForegroundTurnsInWindow += 1;
        contendedForegroundTurns += 1;
        dayContended = true;
      }
    }
    if (dayContended) claimedContendedDays += 1;
  }

  allWaitsMs.sort((a, b) => a - b);
  contendedWaitsMs.sort((a, b) => a - b);
  return {
    label: profile.label,
    slot: profile.slot,
    turnsPerHour: profile.turnsPerHour,
    claimWindowMs: profile.claimWindowMs,
    dreamDurationMs: profile.dreamDurationMs,
    maxDurationMs: profile.maxDurationMs,
    days: profile.days,
    unclaimedYields,
    unclaimedYieldRate: Number((unclaimedYields / profile.days).toFixed(4)),
    claimedRuns,
    claimedContendedDays,
    claimedContentionRate: Number((claimedContendedDays / Math.max(1, claimedRuns)).toFixed(4)),
    totalForegroundTurnsInWindow,
    contendedForegroundTurns,
    contendedWaitMs: {
      p50: Math.round(percentile(contendedWaitsMs, 50)),
      p95: Math.round(percentile(contendedWaitsMs, 95)),
      p99: Math.round(percentile(contendedWaitsMs, 99)),
      max: Math.round(contendedWaitsMs.at(-1) ?? 0),
    },
    windowAllWaitMs: {
      p50: Math.round(percentile(allWaitsMs, 50)),
      p95: Math.round(percentile(allWaitsMs, 95)),
      p99: Math.round(percentile(allWaitsMs, 99)),
      max: Math.round(allWaitsMs.at(-1) ?? 0),
    },
    unclaimedWriterWaitMs: 0,
  };
}

/** Deterministic rebuild of notes/index.md purely from live on-disk markdown files under notes/. */
async function rebuildNoteIndexFromDisk(botHome: string): Promise<string[]> {
  const notesRoot = path.join(botHome, 'notes');
  const discovered: string[] = [];

  async function walk(dir: string, relDir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile() && entry.name.endsWith('.md') && rel !== 'notes/index.md') {
        discovered.push(validateAgentMemoryPath(rel));
      }
    }
  }

  await walk(notesRoot, 'notes');
  // ASCII code-unit order matches captureAgentMemoryHomeSnapshot in packages/client/src/daemon/agent-memory.ts.
  discovered.sort();

  const lines = ['# Notes Index', ''];
  for (const rel of discovered) {
    const text = await fs.readFile(path.join(botHome, rel), 'utf8');
    const summary = text
      .split(/\r?\n/u)
      .map(line => line.trim())
      .find(line => line.length > 0)
      ?.replace(/^#+\s*/u, '') ?? rel;
    lines.push(`- [${rel}](${rel.slice('notes/'.length)}): ${summary}`);
  }
  const content = `${lines.join('\n')}\n`;
  const tmpPath = path.join(notesRoot, '.index.md.rebuild.tmp');
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, path.join(notesRoot, 'index.md'));
  return discovered;
}

function seedOfflineDream(maxDurationMs?: number) {
  const ledger = new HostLedger(':memory:', TENANT_A);
  const models: Record<string, ExecutionTemplate> = { default: template('device') };
  const policy = dreamPolicy({ timeZone: ZONE, ...(maxDurationMs === undefined ? {} : { maxDurationMs }) })!;
  const key = hash('dream-key');
  const intentKey = occurrenceIntentKey(key);
  ledger.transaction(s => {
    const state = stateOf(s.application);
    seedCollaboration(state);
    state.turns.t1!.status = 'succeeded';
    reconcileDreamRoutines(s, policy, models, WINDOW_START);
    const routine = Object.values(s.routines)[0]!;
    s.occurrences[key] = {
      key,
      routineId: routine.definition.id,
      definitionVersion: 1,
      trigger: { kind: 'scheduled', plannedAt: WINDOW_END },
      wakeKey: 'wake',
      recordedAt: WINDOW_END,
      nextAt: null,
      hook: {},
      attempts: 0,
    };
    state.dreams!.open[key] = { botId: 'main', windowEnd: WINDOW_END };
    syncDreams(s, {
      tenant: TENANT_A,
      policy,
      models,
      instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES,
      now: WINDOW_END,
      refused: () => false,
      historyMode: false,
    });
  });
  return { ledger, key, intentKey };
}

describe('R8a Dream wait/yield and R8b file-authoritative rebuild (#3349)', () => {
  it('applies dreamYield strictly to non-autonomous queued/processing Turns and enforces dreamPolicy/dreamHolds bounds', () => {
    expect(dreamPolicy({ timeZone: ZONE })!.maxDurationMs).toBe(DEFAULT_DREAM_MAX_DURATION_MS);
    expect(DEFAULT_DREAM_MAX_DURATION_MS).toBe(900_000);
    expect(dreamPolicy({ timeZone: ZONE, maxDurationMs: 60_000 })!.maxDurationMs).toBe(60_000);
    expect(() => dreamPolicy({ timeZone: ZONE, maxDurationMs: 0 })).toThrow('dreaming: maxDurationMs must be positive');
    expect(() => dreamPolicy({ timeZone: ZONE, maxDurationMs: -1 })).toThrow('Time must be a nonnegative safe integer');

    const { ledger, key, intentKey } = seedOfflineDream(120_000);
    try {
      const queuedState = ledger.snapshot();
      expect(queuedState.intents[hash(intentKey)]?.phase).toBe('queued');
      expect(dreamHolds(queuedState).size).toBe(0);

      for (const source of TURN_SOURCES as readonly TurnSource[]) {
        for (const status of ['queued', 'processing', 'succeeded', 'delivered', 'failed', 'blocked'] as const) {
          const state = structuredClone(stateOf(queuedState.application));
          state.turns.probe = {
            ...state.turns.t1!,
            id: 'probe',
            botId: 'main',
            source,
            status,
          };
          const expected = !isAutonomous({ source }) && (status === 'queued' || status === 'processing')
            ? 'user_input'
            : undefined;
          expect(dreamYield(state, intentKey), `${source}/${status}`).toBe(expected);
        }
      }

      const otherBotState = structuredClone(stateOf(queuedState.application));
      otherBotState.turns.other = { ...otherBotState.turns.t1!, id: 'other', botId: 'other', source: 'user', status: 'queued' };
      expect(dreamYield(otherBotState, intentKey)).toBeUndefined();
      expect(dreamYield(otherBotState, 'not-a-dream')).toBeUndefined();
      expect(dreamYield(otherBotState, 'occurrence:not-sha256')).toBeUndefined();

      ledger.transaction(s => {
        s.intents[hash(intentKey)]!.phase = 'inflight';
      });
      expect(dreamHolds(ledger.snapshot()).get('main')).toBe(120_000);

      ledger.transaction(s => {
        s.intents[hash(intentKey)]!.conclusion = 'succeeded';
        delete stateOf(s.application).dreams!.open[key];
      });
      expect(dreamHolds(ledger.snapshot()).size).toBe(0);
    } finally {
      ledger.close();
    }
  });

  it('does not cancel an unclaimed dream for an autonomous routine Turn', async () => {
    await open();
    await completedTurn('prior-fact');
    await fixture!.offline();
    const dreamKey = await triggerDreamDue();
    const dreamTaskId = bot!.core.intent(dreamKey)!.taskId;
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(fixture!.ledger.snapshot().executions[dreamTaskId]?.submission).toBe('delivered');
      },
      { timeout: 5000 },
    );

    const cancelSpy = vi.spyOn(fixture!.server.tasks, 'cancel');
    // Schedule at 03:15 so it lands inside the dream's 1-hour DREAM_WAIT_MS window (03:00..04:00).
    const routineId = await seedRoutine(bot!, 'auto-routine', 'Routine sweep', { minute: 15, hour: 3, tz: ZONE });
    clock = bot!.ledger.snapshot().routines[hash(routineId)]!.next!.availableAt;
    await deliverRoutine(bot!, routineId, clock);
    await bot!.drain();

    const routineTurn = Object.values(bot!.snapshot().turns).find(turn => turn.source === 'routine')!;
    expect(routineTurn).toBeDefined();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(bot!.core.intent(dreamKey)?.conclusion).toBeUndefined();
    expect(dreamRecord()?.userInputCancels).toBeUndefined();

    await fixture!.online();
    await finishSession(dreamKey, undefined, { waitIdle: false });
    expect(dreamRecord()?.last).toMatchObject({ outcome: 'succeeded' });
    expect(dreamRecord()?.userInputCancels).toBeUndefined();
  });

  it('cancels consecutive unclaimed dreams on user input, preserves throughTurn/window, and measures deadline hold vs writer wait', async () => {
    await open({ dreaming: { timeZone: ZONE, maxDurationMs: 60_000 } });
    const firstTurn = await completedTurn('First memory fact');
    const since = dreamRecord()!.since;

    const cancelCalls: Array<{ taskId: string; reason: string | undefined; options: unknown }> = [];
    const origCancel = fixture!.server.tasks.cancel.bind(fixture!.server.tasks);
    vi.spyOn(fixture!.server.tasks, 'cancel').mockImplementation(async (taskId, reason, options) => {
      cancelCalls.push({ taskId, reason, options });
      return origCancel(taskId, reason, options);
    });

    await fixture!.offline();
    const dream1Key = await triggerDreamDue();
    const dream1TaskId = bot!.core.intent(dream1Key)!.taskId;
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(fixture!.ledger.snapshot().executions[dream1TaskId]?.submission).toBe('delivered');
      },
      { timeout: 5000 },
    );

    const t0 = performance.now();
    const user2 = await bot!.input('urgent-1', 'Urgent fact one', { threadId: bot!.mainThreadId() });
    const user2HoldMs = bot!.core.intent(user2)!.waitUntil - clock - OFFER_WAIT_MS;
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(dreamRecord()?.last).toMatchObject({ outcome: 'cancelled', reason: 'user_input' });
      },
      { timeout: 5000 },
    );
    const yieldLatencyMs = Number((performance.now() - t0).toFixed(2));

    expect(cancelCalls).toEqual([{ taskId: dream1TaskId, reason: 'user_input', options: { ifUnclaimed: true } }]);
    expect(dreamRecord()).toMatchObject({ since, userInputCancels: 1 });
    expect(dreamRecord()?.throughTurn).toBeUndefined();

    // Bring device online: user2 runs with zero dream writer hold because dream1 never started.
    await fixture!.online();
    await finishSession(user2, {});
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(bot!.snapshot().turns[user2]?.status).toBe('succeeded');
      },
      { timeout: 5000 },
    );

    // Second unclaimed dream must still include both firstTurn and user2.
    await fixture!.offline();
    const dream2Key = await triggerDreamDue();
    const dream2TaskId = bot!.core.intent(dream2Key)!.taskId;
    const dream2Instruction = bot!.core.intent(dream2Key)!.execution.payload.instruction as string;
    expect(dream2Instruction).toContain('First memory fact');
    expect(dream2Instruction).toContain('Urgent fact one');
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(fixture!.ledger.snapshot().executions[dream2TaskId]?.submission).toBe('delivered');
      },
      { timeout: 5000 },
    );

    const user3 = await bot!.input('urgent-2', 'Urgent fact two', { threadId: bot!.mainThreadId() });
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(dreamRecord()?.last).toMatchObject({ outcome: 'cancelled', reason: 'user_input' });
      },
      { timeout: 5000 },
    );
    expect(dreamRecord()).toMatchObject({ since, userInputCancels: 2 });
    expect(dreamRecord()?.throughTurn).toBeUndefined();

    // A fresh user Turn submitted after yield settles receives zero deadline hold.
    await fixture!.online();
    await finishSession(user3, {});
    const postYield = await bot!.input('after-yield', 'After yield', { threadId: bot!.mainThreadId() });
    const postYieldHoldMs = bot!.core.intent(postYield)!.waitUntil - clock - OFFER_WAIT_MS;
    expect(postYieldHoldMs).toBe(0);
    await finishSession(postYield, {});

    // Completing dream3 clears userInputCancels and advances throughTurn past all settled turns.
    const dream3Key = await triggerDreamDue();
    await finishSession(dream3Key, undefined);
    expect(dreamRecord()?.last).toMatchObject({ outcome: 'succeeded' });
    expect(dreamRecord()?.userInputCancels).toBeUndefined();
    expect(dreamRecord()?.throughTurn).toBe(postYield);
    expect(firstTurn).not.toBe(postYield);

    console.log(
      `[R8A_METRICS] unclaimedYield=${JSON.stringify({
        yieldLatencyMs,
        user2DeadlineHoldMs: user2HoldMs,
        postYieldDeadlineHoldMs: postYieldHoldMs,
        consecutiveYields: 2,
        writerWaitMs: 0,
      })}`,
    );
  });

  it('never interrupts a claimed dream, holds foreground user Turns behind the Bot home writer, and enforces maxDurationMs hold bounds', async () => {
    await open({ dreaming: { timeZone: ZONE, maxDurationMs: 60_000 } });
    await completedTurn('history-for-claimed');

    // Queued (unsubmitted) dream behind an active user Turn: userFirst overtakes it with 0 ms hold.
    const activeTurn = await bot!.input('active', 'active', { threadId: bot!.mainThreadId() });
    await waitForClaim(activeTurn);
    const queuedDreamKey = await triggerDreamDue();
    expect(bot!.core.intent(queuedDreamKey)?.phase).toBe('queued');
    const overtakingUser = await bot!.input('overtake', 'overtake', { threadId: bot!.mainThreadId() });
    expect(bot!.core.intent(overtakingUser)!.sequence).toBeLessThan(bot!.core.intent(queuedDreamKey)!.sequence);
    const queuedDreamHoldMs = bot!.core.intent(overtakingUser)!.waitUntil - clock - OFFER_WAIT_MS;
    expect(queuedDreamHoldMs).toBe(0);
    await finishSession(activeTurn, {}, { waitIdle: false });
    await finishSession(overtakingUser, {}, { waitIdle: false });
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(bot!.snapshot().turns[overtakingUser]?.status).toBe('succeeded');
      },
      { timeout: 5000 },
    );
    // ADR-049 D6 (#2334): between overtakingUser settling in K4 and K8 syncing it out of `processing`,
    // the unclaimed queuedDreamKey may legitimately yield with reason `user_input` instead of starting.
    let queuedDreamYielded = false;
    await vi.waitFor(
      async () => {
        await bot!.drain();
        const intent = bot!.core.intent(queuedDreamKey)!;
        if (intent.conclusion === 'cancelled') {
          queuedDreamYielded = true;
          expect(fixture!.ledger.snapshot().executions[intent.taskId]?.started).toBe(false);
          expect(dreamRecord()?.last).toMatchObject({ outcome: 'cancelled', reason: 'user_input' });
          return;
        }
        expect(fixture!.ledger.snapshot().executions[intent.taskId]?.started).toBe(true);
        expect(fixture!.adapter.sessions.has(intent.taskId)).toBe(true);
      },
      { timeout: 5000 },
    );
    if (!queuedDreamYielded) await finishSession(queuedDreamKey, undefined);
    await waitForHomeIdle();

    // Claimed dream with custom maxDurationMs (60_000 ms).
    await completedTurn('history-for-hold');
    const claimedDreamKey = await triggerDreamDue();
    const { taskId: dreamTaskId } = await waitForClaim(claimedDreamKey);
    expect(fixture!.daemon.status().agentHomeExecution).toMatchObject({
      activeHomes: 1,
      activeAttempts: 1,
      activeReaderAttempts: 0,
    });

    const cancelSpy = vi.spyOn(fixture!.server.tasks, 'cancel');
    const fgStart = clock;
    const fgTurn = await bot!.input('fg-blocked', 'fg-blocked', { threadId: bot!.mainThreadId() });
    const fgTaskId = bot!.core.intent(fgTurn)!.taskId;
    const customHoldMs = bot!.core.intent(fgTurn)!.waitUntil - fgStart - OFFER_WAIT_MS;
    expect(customHoldMs).toBe(60_000);

    // Advancing 45s while dream stays claimed leaves fg queued and dream uninterrupted.
    clock += 45_000;
    await bot!.drain();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(bot!.core.intent(claimedDreamKey)?.conclusion).toBeUndefined();
    expect(fixture!.adapter.sessions.has(dreamTaskId)).toBe(true);
    expect(fixture!.adapter.sessions.has(fgTaskId)).toBe(false);
    expect(fixture!.daemon.status().agentHomeExecution.activeAttempts).toBe(1);

    await finishSession(claimedDreamKey, undefined, { waitIdle: false });
    await waitForClaim(fgTurn);
    expect(cancelSpy).not.toHaveBeenCalled();
    await finishSession(fgTurn, {});
    expect(dreamRecord()?.last).toMatchObject({ outcome: 'succeeded' });
    expect(dreamRecord()?.userInputCancels).toBeUndefined();

    // Default maxDurationMs (DEFAULT_DREAM_MAX_DURATION_MS = 900_000 ms) hold bound check.
    await waitForHomeIdle();
    await bot!.close();
    await open({ dreaming: { timeZone: ZONE } });
    await waitForHomeIdle();
    await completedTurn('history-for-default-hold');
    const defaultDreamKey = await triggerDreamDue();
    await waitForClaim(defaultDreamKey);
    const defaultFg = await bot!.input('fg-default', 'fg-default', { threadId: bot!.mainThreadId() });
    const defaultHoldMs = bot!.core.intent(defaultFg)!.waitUntil - clock - OFFER_WAIT_MS;
    expect(defaultHoldMs).toBe(DEFAULT_DREAM_MAX_DURATION_MS);
    await finishSession(defaultDreamKey, undefined, { waitIdle: false });
    await finishSession(defaultFg, {});

    console.log(
      `[R8A_METRICS] claimedHold=${JSON.stringify({
        queuedDreamHoldMs,
        queuedDreamYielded,
        customHoldMs,
        defaultHoldMs,
        interrupted: false,
      })}`,
    );
  });

  it('simulates 03:00 vs daytime (14:00) yield and contention distributions deterministically', () => {
    const days = 1000;
    const profiles: readonly SimProfile[] = [
      { label: 'diurnal-03-60s', slot: '03:00', turnsPerHour: 0.05, claimWindowMs: 5_000, dreamDurationMs: 60_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
      { label: 'diurnal-14-60s', slot: '14:00', turnsPerHour: 4.0, claimWindowMs: 5_000, dreamDurationMs: 60_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
      { label: 'diurnal-03-180s', slot: '03:00', turnsPerHour: 0.05, claimWindowMs: 5_000, dreamDurationMs: 180_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
      { label: 'diurnal-14-180s', slot: '14:00', turnsPerHour: 4.0, claimWindowMs: 5_000, dreamDurationMs: 180_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
      { label: 'diurnal-03-900s', slot: '03:00', turnsPerHour: 0.05, claimWindowMs: 5_000, dreamDurationMs: 900_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
      { label: 'diurnal-14-900s', slot: '14:00', turnsPerHour: 4.0, claimWindowMs: 5_000, dreamDurationMs: 900_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
      { label: 'nightowl-03-180s', slot: '03:00', turnsPerHour: 0.5, claimWindowMs: 30_000, dreamDurationMs: 180_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
      { label: 'heavy-14-180s', slot: '14:00', turnsPerHour: 6.0, claimWindowMs: 30_000, dreamDurationMs: 180_000, maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS, days },
    ];

    const results = profiles.map((profile, idx) => simulateDreamContention(profile, 0x3349_2026 + idx * 97));
    const byLabel = new Map(results.map(r => [r.label, r]));

    expect(byLabel.get('diurnal-14-60s')!.claimedContentionRate).toBeGreaterThan(byLabel.get('diurnal-03-60s')!.claimedContentionRate);
    expect(byLabel.get('diurnal-14-900s')!.claimedContentionRate).toBeGreaterThan(byLabel.get('diurnal-03-900s')!.claimedContentionRate);
    expect(byLabel.get('heavy-14-180s')!.unclaimedYieldRate).toBeGreaterThan(byLabel.get('nightowl-03-180s')!.unclaimedYieldRate);
    for (const r of results) {
      expect(r.unclaimedWriterWaitMs).toBe(0);
      expect(r.contendedWaitMs.max).toBeLessThanOrEqual(r.maxDurationMs);
    }

    console.log(`[R8A_METRICS] simulation=${JSON.stringify(results)}`);
  });

  it('keeps throughTurn unadvanced after mid-dream multi-file interruption (fail and cancel) and proves disk files are sole source of truth for note rebuild', async () => {
    await open();
    const turn1 = await completedTurn('Keep fact alpha');
    const dream1Key = await triggerDreamDue();
    const { taskId: dream1TaskId } = await waitForClaim(dream1Key);
    const dream1Manifest = fixture!.adapter.starts.find(entry => entry.manifest.taskId === dream1TaskId)!.manifest;
    const botHome = dream1Manifest.lease!.canonicalHome;
    expect(dream1Manifest.homeAccess).toBeUndefined();
    expect(dream1Manifest.cwd).toBe(botHome);
    await finishSession(dream1Key, undefined);

    const stableThrough = dreamRecord()!.throughTurn;
    const stableSince = dreamRecord()!.since;
    expect(stableThrough).toBe(turn1);

    // Seed valid Bot home memory files.
    await fs.mkdir(path.join(botHome, 'notes'), { recursive: true });
    await fs.writeFile(path.join(botHome, 'MEMORY.md'), '# Memory\n- [Alpha](notes/alpha.md)\n- [Index](notes/index.md)\n', 'utf8');
    await fs.writeFile(path.join(botHome, 'notes', 'alpha.md'), '# Alpha fact\nKeep fact alpha.\n', 'utf8');
    await fs.writeFile(path.join(botHome, 'notes', 'beta.md'), '# Beta legacy\nTo be superseded.\n', 'utf8');
    await fs.writeFile(path.join(botHome, 'notes', 'index.md'), '# Notes Index\n- alpha.md\n- beta.md\n', 'utf8');

    const turn2 = await completedTurn('New fact gamma; beta superseded by gamma');

    // Case A: Dream 2 writes partial multi-file updates (leaves notes/index.md stale/corrupted) and fails.
    const dream2Key = await triggerDreamDue();
    const { session: dream2Session } = await waitForClaim(dream2Key);
    await fs.writeFile(path.join(botHome, 'MEMORY.md'), '# Memory\n- [Alpha](notes/alpha.md)\n- [Gamma](notes/gamma.md)\n', 'utf8');
    await fs.writeFile(path.join(botHome, 'notes', 'gamma.md'), '# Gamma fact\nSupersedes beta.\n', 'utf8');
    await fs.unlink(path.join(botHome, 'notes', 'beta.md'));
    await fs.writeFile(path.join(botHome, 'notes', 'index.md'), '# Notes Index\n- beta.md (STALE)\n- [trunc', 'utf8');
    dream2Session.fail();
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(dreamRecord()?.last).toMatchObject({ outcome: 'failed' });
      },
      { timeout: 5000 },
    );
    await waitForHomeIdle();

    expect(dreamRecord()?.throughTurn).toBe(stableThrough);
    expect(dreamRecord()?.since).toBe(stableSince);
    expect(dreamRecord()?.userInputCancels).toBeUndefined();
    // Dream runs with agentMemory: 'none' and no agentMemoryCommit, so partial writes stay on disk.
    await expect(fs.readFile(path.join(botHome, 'notes', 'gamma.md'), 'utf8')).resolves.toContain('Supersedes beta.');
    await expect(fs.stat(path.join(botHome, 'notes', 'beta.md'))).rejects.toMatchObject({ code: 'ENOENT' });

    // No secondary note index exists in K8 ledger state.
    const appState = stateOf(bot!.ledger.snapshot().application) as unknown as Record<string, unknown>;
    expect(Object.keys(appState).filter(k => /note|index|memory/iu.test(k))).toEqual([]);

    // checkAgentMemoryHome (resident scope) reads straight from disk without any cached index.
    expect(await checkAgentMemoryHome(botHome, { scope: 'resident' })).toEqual({ ok: true });
    const validMemory = await fs.readFile(path.join(botHome, 'MEMORY.md'), 'utf8');
    await fs.writeFile(path.join(botHome, 'MEMORY.md'), 'x'.repeat(MOST_RESIDENT_BYTES + 1), 'utf8');
    const overLimit = await checkAgentMemoryHome(botHome, { scope: 'resident' });
    expect(overLimit).toMatchObject({ ok: false, code: 'agent_memory_resident_over_limit' });
    await fs.writeFile(path.join(botHome, 'MEMORY.md'), validMemory, 'utf8');

    // Case B: Dream 3 re-offers turn2, is cancelled externally mid-flight, and still leaves throughTurn unadvanced.
    const dream3Key = await triggerDreamDue();
    const dream3Instruction = bot!.core.intent(dream3Key)!.execution.payload.instruction as string;
    expect(dream3Instruction).toContain('New fact gamma; beta superseded by gamma');
    const { taskId: dream3TaskId, session: dream3Session } = await waitForClaim(dream3Key);
    await fixture!.server.tasks.cancel(dream3TaskId, 'timeout');
    try {
      await vi.waitFor(() => expect(dream3Session.interrupted).toBe(true), { timeout: 5000 });
    } catch (error) {
      // Tells a cancel that the device never got from one that it got and did not act on.
      const { lifecycle, activeTaskCount } = fixture!.daemon.status();
      const attempt = await fixture!.server.tasks.attempt(dream3TaskId);
      const diag = { attempt, closed: dream3Session.closed, lifecycle, activeTaskCount };
      throw new Error(`the cancelled dream was not interrupted: ${JSON.stringify(diag)}`, { cause: error });
    }
    await dream3Session.close();
    await vi.waitFor(
      async () => {
        await bot!.drain();
        expect(dreamRecord()?.last).toMatchObject({ outcome: 'cancelled' });
      },
      { timeout: 5000 },
    );
    await waitForHomeIdle();
    expect(dreamRecord()?.last?.reason).toBeUndefined();
    expect(dreamRecord()?.throughTurn).toBe(stableThrough);
    expect(dreamRecord()?.since).toBe(stableSince);

    // Rebuild notes/index.md purely from live on-disk files; verify exact match & idempotency.
    const discovered1 = await rebuildNoteIndexFromDisk(botHome);
    const index1 = await fs.readFile(path.join(botHome, 'notes', 'index.md'), 'utf8');
    const discovered2 = await rebuildNoteIndexFromDisk(botHome);
    const index2 = await fs.readFile(path.join(botHome, 'notes', 'index.md'), 'utf8');

    expect(discovered1).toEqual(['notes/alpha.md', 'notes/gamma.md']);
    expect(discovered2).toEqual(discovered1);
    expect(index1).toBe(index2);
    expect(index1).toContain('alpha.md');
    expect(index1).toContain('gamma.md');
    expect(index1).not.toContain('beta.md');
    expect(index1).not.toContain('[trunc');

    // Dream 4 re-offers turn2 and succeeds, advancing throughTurn cleanly.
    const dream4Key = await triggerDreamDue();
    expect(bot!.core.intent(dream4Key)!.execution.payload.instruction as string).toContain('New fact gamma; beta superseded by gamma');
    await finishSession(dream4Key, undefined);
    expect(dreamRecord()?.throughTurn).toBe(turn2);
    expect(dreamRecord()?.since).toBe(clock);
    expect(dreamRecord()?.last).toMatchObject({ outcome: 'succeeded' });

    console.log(
      `[R8A_METRICS] rebuild=${JSON.stringify({
        appStateMemoryKeys: Object.keys(appState).filter(k => /note|index|memory/iu.test(k)),
        discoveredAfterInterruption: discovered1,
        indexIdempotent: index1 === index2,
        residentCheckOk: true,
        overLimitCode: overLimit.ok ? null : overLimit.code,
      })}`,
    );
  });
});
