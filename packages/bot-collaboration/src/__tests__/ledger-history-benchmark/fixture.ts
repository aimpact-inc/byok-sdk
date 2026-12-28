/**
 * #3324 (R1a): a real K8 long history for the HostLedger benchmark.
 *
 * `recordHistory` drives a real BotCollaboration over the real embedded server, HTTP, daemon and SQLite HostLedger
 * (the stub runtime only answers): main-thread Turns with replies, side threads (one closed), Turns that leave pending
 * confirmation cards, projections flushed and settled roots retained the way the desktop Host retains them.
 * `expandHistory` then grows the settled history by copying one recorded Turn under new ids: its K4 intent, execution
 * and applied rows in the body (K4 keeps them until compaction, which no product runs yet), and, when the Turn was
 * retained, its K8 rows that retention moved to `host_application_row`. The ContextPack window keeps recent roots from
 * retention, so a short recording usually copies the newest main-thread Turn, which has no rows yet. The copies
 * go through `HostLedger.transaction`, so the storage format is the one the Host writes. Nothing here is a product path.
 */
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { type LedgerState, taskId } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { template } from '../../k4-fixtures.test-support';
import { testProviderOptions } from '../../provider-options.test-support';
import { BotCollaboration, type BotOptions } from '../../host';
import { botLedgerOptions } from '../../compaction';
import { RetentionRefused } from '../../retention';
import { waitForTurnEnd } from '../../../../../scripts/testing/host-turn';

export const TENANT_PRODUCT = 'host-core-test';
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecordPlan {
  /** Main-thread Turns, each with a reply. Later ones see a full ContextPack. */
  mainTurns: number;
  /** Side threads opened with one Turn each; the first is closed again. */
  sideThreads: number;
  /** Turns that each leave `cardsPerTurn` pending confirmation cards. An outcome with two or more branches is not staged. */
  cardTurns: number;
  cardsPerTurn: number;
  requestBytes: number;
  replyBytes: number;
}
// A short real recording: from a body of about 4MB the runtime starts to decline Turns (agent_home_reader_busy, see the
// #3324 report), so the recording stays below that and copies of a recorded Turn model the longer history.
export const DEFAULT_PLAN: RecordPlan = { mainTurns: 24, sideThreads: 3, cardTurns: 6, cardsPerTurn: 1, requestBytes: 600, replyBytes: 2500 };

export interface RecordedHistory {
  /** The ledger file. Open it with `botLedgerOptions` and tenant `product:host-core-test`. */
  ledgerPath: string;
  mainThreadId: string;
  sideThreadIds: string[];
  pendingCardIds: string[];
  /** A retained main-thread root recorded with a full ContextPack: the unit `expandHistory` copies. */
  templateRoot: string;
  /** Whether retention moved the template's K8 rows to `host_application_row`. */
  templateRetained: boolean;
  settledRoots: string[];
  /** Wall time of each recorded Turn and the body size after it. */
  turns: { key: string; ms: number; bodyBytes: number }[];
}

/** Deterministic text of about `bytes` bytes. */
export function text(seed: string, bytes: number): string {
  let out = '';
  for (let i = 0; out.length < bytes; i++) out += `${seed} line ${i}: ${createHash('sha256').update(`${seed}:${i}`).digest('hex').slice(0, 40)}. `;
  return out.slice(0, bytes);
}

const digest = (state: LedgerState) => createHash('sha256').update(JSON.stringify(state)).digest('hex');

export interface Bench {
  fixture: TestHost;
  options: BotOptions;
  bot: BotCollaboration;
  ledger: HostLedger;
  now(): number;
  advance(ms: number): void;
  /** Runs one Turn to its end: waits for its session, sends the reply, submits `outcome`. */
  turn(threadId: string, key: string, request: string, reply: string, outcome?: unknown): Promise<string>;
  /**
   * Closes the Host and the ledger and opens both again on the same file. Throws unless the reopened file reads back the
   * body the closed Host left; recovery may then commit its own repairs.
   */
  reopen(): Promise<void>;
  close(): Promise<void>;
}

export async function openBench(): Promise<Bench> {
  let bot!: BotCollaboration;
  // Real time plus the offsets `advance` adds: K4 and the daemon read the wall clock, so the Host must not stand still.
  let offset = 0;
  const fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions, consume: (wake, signal) => bot.consume(wake, signal),
    agentMessage: { consume: input => bot.consumeMessage(input) } });
  const base = template(fixture.deviceId);
  const options: BotOptions = { ...testProviderOptions(), botId: 'main', connector: { start: () => {} }, dreaming: false, now: () => Date.now() + offset,
    execution: { ...base, agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'k8-3324' }, payload: { ...base.payload,
      messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 } } } };
  let ledger: HostLedger = fixture.ledger;
  let own: HostLedger | undefined;
  bot = new BotCollaboration(fixture.server, ledger, options);
  // Sessions the Host starts on its own (thread reports, action results) get a short reply and an empty outcome, so a
  // queued Turn behind them can run. A session counts as the Host's own once it has waited half a second unclaimed.
  const claimed = new Set<string>(), seen = new Map<string, number>();
  const responder = setInterval(() => {
    for (const [taskId, session] of fixture.adapter.sessions) {
      if (claimed.has(taskId)) continue;
      const first = seen.get(taskId);
      if (first === undefined) { seen.set(taskId, performance.now()); continue; }
      if (performance.now() - first < 500) continue;
      claimed.add(taskId);
      session.emit({ type: 'progress', text: text(`auto ${taskId}`, 300) });
      void session.finish({});
    }
  }, 100);
  const bench: Bench = {
    fixture, options, get bot() { return bot; }, get ledger() { return ledger; },
    now: () => Date.now() + offset, advance(ms) { offset += ms; },
    async turn(threadId, key, request, reply, outcome = {}) {
      const turnId = await bot.input(key, request, { threadId });
      const taskId = bot.core.intent(turnId)?.taskId;
      if (!taskId) throw new Error(`Turn ${key} has no K4 intent`);
      claimed.add(taskId);
      await bot.drain();
      const session = await Promise.race([fixture.adapter.whenStarted(taskId),
        new Promise<never>((_, reject) => {
          const started = performance.now();
          const poll = setInterval(() => {
            if (!bot.core.intent(turnId)?.conclusion && performance.now() - started < 120_000) return;
            clearInterval(poll);
          const intent = bot.core.intent(turnId), turn = bot.snapshot().turns[turnId];
          reject(new Error(`Turn ${key} did not start: ${JSON.stringify({ phase: intent?.phase, attempts: intent?.attempts, preparationError: intent?.preparationError,
            conclusion: intent?.conclusion, status: turn?.status, blockedReason: turn?.blockedReason, failure: turn?.failure,
            terminal: (ledger.snapshot() as { executions?: Record<string, { terminal?: { envelope?: { type?: string; payload?: { code?: string; reason?: string } } } }> })
              .executions?.[taskId]?.terminal?.envelope })}`));
          }, 10_000); // Rare: each check is a full snapshot read, which would otherwise count against the measured Turn.
          poll.unref();
          void fixture.adapter.whenStarted(taskId).then(() => clearInterval(poll), () => clearInterval(poll));
        })]);
      session.emit({ type: 'progress', text: reply });
      await session.finish(outcome);
      await waitForTurnEnd(bot, turnId, AbortSignal.timeout(120_000));
      await bot.drain();
      return turnId;
    },
    async reopen() {
      await bot.close();
      const left = digest(ledger.snapshot());
      own?.close();
      ledger = own = new HostLedger(path.join(fixture.root, 'host.sqlite'), fixture.ledger.tenant, botLedgerOptions);
      if (digest(ledger.snapshot()) !== left) throw new Error('The reopened ledger reads back another body');
      bot = new BotCollaboration(fixture.server, ledger, options);
      await bot.recover();
    },
    async close() { clearInterval(responder); await bot.close(); own?.close(); await fixture.close(); },
  };
  return bench;
}

/** Records the real history on `bench`. */
export async function recordHistory(bench: Bench, plan: RecordPlan = DEFAULT_PLAN, progress?: (line: string) => void): Promise<RecordedHistory> {
  const { bot } = bench;
  const mainThreadId = bot.mainThreadId();
  const roots: string[] = [];
  const reply = (seed: string) => text(`reply ${seed}`, plan.replyBytes);
  const turns: RecordedHistory['turns'] = [];
  const timed = async (threadId: string, key: string, request: string, answer: string, outcome?: unknown) => {
    const started = performance.now();
    const id = await bench.turn(threadId, key, request, answer, outcome);
    turns.push({ key, ms: Math.round(performance.now() - started), bodyBytes: Buffer.byteLength(JSON.stringify(bench.ledger.snapshot())) });
    progress?.(`${key} ${turns.at(-1)!.ms}ms ${turns.at(-1)!.bodyBytes}B`);
    return id;
  };
  for (let i = 0; i < plan.mainTurns; i++) {
    bench.advance(60_000);
    roots.push(await timed(mainThreadId, `main-${i}`, text(`request main ${i}`, plan.requestBytes), reply(`main ${i}`)));
  }
  const sideThreadIds: string[] = [];
  for (let i = 0; i < plan.sideThreads; i++) {
    bench.advance(60_000);
    const threadId = await bot.openThread('main', { requestId: `side-${i}`, title: `Side thread ${i}` });
    sideThreadIds.push(threadId);
    roots.push(await timed(threadId, `side-${i}`, text(`request side ${i}`, plan.requestBytes), reply(`side ${i}`)));
  }
  if (sideThreadIds[0]) await bot.closeThread(sideThreadIds[0]);
  // A main-thread Turn offers no `confirmable_action`; an owner work thread does.
  const cardThreadId = plan.cardTurns ? await bot.openThread('main', { requestId: 'cards', title: 'Drafts to confirm' }) : undefined;
  for (let i = 0; i < plan.cardTurns; i++) {
    bench.advance(60_000);
    const actions = Array.from({ length: plan.cardsPerTurn }, (_, j) => ({ action: 'send_message', summary: `Send draft ${i}.${j}`,
      draft: { text: text(`draft ${i}.${j}`, 200) } }));
    await timed(cardThreadId!, `card-${i}`, text(`request card ${i}`, plan.requestBytes), reply(`card ${i}`), { confirmable_action: actions });
  }
  await bot.core.flushProjections(async () => {});
  const settledRoots: string[] = [];
  for (const root of roots) {
    try {
      await bot.retain({ acknowledgedRoots: [root], now: bench.now(), retentionMs: RETENTION_MS });
      settledRoots.push(root);
    } catch (error) {
      if (error instanceof RetentionRefused && error.code === 'protected_root') { progress?.(`kept ${root}: ${error.message}`); continue; }
      throw error;
    }
  }
  const pendingCardIds = Object.values(bot.snapshot().cards).filter(card => card.state === 'pending').map(card => card.id);
  // The last retained main-thread root saw the fullest ContextPack the plan builds.
  // Without one (a plan too short to leave the ContextPack window), the newest main-thread root: its K4 rows only.
  const retained = [...settledRoots].reverse().find(root => roots.indexOf(root) < plan.mainTurns);
  const templateRoot = retained ?? roots[plan.mainTurns - 1];
  if (!templateRoot) throw new Error('No main-thread root to copy');
  return { ledgerPath: path.join(bench.fixture.root, 'host.sqlite'), mainThreadId, sideThreadIds, pendingCardIds, templateRoot, templateRetained: retained !== undefined, settledRoots, turns };
}

interface Unit {
  /** The template Turn id (its K4 intent key). */
  root: string;
  /** The generations of its K4 executions. */
  generations: number[];
  intents: Record<string, unknown>; executions: Record<string, unknown>; applied: Record<string, true>;
  rows: { namespace: string; id: string; value: string; expiresAt: number | null }[];
}

/** The identifiers of a copy `n` of the template, in the order of `identifiers(unit.root, ...)`. */
function identifiers(key: string, generations: number[]): string[] {
  return [key, hash(key), ...generations.map(generation => taskId(key, generation))];
}

/** The K4 and K8 rows of one retained root, read from the ledger file. */
export function unitOf(ledgerPath: string, state: LedgerState, root: string): Unit {
  const intentId = hash(root);
  if (!state.intents[intentId]) throw new Error(`Template root ${root} has no K4 intent`);
  const generations: number[] = [];
  for (let generation = 0; generation < 16; generation++) if (state.executions[taskId(root, generation)]) generations.push(generation);
  if (!generations.length) throw new Error(`Template root ${root} has no K4 execution`);
  const ids = identifiers(root, generations);
  // By key only: a later Turn's ContextPack names this root in its value, and that row belongs to the later Turn.
  const pick = <T>(rows: Record<string, T>) => Object.fromEntries(Object.entries(rows).filter(([key]) => ids.some(id => key.includes(id))));
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const rows = (db.prepare(
      "SELECT substr(area, 5) AS namespace, key AS id, body AS value, wake AS expiresAt FROM extension_rows WHERE area LIKE 'app.%'",
    ).all() as Unit['rows'])
      .filter(row => ids.some(id => row.id.includes(id)));
    return { root, generations, intents: pick(state.intents), executions: pick(state.executions), applied: pick(state.applied), rows };
  } finally { db.close(); }
}

function replaceAll(value: string, ids: string[], next: string[]): string {
  let out = value;
  ids.forEach((id, i) => { out = out.split(id).join(next[i]!); });
  return out;
}

/** The Turn id of copy `n`: the same shape as a recorded id. */
export function copyRoot(unit: Pick<Unit, 'root'>, n: number): string { return hash(['ledger-history-3324', n, unit.root]).slice(0, unit.root.length); }

/** Adds copies `from` to `to - 1` of the unit. One transaction per batch, like a Host that settles Turns in bursts. */
export function expandHistory(ledger: HostLedger, unit: Unit, from: number, to: number, batch = 200): void {
  const ids = identifiers(unit.root, unit.generations);
  for (let start = from; start < to; start += batch) {
    const end = Math.min(to, start + batch);
    ledger.transaction((state, rows) => {
      for (let n = start; n < end; n++) {
        const next = identifiers(copyRoot(unit, n), unit.generations);
        const copy = <T>(source: Record<string, T>, target: Record<string, T>) => {
          for (const [key, value] of Object.entries(source)) target[replaceAll(key, ids, next)] = JSON.parse(replaceAll(JSON.stringify(value), ids, next));
        };
        copy(unit.intents, state.intents as Record<string, unknown>);
        copy(unit.executions, state.executions as Record<string, unknown>);
        copy(unit.applied, state.applied);
        for (const row of unit.rows) {
          rows.put(row.namespace, replaceAll(row.id, ids, next), JSON.parse(replaceAll(row.value, ids, next)), row.expiresAt ?? undefined);
        }
      }
    });
  }
}

/** Copies the ledger file (and its WAL, checkpointed first) for reuse, for example by #3327. */
export async function saveSample(ledgerPath: string, target: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const db = new DatabaseSync(ledgerPath);
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.prepare('VACUUM INTO ?').run(target); } finally { db.close(); }
}
