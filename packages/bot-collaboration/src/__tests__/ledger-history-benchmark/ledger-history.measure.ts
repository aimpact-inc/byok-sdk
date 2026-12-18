/**
 * #3324 (R1a): HostLedger read and write amplification under a real K8 long history.
 *
 * Run: `cd packages/bot-collaboration && npx vitest run --config src/__tests__/ledger-history-benchmark/ledger-history.vitest.ts` (not part of `bun run test`; the K8 manifest scripts are a reviewed shape).
 * Env: LEDGER_HISTORY_LEVELS (settled Turns, default `0,100,300,1000`), LEDGER_HISTORY_SAMPLES (default 20),
 * LEDGER_HISTORY_PLAN (JSON overrides of `DEFAULT_PLAN`), LEDGER_HISTORY_OUT (results JSON, default `<tmp>/ledger-history-3324/results.json`), LEDGER_HISTORY_SAMPLE_DIR
 * (when set, the recorded ledger and each level's ledger are saved there for reuse, for example by #3327).
 */
import { appendFileSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { HostLedger, type LedgerState } from '@byok-sdk/server/execution-core';
import { stateOf } from '../../model';
import { DEFAULT_PLAN, expandHistory, openBench, recordHistory, saveSample, text, unitOf, type Bench } from './fixture';

const levels = (process.env.LEDGER_HISTORY_LEVELS ?? '0,100,300,1000').split(',').map(Number);
const samples = Number(process.env.LEDGER_HISTORY_SAMPLES ?? 20);
const out = process.env.LEDGER_HISTORY_OUT ?? path.join(tmpdir(), 'ledger-history-3324', 'results.json');
const sampleDir = process.env.LEDGER_HISTORY_SAMPLE_DIR;
const plan = { ...DEFAULT_PLAN, ...JSON.parse(process.env.LEDGER_HISTORY_PLAN ?? '{}') as Partial<typeof DEFAULT_PLAN> };

/** Counts K4 ledger reads and commits on every HostLedger, nested snapshots of a transaction excluded. */
const counter = { snapshots: 0, snapshotMs: 0, transactions: 0, transactionMs: 0, applyMs: 0 };
const proto = HostLedger.prototype as unknown as Record<'snapshot' | 'transaction', (...args: unknown[]) => unknown>;
const snapshot = proto.snapshot, transaction = proto.transaction;
let depth = 0;
proto.snapshot = function (this: HostLedger, ...args: unknown[]) {
  const started = performance.now();
  try { return snapshot.apply(this, args); } finally { if (!depth) { counter.snapshots++; counter.snapshotMs += performance.now() - started; } }
};
proto.transaction = function (this: HostLedger, apply: unknown) {
  const started = performance.now();
  depth++;
  const timed = (...args: unknown[]) => { const at = performance.now(); try { return (apply as (...a: unknown[]) => unknown)(...args); } finally { counter.applyMs += performance.now() - at; } };
  try { return transaction.call(this, timed); } finally { depth--; counter.transactions++; counter.transactionMs += performance.now() - started; }
};

interface OpStats { ms: Stats; snapshots: number; snapshotMs: number; transactions: number; transactionMs: number; applyMs: number; loopMaxMs: number }
interface Stats { n: number; p50: number; p95: number; max: number; mean: number }
function stats(values: number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b), at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  return { n: values.length, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1]!, mean: values.reduce((a, b) => a + b, 0) / values.length };
}
const round = (value: number) => Math.round(value * 100) / 100;

/** Times `op` `n` times after `warmup` runs; the counters are per run. */
async function measure(n: number, op: (i: number) => Promise<unknown> | unknown, warmup = 3): Promise<OpStats> {
  for (let i = 0; i < warmup; i++) await op(-1 - i);
  const ms: number[] = [];
  Object.assign(counter, { snapshots: 0, snapshotMs: 0, transactions: 0, transactionMs: 0, applyMs: 0 });
  const loop = monitorEventLoopDelay({ resolution: 1 }); loop.enable();
  for (let i = 0; i < n; i++) { const started = performance.now(); await op(i); ms.push(performance.now() - started); }
  loop.disable();
  const per = (value: number) => round(value / n);
  return { ms: stats(ms), snapshots: per(counter.snapshots), snapshotMs: per(counter.snapshotMs), transactions: per(counter.transactions),
    transactionMs: per(counter.transactionMs), applyMs: per(counter.applyMs), loopMaxMs: round(loop.max / 1e6) };
}

/** The costs one K4 commit pays for this body, measured on a scratch copy with the Host's pragmas. */
function components(body: string, scratchDir: string, n: number) {
  const parse: number[] = [], stringify: number[] = [], clone: number[] = [], write: number[] = [];
  let state = JSON.parse(body) as LedgerState;
  for (let i = 0; i < n; i++) {
    let at = performance.now(); state = JSON.parse(body) as LedgerState; parse.push(performance.now() - at);
    at = performance.now(); JSON.stringify(state); stringify.push(performance.now() - at);
    at = performance.now(); structuredClone(state.application); clone.push(performance.now() - at);
  }
  const file = path.join(scratchDir, `scratch-${body.length}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO t VALUES (?, ?)').run('k', body);
  const update = db.prepare('UPDATE t SET body=? WHERE id=?');
  for (let i = 0; i < n; i++) {
    const at = performance.now(); db.exec('BEGIN IMMEDIATE'); update.run(body, 'k'); db.exec('COMMIT'); write.push(performance.now() - at);
  }
  const pageSize = Number((db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size);
  const autocheckpoint = Number((db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint);
  db.close();
  const pages = Math.ceil(Buffer.byteLength(body) / pageSize);
  return { parse: stats(parse), stringify: stats(stringify), cloneApplication: stats(clone), updateCommit: stats(write), pageSize, autocheckpoint,
    bodyPages: pages, commitsPerCheckpoint: round(autocheckpoint / pages) };
}

function breakdown(state: LedgerState) {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');
  const top = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, size(value)]));
  const collaboration = Object.fromEntries(Object.entries(stateOf(state.application)).map(([key, value]) => [key, size(value)]));
  return { bodyBytes: size(state), counts: { intents: Object.keys(state.intents).length, executions: Object.keys(state.executions).length,
    applied: Object.keys(state.applied).length, outbox: Object.keys(state.outbox).length }, top, collaboration };
}

function applicationRows(ledgerPath: string): { rows: number; bytes: number } {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try { return db.prepare('SELECT count(*) AS rows, coalesce(sum(length(body)), 0) AS bytes FROM host_application_row').get() as { rows: number; bytes: number }; } finally { db.close(); }
}
async function walBytes(ledgerPath: string): Promise<number> { try { return (await stat(`${ledgerPath}-wal`)).size; } catch { return 0; } }

it('measures HostLedger under a real K8 long history', { timeout: 6 * 60 * 60_000 }, async () => {
  const bench: Bench = await openBench();
  const scratch = path.join(path.dirname(out), 'scratch');
  await mkdir(scratch, { recursive: true });
  try {
    const recordStarted = performance.now();
    await mkdir(path.dirname(out), { recursive: true });
    const log = (line: string) => appendFileSync(`${out}.log`, `${new Date().toISOString()} ${line}\n`);
    const history = await recordHistory(bench, plan, log);
    const recordMs = performance.now() - recordStarted;
    const recorded = bench.ledger.snapshot();
    if (sampleDir) await saveSample(history.ledgerPath, path.join(sampleDir, 'recorded.sqlite'));
    const unit = unitOf(history.ledgerPath, recorded, history.templateRoot);
    const unitBytes = Buffer.byteLength(JSON.stringify([unit.intents, unit.executions, unit.applied]));
    const results: unknown[] = [];
    const cards = [...history.pendingCardIds];
    let copies = 0, turns = 0;
    for (const level of levels) {
      log(`level ${level}`);
      expandHistory(bench.ledger, unit, copies, level); copies = Math.max(copies, level);
      const restart = await measure(Math.min(samples, 3), () => bench.reopen(), 1);
      log('snapshots');
      const state = bench.ledger.snapshot();
      const body = JSON.stringify(state);
      const ledgerSnapshot = await measure(samples, () => bench.ledger.snapshot());
      const botSnapshot = await measure(samples, () => bench.bot.snapshot());
      log('markThreadViewed');
      const viewed: number[] = [];
      const markViewed = await measure(samples, async () => { viewed.push(await bench.bot.markThreadViewed(history.mainThreadId)); });
      log('decide');
      const levelCards = cards.splice(0, Math.max(1, Math.floor(history.pendingCardIds.length / levels.length)));
      const decide = levelCards.length ? await measure(levelCards.length, async i => { if (i >= 0) await bench.bot.decide(levelCards[i]!, 'rejected'); }, 0) : undefined;
      log('turns');
      // A Turn costs hundreds of body reads, so the large levels take fewer.
      const turnSamples = Math.min(samples, level >= 1000 ? 2 : level >= 300 ? 3 : 5);
      // A Turn the runtime declines is a result at this size, not a benchmark error: keep its time and reason and go on.
      const turnFailures: { key: string; ms: number; error: string }[] = [];
      const input = await measure(turnSamples, async () => {
        const key = `bench-turn-${turns++}`;
        const started = performance.now();
        try {
          await bench.turn(history.mainThreadId, key, text(`request ${key}`, plan.requestBytes), text(`reply ${key}`, plan.replyBytes));
        } catch (error) {
          turnFailures.push({ key, ms: round(performance.now() - started), error: String(error).slice(0, 600) });
          log(`turn ${key} failed`);
        }
      }, 1);
      log('readback');
      // Read back what the operations committed after a restart.
      await bench.reopen();
      const after = bench.bot.snapshot();
      expect(after.threadViews?.[history.mainThreadId]).toBeDefined();
      for (const id of levelCards) expect(after.cards[id]?.state).toBe('rejected');
      const wal = await walBytes(history.ledgerPath);
      if (sampleDir) await saveSample(history.ledgerPath, path.join(sampleDir, `level-${level}.sqlite`));
      const result = { level, settledCopies: copies, ...breakdown(state), applicationRows: applicationRows(history.ledgerPath), walBytes: wal,
        operations: { restart, ledgerSnapshot, botSnapshot, markThreadViewed: markViewed, decideCard: decide, turn: input }, turnFailures,
        components: components(body, scratch, Math.min(samples, 10)) };
      results.push(result);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify({ plan, recordMs, templateRoot: history.templateRoot, templateRetained: history.templateRetained, retainedRoots: history.settledRoots.length, unitBytes, unitRows: unit.rows.length,
        recorded: breakdown(recorded), recordedTurns: history.turns, results }, null, 2));
      log(`level ${level} done`);
    }
    // Would wiring the existing K4 compaction bound the body? Compact every settled, retained Turn intent.
    const state = bench.ledger.snapshot();
    const collaboration = stateOf(state.application);
    const keys = Object.values(state.intents).filter(intent => intent.phase === 'settled' && !collaboration.turns[intent.key]).map(intent => intent.key);
    let compaction: unknown;
    try {
      const started = performance.now();
      const result = bench.ledger.compact({ acknowledgedIntentKeys: keys, now: bench.now(), tombstoneRetentionMs: 7 * 24 * 60 * 60 * 1000 });
      compaction = { keys: keys.length, ms: round(performance.now() - started), ...result };
    } catch (error) { compaction = { keys: keys.length, refused: String(error) }; }
    const afterCompact = await measure(Math.min(samples, 5), () => bench.bot.markThreadViewed(history.mainThreadId));
    await writeFile(out, JSON.stringify({ plan, recordMs, templateRoot: history.templateRoot, templateRetained: history.templateRetained, retainedRoots: history.settledRoots.length, unitBytes, unitRows: unit.rows.length,
      recorded: breakdown(recorded), recordedTurns: history.turns, results, compaction: { ...(compaction as object), markThreadViewedAfter: afterCompact,
        bodyBytesAfter: Buffer.byteLength(JSON.stringify(bench.ledger.snapshot())) } }, null, 2));
  } finally { await bench.close(); }
});
