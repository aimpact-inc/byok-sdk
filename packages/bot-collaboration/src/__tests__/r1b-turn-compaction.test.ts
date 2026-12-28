import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { tenantId } from '@byok-sdk/kernel';
import { type ExecutionTemplate, type LedgerState, enqueue } from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host';
import {
  type AgentMessageInput,
  CompactVetoError,
  type CompactionResult,
  type ExecutionServer,
  HostLedger,
  HostStoreFormatError,
  RetiredIntentIdentityError,
} from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { botLedgerOptions, K8_FORMAT, turnIntentRetired } from '../compaction';
import { BotCollaboration, type BotOptions } from '../host';
import { template as baseTemplate } from '../k4-fixtures.test-support';
import { verifySwitchExport } from '../migration';
import { stateOf, type Turn } from '../model';
import { testProviderOptions } from '../provider-options.test-support';
import { routineOccurrence } from '../routines';
import { deliverRoutine, routineOf, seedRoutine } from '../routines.test-support';
import { turnIntentKey } from '../rules/turn';
import { DEFAULT_PLAN, openBench, text, type Bench } from './ledger-history-benchmark/fixture';
import {
  measure,
  meetsEventLoopStopCondition,
  round,
  stats as summarize,
  type LedgerOpCounter,
  type OpStats as BaseOpStats,
} from './ledger-history-benchmark/measure';

const DAY_MS = 24 * 60 * 60 * 1000;

function patchLedgerIo() {
  const counter: LedgerOpCounter = { snapshots: 0, snapshotMs: 0, transactions: 0, transactionMs: 0, applyMs: 0 };
  const proto = HostLedger.prototype as unknown as Record<'snapshot' | 'transaction', (...args: unknown[]) => unknown>;
  const origSnapshot = proto.snapshot;
  const origTransaction = proto.transaction;
  let depth = 0;

  proto.snapshot = function (this: HostLedger, ...args: unknown[]) {
    const started = performance.now();
    try {
      return origSnapshot.apply(this, args);
    } finally {
      if (!depth) {
        counter.snapshots++;
        counter.snapshotMs += performance.now() - started;
      }
    }
  };
  proto.transaction = function (this: HostLedger, apply: unknown) {
    const started = performance.now();
    depth++;
    const timed = (...args: unknown[]) => {
      const at = performance.now();
      try {
        return (apply as (...inner: unknown[]) => unknown)(...args);
      } finally {
        counter.applyMs += performance.now() - at;
      }
    };
    try {
      return origTransaction.call(this, timed);
    } finally {
      depth--;
      counter.transactions++;
      counter.transactionMs += performance.now() - started;
    }
  };

  return {
    counter,
    restore() {
      proto.snapshot = origSnapshot;
      proto.transaction = origTransaction;
    },
  };
}

interface OpStats extends BaseOpStats {
  rwSharePct: number;
}

async function measureOp(
  io: ReturnType<typeof patchLedgerIo>,
  n: number,
  op: (i: number) => Promise<unknown>,
  warmup = 3,
): Promise<OpStats> {
  const measured = await measure(n, op, warmup, { counter: io.counter });
  const rwSharePct = measured.ms.mean > 0 ? round(((measured.snapshotMs + measured.transactionMs) / measured.ms.mean) * 100) : 0;
  return { ...measured, rwSharePct };
}

function breakdown(state: LedgerState, ledgerPath: string) {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');
  const top = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, size(value)]));
  const collaboration = Object.fromEntries(Object.entries(stateOf(state.application)).map(([key, value]) => [key, size(value)]));
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  let tombstones = 0;
  let appRows = 0;
  try {
    tombstones = Number((db.prepare("SELECT count(*) AS n FROM extension_rows WHERE area = 'k4.retired'").get() as { n: number }).n);
    appRows = Number((db.prepare("SELECT count(*) AS n FROM extension_rows WHERE area LIKE 'app.%'").get() as { n: number }).n);
  } finally {
    db.close();
  }
  return {
    bodyBytes: size(state),
    counts: {
      intents: Object.keys(state.intents).length,
      settledIntents: Object.values(state.intents).filter(intent => intent.phase === 'settled').length,
      executions: Object.keys(state.executions).length,
      applied: Object.keys(state.applied).length,
      outbox: Object.keys(state.outbox).length,
      turns: Object.keys(stateOf(state.application).turns).length,
      schemas: Object.keys(stateOf(state.application).schemas).length,
      replies: Object.keys(stateOf(state.application).replies).length,
      tombstones,
      appRows,
    },
    top,
    collaboration,
  };
}

async function walBytes(ledgerPath: string): Promise<number> {
  try {
    return (await stat(`${ledgerPath}-wal`)).size;
  } catch {
    return 0;
  }
}

/** Collects every settled K4 intent key belonging to `turn` (initial + `:fresh` + any `:account-<n>`). */
function settledTurnIntentKeys(state: LedgerState, turn: Turn): string[] {
  const candidates = [turn.id];
  if (turn.sessionReset === 'resume_failed') candidates.push(`${turn.id}:fresh`);
  const retries = turn.accountRetries ?? 0;
  for (let i = 1; i <= retries; i++) {
    candidates.push(`${turn.id}:account-${i}`);
    if (turn.sessionReset === 'resume_failed') candidates.push(`${turn.id}:fresh:account-${i}`);
  }
  candidates.push(turnIntentKey(turn));
  return [...new Set(candidates)].filter(key => state.intents[hash(key)]?.phase === 'settled');
}

async function flushAndCompactReportedTurns(bench: Bench, retain = false): Promise<{
  result?: CompactionResult;
  compactMs: number;
  retainMs: number;
  archivedRoots: number;
  keys: string[];
}> {
  if (retain) {
    await bench.bot.core.flushProjections(async () => {});
    const retainStarted = performance.now();
    const retained = await bench.bot.retainSettled({ now: bench.now(), retentionMs: MIN_TOMBSTONE_RETENTION_MS });
    const retainMs = round(performance.now() - retainStarted);
    const compactStarted = performance.now();
    const result = await bench.bot.compact({ now: bench.now(), tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS });
    const compactMs = round(performance.now() - compactStarted);
    return { result, compactMs, retainMs, archivedRoots: retained.archivedRoots, keys: [] };
  }
  const ackedTurnIds = new Set<string>();
  await bench.bot.core.flushProjections(async id => {
    if (id.startsWith('bot-turn:')) ackedTurnIds.add(id.slice('bot-turn:'.length));
  });
  const state = bench.ledger.snapshot();
  const collaboration = stateOf(state.application);
  const keys = [...ackedTurnIds].flatMap(id => {
    const turn = collaboration.turns[id];
    return turn && turn.conclusion !== undefined && turn.reported === true
      ? settledTurnIntentKeys(state, turn)
      : [];
  });
  if (keys.length === 0) return { compactMs: 0, retainMs: 0, archivedRoots: 0, keys };
  const started = performance.now();
  const result = bench.ledger.compact({
    acknowledgedIntentKeys: keys,
    now: bench.now(),
    tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS,
  });
  return { result, compactMs: round(performance.now() - started), retainMs: 0, archivedRoots: 0, keys };
}

function makeMessage(
  tenant: string,
  deviceId: string,
  intent: NonNullable<ReturnType<BotCollaboration['core']['intent']>>,
  body: string,
  messageId: string = randomUUID(),
): AgentMessageInput {
  return {
    tenant: tenantId(tenant),
    taskId: intent.taskId,
    deviceId,
    context: intent.execution.agentMessageContext!,
    payload: {
      agentRef: intent.execution.payload.agentRef,
      sessionRef: randomUUID(),
      contract: 'conversation-turn/v1',
      messageId,
      cursor: 1,
      contentType: 'text/markdown',
      body,
      contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      byteCount: Buffer.byteLength(body),
    },
  };
}

function offerContext(instruction: unknown) {
  expect(typeof instruction).toBe('string');
  return JSON.parse(String(instruction).split('\n\nContextPack:\n')[1]!);
}

const tempRoots: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function runSeries(
  io: ReturnType<typeof patchLedgerIo>,
  checkpoints: number[],
  compactAfterTurn: boolean,
  retainAfterTurn: boolean,
  sampleTurns: number,
  viewedSamples: number,
  log?: (line: string) => void,
  onCheckpoint?: (records: unknown[]) => Promise<void>,
) {
  const bench = await openBench();
  try {
    const ledgerPath = join(bench.fixture.root, 'host.sqlite');
    const threadId = bench.bot.mainThreadId();
    const maxTurn = checkpoints.at(-1)!;
    const records: unknown[] = [];
    const turnFailures: { turn: number; ms: number; error: string }[] = [];
    let totalCompacted = 0;
    let totalRetained = 0;
    let lastCompactMs = 0;
    let lastRetainMs = 0;
    let cursor = 0;

    for (const checkpoint of checkpoints) {
      const targetBeforeSample = Math.max(cursor, checkpoint - sampleTurns);
      while (cursor < targetBeforeSample) {
        const i = cursor++;
        bench.advance(60_000);
        const t0 = performance.now();
        try {
          await bench.turn(threadId, `r1b-${i}`, text(`request ${i}`, DEFAULT_PLAN.requestBytes), text(`reply ${i}`, DEFAULT_PLAN.replyBytes));
          if (compactAfterTurn) {
            const compacted = await flushAndCompactReportedTurns(bench, retainAfterTurn);
            totalCompacted += compacted.result?.compactedIntents ?? 0;
            totalRetained += compacted.archivedRoots;
            lastCompactMs = compacted.compactMs;
            lastRetainMs = compacted.retainMs;
          }
          if (log && (i < 5 || (i + 1) % 10 === 0)) {
            const snap = bench.ledger.snapshot();
            const collab = stateOf(snap.application);
            log(`compact=${compactAfterTurn} retain=${retainAfterTurn} turn=${i + 1} ms=${round(performance.now() - t0)} body=${Buffer.byteLength(JSON.stringify(snap))} intents=${Object.keys(snap.intents).length} turns=${Object.keys(collab.turns).length} compactMs=${lastCompactMs} retainMs=${lastRetainMs}`);
          }
        } catch (error) {
          turnFailures.push({ turn: i, ms: round(performance.now() - t0), error: String(error).slice(0, 400) });
          log?.(`compact=${compactAfterTurn} retain=${retainAfterTurn} turn=${i + 1} FAILED ms=${round(performance.now() - t0)} err=${String(error).slice(0, 200)}`);
          break;
        }
      }

      if (turnFailures.length > 0 && checkpoint < maxTurn) continue;
      if (turnFailures.length > 0) {
        records.push({
          checkpoint,
          compactAfterTurn,
          retainAfterTurn,
          completedTurns: cursor,
          totalCompacted,
          totalRetained,
          ...breakdown(bench.ledger.snapshot(), ledgerPath),
          walBytes: await walBytes(ledgerPath),
          turnFailures,
        });
        break;
      }

      const toMeasure = Math.max(1, checkpoint - cursor);
      const compactSamplesMs: number[] = [];
      const retainSamplesMs: number[] = [];
      const turnStats = await measureOp(
        io,
        toMeasure,
        async () => {
          const i = cursor++;
          bench.advance(60_000);
          const started = performance.now();
          try {
            await bench.turn(threadId, `r1b-${i}`, text(`request ${i}`, DEFAULT_PLAN.requestBytes), text(`reply ${i}`, DEFAULT_PLAN.replyBytes));
            if (compactAfterTurn) {
              const compacted = await flushAndCompactReportedTurns(bench, retainAfterTurn);
              totalCompacted += compacted.result?.compactedIntents ?? 0;
              totalRetained += compacted.archivedRoots;
              lastCompactMs = compacted.compactMs;
              lastRetainMs = compacted.retainMs;
              compactSamplesMs.push(compacted.compactMs);
              if (retainAfterTurn) retainSamplesMs.push(compacted.retainMs);
            }
          } catch (error) {
            turnFailures.push({ turn: i, ms: round(performance.now() - started), error: String(error).slice(0, 400) });
            throw error;
          }
        },
        0,
      ).catch(() => undefined);

      const viewedStats = await measureOp(io, viewedSamples, () => bench.bot.markThreadViewed(threadId), 3);
      const snapshotStats = await measureOp(io, viewedSamples, async () => bench.ledger.snapshot(), 3);
      records.push({
        checkpoint,
        compactAfterTurn,
        retainAfterTurn,
        completedTurns: cursor,
        totalCompacted,
        totalRetained,
        lastCompactMs,
        lastRetainMs,
        compactMs: compactSamplesMs.length > 0 ? summarize(compactSamplesMs) : null,
        retainMs: retainSamplesMs.length > 0 ? summarize(retainSamplesMs) : null,
        ...breakdown(bench.ledger.snapshot(), ledgerPath),
        walBytes: await walBytes(ledgerPath),
        markThreadViewed: viewedStats,
        ledgerSnapshot: snapshotStats,
        turn: turnStats ?? null,
        turnFailures: [...turnFailures],
      });
      await onCheckpoint?.(records);
      log?.(`compact=${compactAfterTurn} retain=${retainAfterTurn} checkpoint=${checkpoint} done`);
      if (turnFailures.length > 0) break;
    }

    return records;
  } finally {
    await bench.close();
  }
}

it('reuses calibrated #3343 event-loop sampling so a ~150 ms synchronous stall fails the 100 ms stop condition', async () => {
  const io = patchLedgerIo();
  try {
    const blocked = await measureOp(io, 1, async () => {
      const end = performance.now() + 150;
      while (performance.now() < end) {}
    }, 0);
    expect(blocked.loopMaxMs).not.toBeNull();
    expect(blocked.loopMaxMs!).toBeGreaterThanOrEqual(100);
    expect(meetsEventLoopStopCondition(blocked.loopMaxMs)).toBe(false);
  } finally {
    io.restore();
  }
});

it('keeps HostLedger body and latency bounded with post-report compact() vs uncompacted baseline', { timeout: 600_000 }, async () => {
  const levelsEnv = process.env.R1B_LEVELS;
  const checkpoints = levelsEnv
    ? levelsEnv.split(',').map(Number).filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b)
    : [8];
  const sampleTurns = Number(process.env.R1B_TURN_SAMPLES ?? (levelsEnv ? 5 : 2));
  const viewedSamples = Number(process.env.R1B_VIEWED_SAMPLES ?? (levelsEnv ? 20 : 5));
  const skipBaseline = process.env.R1B_SKIP_BASELINE === '1';
  const skipCompacted = process.env.R1B_SKIP_COMPACTED === '1';
  const retainAfterTurn = process.env.R1B_RETAIN === '1';
  const outPath = process.env.R1B_OUT;

  const io = patchLedgerIo();
  const log = outPath ? (line: string) => appendFileSync(`${outPath}.log`, `${new Date().toISOString()} ${line}\n`) : undefined;
  let compacted: unknown[] = [];
  let baseline: unknown[] = [];
  const flushOut = outPath
    ? async () => {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify({ checkpoints, retainAfterTurn, plan: DEFAULT_PLAN, compacted, baseline }, null, 2));
    }
    : undefined;
  try {
    compacted = skipCompacted ? [] : await runSeries(io, checkpoints, true, retainAfterTurn, sampleTurns, viewedSamples, log, async records => {
      compacted = records;
      await flushOut?.();
    });
    baseline = skipBaseline ? [] : await runSeries(io, checkpoints, false, false, sampleTurns, viewedSamples, log, async records => {
      baseline = records;
      await flushOut?.();
    });
    await flushOut?.();

    if (!skipCompacted) {
      const lastCompacted = compacted.at(-1) as {
        counts: { settledIntents: number; intents: number; executions: number; schemas: number };
        bodyBytes: number;
        totalCompacted: number;
        turnFailures: unknown[];
        markThreadViewed: OpStats;
        turn: OpStats | null;
      };
      expect(lastCompacted.turnFailures).toEqual([]);
      expect(lastCompacted.totalCompacted).toBe(checkpoints.at(-1)!);
      expect(lastCompacted.counts.settledIntents).toBe(0);
      expect(lastCompacted.counts.intents).toBe(0);
      expect(lastCompacted.counts.executions).toBe(0);
      // `bot.compact()` moves each settled Turn's schema to the `schemas` rows; a direct K4 compaction keeps it.
      expect(lastCompacted.counts.schemas).toBe(retainAfterTurn ? 0 : checkpoints.at(-1)!);
      if (lastCompacted.markThreadViewed.loopMaxMs !== null) {
        expect(lastCompacted.markThreadViewed.loopMaxMs).toBeGreaterThanOrEqual(0);
      }
      if (lastCompacted.turn && lastCompacted.turn.loopMaxMs !== null) {
        expect(lastCompacted.turn.loopMaxMs).toBeGreaterThanOrEqual(0);
      }

      if (!skipBaseline && !levelsEnv) {
        const lastBaseline = baseline.at(-1) as {
          counts: { settledIntents: number; intents: number; executions: number };
          bodyBytes: number;
          turnFailures: unknown[];
        };
        expect(lastBaseline.turnFailures).toEqual([]);
        expect(lastBaseline.counts.settledIntents).toBe(checkpoints.at(-1)!);
        expect(lastCompacted.bodyBytes).toBeLessThan(lastBaseline.bodyBytes);
        expect(lastCompacted.bodyBytes).toBeLessThan(1_000_000);
      }
    }
  } finally {
    io.restore();
  }
});

it('enforces atomic two-intent compaction for resume_failed Turns and compacts routine Turns cleanly', async () => {
  const submitted = new Map<string, { taskId: string; deviceId: string; payload: { agentRef: unknown; terminalProjection: { contract: string } } }>();
  const botTerminals = new Map<string, { type: 'task.fail' | 'task.decline'; payload: object }>();
  let botDocument: ((taskId: string) => unknown) | undefined;

  const base = baseTemplate('device');
  const template: ExecutionTemplate = {
    ...base,
    agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'k8' },
    payload: {
      ...base.payload,
      messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
    },
  };
  const server = {
    executions: {
      submit: async (input: { taskId: string; deviceId: string; payload: { agentRef: unknown; terminalProjection: { contract: string } } }) => {
        submitted.set(input.taskId, input);
        return {};
      },
    },
    tasks: {
      get: async () => ({}),
      offer: async (taskId: string) => {
        const input = submitted.get(taskId);
        return input && { taskId, deviceId: input.deviceId, type: 'task.offer', payload: input.payload, delivered: true };
      },
      deviceTerminal: async (taskId: string) => {
        const input = submitted.get(taskId);
        if (!input) return undefined;
        const terminal = botTerminals.get(taskId);
        if (terminal) return { envelope: { ...terminal, task_id: taskId } };
        const document = botDocument?.(taskId);
        return document === undefined
          ? undefined
          : { envelope: { type: 'task.complete', task_id: taskId, payload: { document, executor: { id: 'pi' }, sessionRef: `session-${taskId}` } } };
      },
      attempt: async (taskId: string) => {
        const input = submitted.get(taskId);
        return input && { taskId, deviceId: input.deviceId, agentRef: input.payload.agentRef, status: 'completed', claimedExecutor: { id: 'pi' }, ownerDeviceId: input.deviceId };
      },
      cancel: async () => undefined,
    },
    wakes: { pending: async () => [], schedule: async () => undefined, cancel: async () => undefined },
  } as unknown as ExecutionServer;

  let clock = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'r1b-two-intent-'));
  tempRoots.push(root);
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'tenant', botLedgerOptions);
  const bot = new BotCollaboration(server, ledger, {
    ...testProviderOptions(),
    botId: 'main',
    execution: template,
    now: () => clock,
    dreaming: false,
    connector: { start: () => {} },
  } as BotOptions);
  closers.push(() => ledger.close(), () => bot.close());

  const runResumeFailedTurnWithReply = async (threadId: string, key: string, replyText: string) => {
    const turnId = await bot.input(key, `Continue ${key}`, { threadId });
    const initial = bot.core.intent(turnId)!;
    expect(initial.execution.payload.session).toMatchObject({ mode: 'resume' });
    botTerminals.set(initial.taskId, { type: 'task.decline', payload: { code: 'reader_session_unavailable', retryable: false } });
    await bot.drain();

    const freshKey = `${turnId}:fresh`;
    const fresh = bot.core.intent(freshKey)!;
    expect(fresh.taskId).not.toBe(initial.taskId);
    expect(fresh.execution.payload.session).toEqual({ mode: 'fresh' });
    expect(await bot.consumeMessage(makeMessage('tenant', 'device', fresh, replyText))).toEqual({ outcome: 'accepted' });

    botDocument = id => (id === fresh.taskId ? { status_note: `Done ${key}` } : undefined);
    await bot.drain();
    botDocument = undefined;

    const turn = bot.snapshot().turns[turnId]!;
    expect(turn).toMatchObject({ status: 'succeeded', conclusion: 'succeeded', reported: true, sessionReset: 'resume_failed' });
    expect(turnIntentKey(turn)).toBe(freshKey);
    await bot.core.flushProjections(async () => {});
    return { turnId, turn, initialKey: turnId, freshKey, freshTaskId: fresh.taskId, initialTaskId: initial.taskId };
  };

  // Establish a resumable session on a side thread.
  const threadId = await bot.openThread('main', { requestId: 'resume-1', title: 'Resume thread' });
  const seedTurnId = await bot.input('seed', 'First turn', { threadId });
  const seedTaskId = bot.core.intent(seedTurnId)!.taskId;
  botDocument = id => (id === seedTaskId ? { status_note: 'Seeded' } : undefined);
  await bot.drain();
  botDocument = undefined;
  expect(bot.snapshot().threads[threadId]?.session?.sessionRef).toBe(`session-${seedTaskId}`);

  // Case A: compacting [freshIntentKey] alone deletes executions[freshTaskId], blocking [initialKey] with CompactVetoError.
  const partial = await runResumeFailedTurnWithReply(threadId, 'partial', 'Partial fresh reply');
  expect(ledger.compact({ acknowledgedIntentKeys: [partial.freshKey], now: clock, tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS }))
    .toMatchObject({ compactedIntents: 1, executions: 1 });
  expect(ledger.snapshot().executions[partial.freshTaskId]).toBeUndefined();
  expect(stateOf(ledger.snapshot().application).replies[partial.freshTaskId]).toBeDefined();
  const beforeRefusal = ledger.snapshot();
  let vetoError: unknown;
  try {
    ledger.compact({ acknowledgedIntentKeys: [partial.initialKey], now: clock, tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS });
  } catch (error) {
    vetoError = error;
  }
  expect(vetoError).toBeInstanceOf(CompactVetoError);
  expect(vetoError).toMatchObject({
    intentKey: partial.initialKey,
    message: 'Compaction refused: The reply receipt of the Turn is not settled',
  });
  expect(ledger.snapshot()).toEqual(beforeRefusal);
  expect(ledger.hasTombstone('intent', partial.initialKey, clock)).toBe(false);

  // Case B: passing all settled intent keys of the Turn in one compact() call succeeds atomically.
  // Establish a fresh session first because resume_failed clears thread.session.
  const reseedId = await bot.input('reseed', 'Re-establish session', { threadId });
  const reseedTaskId = bot.core.intent(reseedId)!.taskId;
  botDocument = id => (id === reseedTaskId ? { status_note: 'Reseeded' } : undefined);
  await bot.drain();
  botDocument = undefined;

  const atomic = await runResumeFailedTurnWithReply(threadId, 'atomic', 'Atomic fresh reply');
  const keys = settledTurnIntentKeys(ledger.snapshot(), atomic.turn);
  expect(keys).toEqual([atomic.initialKey, atomic.freshKey]);
  expect(ledger.compact({ acknowledgedIntentKeys: keys, now: clock, tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS }))
    .toMatchObject({ compactedIntents: 2, executions: 2 });
  const afterAtomic = ledger.snapshot();
  expect(afterAtomic.intents[hash(atomic.initialKey)]).toBeUndefined();
  expect(afterAtomic.intents[hash(atomic.freshKey)]).toBeUndefined();
  expect(afterAtomic.executions[atomic.initialTaskId]).toBeUndefined();
  expect(afterAtomic.executions[atomic.freshTaskId]).toBeUndefined();
  expect(stateOf(afterAtomic.application).replies[atomic.freshTaskId]).toBeDefined();
  expect(ledger.hasTombstone('intent', atomic.initialKey, clock)).toBe(true);
  expect(ledger.hasTombstone('intent', atomic.freshKey, clock)).toBe(true);

  // Case C: routine Turn compacts cleanly along with its occurrence and slot.
  const routineSchedule = { minute: 0, hour: (new Date(clock).getUTCHours() + 12) % 24, tz: 'UTC' };
  const routineId = await seedRoutine(bot, 'r1b-routine', 'Daily check', routineSchedule);
  clock = routineOf(bot, routineId).next!.availableAt;
  await deliverRoutine(bot, routineId, clock);
  const routineTurn = Object.values(bot.snapshot().turns).find(turn => turn.source === 'routine')!;
  const occurrenceKey = routineOccurrence(routineTurn);
  const wakeKey = ledger.snapshot().occurrences[occurrenceKey]!.wakeKey;
  const routineIntent = bot.core.intent(routineTurn.id)!;
  botDocument = id => (id === routineIntent.taskId ? { status_note: 'Routine done' } : undefined);
  await bot.drain();
  botDocument = undefined;
  expect(bot.snapshot().turns[routineTurn.id]).toMatchObject({ status: 'succeeded', conclusion: 'succeeded', reported: true });
  await bot.core.flushProjections(async () => {});
  expect(ledger.compact({ acknowledgedIntentKeys: [routineTurn.id], now: clock, tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS }))
    .toMatchObject({ compactedIntents: 1, occurrences: 1 });
  expect(ledger.snapshot().occurrences[occurrenceKey]).toBeUndefined();
  expect(ledger.hasTombstone('intent', routineTurn.id, clock)).toBe(true);
  expect(ledger.hasTombstone('slot', wakeKey, clock)).toBe(true);
  expect(turnIntentRetired(ledger, ledger.snapshot(), routineTurn, clock + MIN_TOMBSTONE_RETENTION_MS + 1)).toBe(true);
});

it('preserves ContextPack continuation, Switch v2 round-trip, recovery, format checks, and 7-day replay refusal', { timeout: 120_000 }, async () => {
  const bench = await openBench();
  try {
    const ledgerPath = join(bench.fixture.root, 'host.sqlite');
    const tenant = bench.ledger.tenant;
    const deviceId = bench.fixture.deviceId;
    const sideThreadId = await bench.bot.openThread('main', { requestId: 'ctx-side', title: 'Context continuation' });

    // Turn 1: establishes sessionRef and is compacted.
    const turn1Id = await bench.turn(sideThreadId, 'ctx-1', text('first ask', 200), text('first answer', 400));
    const sessionRef = bench.bot.snapshot().threads[sideThreadId]!.session!.sessionRef;
    expect(sessionRef).toBeDefined();
    const compact1 = await flushAndCompactReportedTurns(bench);
    expect(compact1.result?.compactedIntents).toBeGreaterThanOrEqual(1);
    expect(bench.ledger.snapshot().intents[hash(turn1Id)]).toBeUndefined();

    // Turn 2: post-compaction `resume` continuation keeps the thread sessionRef.
    const turn2Id = await bench.turn(sideThreadId, 'ctx-2', text('second ask', 200), text('second answer', 400));
    const turn2Intent = bench.bot.core.intent(turn2Id)!;
    expect(turn2Intent.execution.payload.session).toEqual({ mode: 'resume', sessionRef });
    expect((await flushAndCompactReportedTurns(bench)).result?.compactedIntents).toBeGreaterThanOrEqual(1);

    // Turn 3: close + reopen forces `fresh` ContextPack continuation with threadDigest referencing Turns 1 & 2.
    // Also accept a real Agent message reply on Turn 3 before settling & compacting.
    await bench.bot.closeThread(sideThreadId);
    await bench.bot.reopenThread(sideThreadId);
    const turn3Id = await bench.bot.input('ctx-3', text('third ask', 200), { threadId: sideThreadId });
    const turn3Intent = bench.bot.core.intent(turn3Id)!;
    expect(turn3Intent.execution.payload.session).toEqual({ mode: 'fresh' });
    const turn3Context = offerContext(turn3Intent.execution.payload.instruction);
    const digestTurnIds = turn3Context.threadDigest.conclusions.map((row: { turnId: string }) => row.turnId);
    expect(digestTurnIds).toContain(turn1Id);
    expect(digestTurnIds).toContain(turn2Id);

    const turn3Session = await bench.fixture.adapter.whenStarted(turn3Intent.taskId);
    turn3Session.emit({ type: 'progress', text: 'Accepted reply before compaction' });
    await turn3Session.finish({});
    await vi.waitFor(async () => {
      await bench.bot.drain();
      const t3 = bench.bot.snapshot().turns[turn3Id];
      expect(t3?.conclusion, JSON.stringify(t3)).toBeDefined();
    }, { timeout: 10_000 });
    expect(bench.bot.snapshot().turns[turn3Id], JSON.stringify({
      turn: bench.bot.snapshot().turns[turn3Id],
      terminal: bench.ledger.snapshot().executions[turn3Intent.taskId]?.terminal,
    })).toMatchObject({ status: 'succeeded', conclusion: 'succeeded', reported: true });
    const turn3Receipt = stateOf(bench.ledger.snapshot().application).replies[turn3Intent.taskId];
    expect(turn3Receipt).toBeDefined();
    const turn3ReplyMsg: AgentMessageInput = {
      ...makeMessage(tenant, deviceId, turn3Intent, 'Accepted reply before compaction', turn3Receipt!.messageId),
      payload: {
        ...makeMessage(tenant, deviceId, turn3Intent, 'Accepted reply before compaction', turn3Receipt!.messageId).payload,
        contentHash: turn3Receipt!.contentHash,
      },
    };
    expect(await bench.bot.consumeMessage(turn3ReplyMsg)).toEqual({ outcome: 'accepted' });
    await bench.bot.drain();
    const compact3 = await flushAndCompactReportedTurns(bench);
    expect(compact3.result?.compactedIntents).toBeGreaterThanOrEqual(1);
    const compactAt = bench.now();
    expect(stateOf(bench.ledger.snapshot().application).replies[turn3Intent.taskId]).toEqual(turn3Receipt);

    // Routine Turn: complete and compact so Switch dump holds both permanent caller and finite routine/slot tombstones.
    const routineSchedule = { minute: 0, hour: (new Date(compactAt).getUTCHours() + 12) % 24, tz: 'UTC' };
    const routineId = await seedRoutine(bench.bot, 'switch-routine', 'Periodic check', routineSchedule);
    bench.advance(routineOf(bench.bot, routineId).next!.availableAt - compactAt);
    await deliverRoutine(bench.bot, routineId, bench.now());
    const routineTurn = Object.values(bench.bot.snapshot().turns).find(turn => turn.source === 'routine')!;
    const routineOccurrenceKey = routineOccurrence(routineTurn);
    const routineWakeKey = bench.ledger.snapshot().occurrences[routineOccurrenceKey]!.wakeKey;
    const routineIntent = bench.bot.core.intent(routineTurn.id)!;
    const routineSession = await bench.fixture.adapter.whenStarted(routineIntent.taskId);
    routineSession.emit({ type: 'progress', text: 'Periodic check done' });
    await routineSession.finish({});
    await vi.waitFor(async () => {
      await bench.bot.drain();
      const rt = bench.bot.snapshot().turns[routineTurn.id];
      expect(rt?.conclusion, JSON.stringify(rt)).toBeDefined();
    }, { timeout: 10_000 });
    expect(bench.bot.snapshot().turns[routineTurn.id]).toMatchObject({ status: 'succeeded', conclusion: 'succeeded', reported: true });
    await bench.bot.drain();
    expect((await flushAndCompactReportedTurns(bench)).result?.compactedIntents).toBeGreaterThanOrEqual(1);
    const routineCompactAt = bench.now();

    // Switch round-trip: dumpForSwitch v2 -> loadForSwitch into empty tenant preserves tombstones and refuses tampering.
    const dump = bench.ledger.dumpForSwitch();
    expect(dump.version).toBe(2);
    expect(dump.tombstones.some(row => row.kind === 'intent' && row.identity === hash(turn3Id) && row.expiresAt === null)).toBe(true);
    expect(dump.tombstones.some(row => row.kind === 'intent' && row.identity === hash(routineTurn.id) && row.expiresAt !== null)).toBe(true);
    expect(dump.tombstones.some(row => row.kind === 'slot' && row.identity === hash(routineWakeKey) && row.expiresAt !== null)).toBe(true);
    expect(dump.tombstones.some(row => row.kind === 'application' && row.expiresAt !== null)).toBe(true);

    const switchRoot = mkdtempSync(join(tmpdir(), 'r1b-switch-target-'));
    tempRoots.push(switchRoot);
    const target = new HostLedger(join(switchRoot, 'target.sqlite'), tenant, botLedgerOptions);
    closers.push(() => target.close());
    target.loadForSwitch(dump, readBack => {
      expect(readBack).toEqual(dump);
    });
    expect(target.hasTombstone('intent', turn3Id, routineCompactAt)).toBe(true);
    expect(target.hasTombstone('intent', routineTurn.id, routineCompactAt)).toBe(true);
    expect(target.hasTombstone('slot', routineWakeKey, routineCompactAt)).toBe(true);
    const plainExecution = (execution: typeof turn3Intent.execution): ExecutionTemplate => {
      if (execution.payload.sealed !== undefined) throw new Error('Expected plain execution template');
      return execution as ExecutionTemplate;
    };
    const turn3Execution = plainExecution(turn3Intent.execution);
    const routineExecution = plainExecution(routineIntent.execution);

    expect(() => {
      target.transaction(s => enqueue(s, tenant, { key: turn3Id, source: 'user', execution: turn3Execution, waitUntil: routineCompactAt + 60_000 }));
    }).toThrow(RetiredIntentIdentityError);

    const tamperedRoot = mkdtempSync(join(tmpdir(), 'r1b-switch-tamper-'));
    tempRoots.push(tamperedRoot);
    const tamperedTarget = new HostLedger(join(tamperedRoot, 'tamper.sqlite'), tenant, botLedgerOptions);
    closers.push(() => tamperedTarget.close());
    const tamperedDump = structuredClone(dump);
    tamperedDump.body.intents[hash(turn3Id)] = structuredClone(turn3Intent);
    expect(() => tamperedTarget.loadForSwitch(tamperedDump, () => {})).toThrow(RetiredIntentIdentityError);

    // Restart & bot.recover(): body digest matches and new work continues cleanly.
    await bench.reopen();
    expect(stateOf(bench.ledger.snapshot().application).replies[turn3Intent.taskId]).toBeDefined();
    const turn4Id = await bench.turn(bench.bot.mainThreadId(), 'ctx-4', text('after restart', 200), text('still working', 200));
    expect(bench.bot.snapshot().turns[turn4Id]?.conclusion).toBe('succeeded');
    await flushAndCompactReportedTurns(bench);

    // Format mismatch refusal: K8_FORMAT is 13 (#3524 Step 4b row-based cutover), mismatched versions throw HostStoreFormatError without mutating file bytes.
    expect(K8_FORMAT).toBe(13);
    const beforeBytes = readFileSync(ledgerPath);
    for (const wrong of [K8_FORMAT - 1, K8_FORMAT + 1]) {
      expect(() => new HostLedger(ledgerPath, tenant, { ...botLedgerOptions, expectedFormats: { k8: wrong } })).toThrow(HostStoreFormatError);
    }
    expect(readFileSync(ledgerPath)).toEqual(beforeBytes);
    const legacyFile = join(switchRoot, 'k8-v10.sqlite');
    new HostLedger(legacyFile, tenant, { ...botLedgerOptions, expectedFormats: { k8: K8_FORMAT - 1 } }).close();
    expect(() => new HostLedger(legacyFile, tenant, botLedgerOptions)).toThrow(HostStoreFormatError);

    // 7-day retention replay refusal: consumeMessage returns unknown_task; retired intent keys fail closed.
    const within7d = compactAt + MIN_TOMBSTONE_RETENTION_MS - 1;
    const routineExpiry = dump.tombstones.find(row => row.kind === 'intent' && row.identity === hash(routineTurn.id))!.expiresAt!;
    const after7d = routineExpiry + 1;
    expect(await bench.bot.consumeMessage(turn3ReplyMsg)).toEqual({ outcome: 'refused', reasonCode: 'unknown_task' });
    bench.advance(within7d - bench.now());
    expect(await bench.bot.consumeMessage(turn3ReplyMsg)).toEqual({ outcome: 'refused', reasonCode: 'unknown_task' });
    expect(() => {
      bench.ledger.transaction(s => enqueue(s, tenant, { key: turn3Id, source: 'user', execution: turn3Execution, waitUntil: within7d + 60_000 }));
    }).toThrow(RetiredIntentIdentityError);
    expect(() => {
      bench.ledger.transaction(s => enqueue(s, tenant, { key: turn3Id, source: 'user', execution: turn3Execution, waitUntil: after7d + 60_000 }));
    }).toThrow(RetiredIntentIdentityError);
    expect(bench.ledger.hasTombstone('intent', turn3Id, after7d)).toBe(true);
    expect(bench.ledger.hasTombstone('intent', routineTurn.id, after7d)).toBe(false);
    expect(bench.ledger.hasTombstone('slot', routineWakeKey, after7d)).toBe(false);
    expect(() => {
      bench.ledger.transaction(s => enqueue(s, tenant, { key: routineTurn.id, source: 'routine', execution: routineExecution, waitUntil: after7d + 60_000 }));
    }).toThrow(RetiredIntentIdentityError);
    expect(turnIntentRetired(bench.ledger, bench.ledger.snapshot(), routineTurn, after7d)).toBe(true);

    // `bot.compact()` moves the schemas of the compacted Turns to the `schemas` rows, and the export carries them there.
    expect(bench.bot.snapshot().schemas[turn3Id]).toBeDefined();
    await bench.bot.compact();
    expect(bench.bot.snapshot().schemas[turn3Id]).toBeUndefined();
    expect(bench.bot.snapshot().schemas[routineTurn.id]).toBeUndefined();

    // Freeze & exportForSwitch on the compacted domain stays verifiable and keeps intent tombstones.
    await bench.bot.freezeForSwitch(deviceId, 0);
    await bench.bot.drain();
    await bench.bot.core.flushProjections(async () => {});
    const exported = await bench.bot.exportForSwitch([{ deviceId, expectedRevision: 1 }], after7d);
    expect(verifySwitchExport(exported).digest).toBe(exported.manifest.digest);
    expect(exported.tombstones.some(row => row.kind === 'intent' && row.digest === hash(turn3Id) && row.expiresAt === undefined)).toBe(true);
    expect(exported.collaboration.schemas[turn3Id]).toBeUndefined();
    expect(exported.archived.some(row => row.namespace === 'schemas' && row.id === turn3Id)).toBe(true);
    expect(DAY_MS).toBe(MIN_TOMBSTONE_RETENTION_MS / 7);
  } finally {
    await bench.close();
  }
});
