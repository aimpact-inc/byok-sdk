/**
 * R9 verification (#3350, ADR-0018, ADR-0019) against real embedded SQLite
 * durable stores + in-memory `LiveProgressBuffer`:
 * 1. Mid-batch `progress` offset + interleaved `await_approval` + paginated
 *    `steer_refused` `te2.` cursor resume, plus durable resume across SQLite
 *    restart (`events_truncated` for ephemeral live progress per ADR-0018) and
 *    fail-closed `cursor_unknown` for cross-task, malformed, and ahead-of-log
 *    cursors.
 * 2. Eviction (`maxEntriesPerTask` and `maxBytesPerTask`), generation-change
 *    (restart), and buffer-eviction gaps -> single `events_truncated` marker at
 *    `floor`, contrasted with fresh read and `{ from: 'state' }`.
 * 3. `Cancelled`, `Failed`, and `Complete` terminal ordering/drain and
 *    immediate `iterator.return()` release.
 * 4. Single-writer exclusivity + wake-less isolated-reader catch-up latency
 *    modeling multi-instance / Hyperdrive deployments without Postgres LISTEN.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type TaskEventsWake } from '@byok-sdk/store';
import { pendingApproval } from '@byok-sdk/store/internal';
import {
  DEFAULT_TASK_EVENTS_WAKE_FALLBACK_MS,
  createInProcessTaskEventsWake,
} from '../../../store/src/stores/in-process-wake.js';
import { createWebCrypto } from '../auth/web-crypto.js';
import { contentHash, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import type { MutableClock } from '../../../store/src/stores.js';
import { type AgentEventOrUnknown, createEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { readSteerRefusalReason } from '@byok-sdk/wire/internal';
import {
  createByokServer,
  createHmacTokenSigner,
  TaskEventsUnavailableError,
  type ByokServer,
  type ServerTaskEvent,
  type TaskEventEntry,
} from '../server';
import { LiveProgressBuffer, type LiveProgressBufferOptions } from '../live-progress';
import { TaskEventRelay } from '../relay';
import { toTaskSnapshot } from '../snapshot';
import {
  SqliteOwnershipError,
  isSqliteAvailable,
  openSqliteDatabase,
} from '@byok-sdk/store/sqlite';
import {
  type SqliteEmbeddedStores,
  createSqliteEmbeddedStores,
} from '../../../store/src/stores/sqlite/index.js';
import { readTaskEvents, type TaskEventFacts, type TaskEventSources } from '../task-events';
import {
  connectFakeDaemonLongPoll,
  startServer,
  stopServer,
  TEST_CLAIMED_EXECUTOR,
} from './test-support';

const describeSqlite = (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') ? describe : describe.skip;

const PRODUCT_ID = 'r9-task-events';
const TENANT = tenantId(`product:${PRODUCT_ID}`);
const DEVICE_ID = 'device-r9';
const AGENT_REF = { agentId: 'agent-r9', profileRevision: 'rev-1' } as const;
const EXECUTION_CAPABILITIES = [
  'agent-home-contract',
  'agent-egress-policy',
  'agent-egress-reliable-ack',
  'agent-egress-fresh-session',
  'terminal-projection-selection',
];

type DecodedCursor = [
  taskId: string,
  generation: string | null,
  revision: number,
  offset: number,
  approval: number,
  steer: number,
  state: string | null,
];

function decodeTe2(cursor: string): DecodedCursor {
  expect(cursor.startsWith('te2.')).toBe(true);
  return JSON.parse(Buffer.from(cursor.slice(4), 'base64url').toString('utf8')) as DecodedCursor;
}

function encodeTe2(body: unknown): string {
  return `te2.${Buffer.from(JSON.stringify(body)).toString('base64url')}`;
}

function unknownCursor(taskId: string) {
  return { name: 'TaskEventsUnavailableError', taskId, reason: 'cursor_unknown' };
}

function progressTexts(events: readonly ServerTaskEvent[]): string[] {
  return events.flatMap((event) => (
    event.kind === 'agent' && event.event.type === 'progress' && typeof event.event.text === 'string'
      ? [event.event.text]
      : []
  ));
}

function progressEvents(texts: readonly string[]): AgentEventOrUnknown[] {
  return texts.map((text): AgentEventOrUnknown => ({ type: 'progress', text }));
}

function emitProgress(stores: SqliteEmbeddedStores, liveProgress: LiveProgressBuffer, taskId: string, texts: readonly string[]): void {
  liveProgress.pushProgress(taskId, progressEvents(texts));
  stores.taskEventsWake.changed(TENANT, taskId);
}

function emitArtifact(stores: SqliteEmbeddedStores, liveProgress: LiveProgressBuffer, taskId: string, name: string): void {
  liveProgress.pushArtifact(taskId, {
    name,
    contentType: 'text/plain',
    inline: Buffer.from(`artifact:${name}`).toString('base64'),
  });
  stores.taskEventsWake.changed(TENANT, taskId);
}

function sqliteEventSources(stores: SqliteEmbeddedStores, liveProgress: LiveProgressBuffer): TaskEventSources {
  return {
    async readFacts(taskId): Promise<TaskEventFacts | undefined> {
      const attempt = await stores.cloud.tasks.get(TENANT, taskId);
      if (attempt === undefined) return undefined;
      const head = await stores.cloud.approvals.read(TENANT, taskId);
      const pending = pendingApproval(head);
      const snapshot = toTaskSnapshot(attempt, pending, undefined, undefined);
      if (pending === undefined) return { state: snapshot.state, at: snapshot.updatedAt };
      const request: ServerTaskEvent | undefined = pending.summary === undefined
        ? undefined
        : { kind: 'await_approval', summary: pending.summary, approvalId: pending.approvalId };
      return {
        state: snapshot.state,
        at: snapshot.updatedAt,
        approval: { revision: pending.revision, ...(request === undefined ? {} : { request }) },
      };
    },
    readLiveProgress(taskId, after) {
      return liveProgress.read(taskId, after);
    },
    liveGeneration() {
      return liveProgress.generation;
    },
    async readSteerRefusals(taskId, afterRevision, limit) {
      const rows = await stores.cloud.steerRefusals.list(TENANT, { taskId, afterRevision, limit });
      return rows.map((row) => ({
        messageId: row.steerMessageId,
        reason: readSteerRefusalReason(row.reason),
        at: row.recordedAt,
        revision: row.revision,
      }));
    },
  };
}

function openReader(
  stores: SqliteEmbeddedStores,
  liveProgress: LiveProgressBuffer,
  taskId: string,
  options: { after?: string; from?: 'state'; signal?: AbortSignal; wake?: TaskEventsWake } = {},
) {
  const relay = new TaskEventRelay();
  const shutdown = new AbortController();
  const iter = readTaskEvents(
    {
      relay,
      tenant: TENANT,
      sources: sqliteEventSources(stores, liveProgress),
      wake: options.wake ?? stores.taskEventsWake,
      shutdown: shutdown.signal,
    },
    taskId,
    {
      ...(options.after === undefined ? {} : { after: options.after }),
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  )[Symbol.asyncIterator]();
  return { iter, relay, shutdown };
}

async function take(reader: AsyncIterator<TaskEventEntry>, count: number): Promise<TaskEventEntry[]> {
  const out: TaskEventEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const next = await reader.next();
    if (next.done) throw new Error(`feed ended after ${out.length} of ${count} entries`);
    out.push(next.value);
  }
  return out;
}

async function collectAll(reader: AsyncIterator<TaskEventEntry>): Promise<TaskEventEntry[]> {
  const out: TaskEventEntry[] = [];
  for (;;) {
    const next = await reader.next();
    if (next.done) return out;
    out.push(next.value);
  }
}

async function registerAndStartTask(stores: SqliteEmbeddedStores, taskId: string, ensureDevice = true): Promise<void> {
  if (ensureDevice) {
    await stores.cloud.devices.register(TENANT, {
      deviceId: DEVICE_ID,
      productId: PRODUCT_ID,
      deviceName: 'r9-dev',
      devicePublicKey: 'test-key',
      proofKeyId: 'proof-1',
      proofKeyEpoch: 1,
      expectedDeviceDigest: null,
    });
  }
  await stores.cloud.tasks.reserveAgentOffer(TENANT, { taskId, deviceId: DEVICE_ID, agentRef: AGENT_REF });
  await stores.cloud.tasks.claim(TENANT, { taskId, deviceId: DEVICE_ID, executor: TEST_CLAIMED_EXECUTOR });
  await stores.cloud.tasks.recordStatus(TENANT, { taskId, status: 'running', agentRef: AGENT_REF });
}

async function requestCancel(stores: SqliteEmbeddedStores, taskId: string, reason: string): Promise<void> {
  const proposedMessageId = globalThis.crypto.randomUUID();
  await stores.cloud.cancellations.request(TENANT, {
    taskId,
    proposedMessageId,
    reason,
    materialize: (seq, messageId) => {
      const body = encodeEnvelope(createEnvelope('task.cancel', { reason }, { id: messageId, taskId, seq }));
      const digest = createHash('sha256').update(body, 'utf8').digest('hex');
      return { body, bodyHash: contentHash(`sha256:${digest}`), byteSize: BigInt(Buffer.byteLength(body, 'utf8')) };
    },
  });
}

function stats(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!;
  const round = (v: number) => Number(v.toFixed(2));
  return {
    count: sorted.length,
    minMs: round(sorted[0]!),
    p50Ms: round(pick(0.5)),
    p95Ms: round(pick(0.95)),
    maxMs: round(sorted.at(-1)!),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describeSqlite('R9 SQLite task-event cursors, gaps, terminal drain, and catch-up (#3350)', () => {
  const tempDirs: string[] = [];
  const openStores = new Set<SqliteEmbeddedStores>();
  let httpServer: HttpServer | undefined;
  let byok: ByokServer | undefined;

  afterEach(async () => {
    await byok?.close();
    byok = undefined;
    if (httpServer !== undefined) {
      await stopServer(httpServer);
      httpServer = undefined;
    }
    for (const store of [...openStores]) {
      openStores.delete(store);
      await store.close();
    }
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeDb(prefix: string): { path: string; clock: MutableClock; open: () => SqliteEmbeddedStores } {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    const path = join(dir, 'sdk.sqlite');
    const clock = createMutableClock(new Date('2026-12-19T00:00:00.000Z'));
    return {
      path,
      clock,
      open: () => {
        const stores = createSqliteEmbeddedStores({ path }, { clock, crypto: createWebCrypto() });
        void stores.core.quota.writeEntitlement(TENANT, {
          version: 1n,
          hardLimitBytes: 100_000_000n,
          maxObjectBytes: 10_000_000n,
          maxInlineBytes: 1_000_000n,
          mailboxLimitBytes: 10_000_000n,
          retentionPolicyId: 'r9',
        });
        openStores.add(stores);
        return stores;
      },
    };
  }

  async function closeStore(stores: SqliteEmbeddedStores): Promise<void> {
    openStores.delete(stores);
    await stores.close();
  }

  it('resumes mid-batch progress offsets with interleaved await_approval and paginated steer_refused, and preserves durable state across SQLite restart', async () => {
    const db = makeDb('byok-r9-resume-');
    let stores = db.open();
    let liveProgress = new LiveProgressBuffer();
    const taskId = 'multi-source';
    await registerAndStartTask(stores, taskId);

    emitProgress(stores, liveProgress, taskId, ['c1', 'c2', 'c3', 'c4']);
    emitArtifact(stores, liveProgress, taskId, 'draft.txt');
    emitProgress(stores, liveProgress, taskId, ['c5', 'c6', 'c7', 'c8']);

    const initial = openReader(stores, liveProgress, taskId);
    const prefix = await take(initial.iter, 3);
    await initial.iter.return!();
    expect(prefix.map((entry) => entry.event)).toEqual([
      { kind: 'state', state: 'Running', at: expect.any(String) },
      { kind: 'agent', event: { type: 'progress', text: 'c1' } },
      { kind: 'agent', event: { type: 'progress', text: 'c2' } },
    ]);
    const cursorAtC2 = prefix[2]!.cursor;
    expect(decodeTe2(cursorAtC2)).toEqual([taskId, expect.any(String), 0, 2, 0, 0, 'Running']);

    // Interleave an unresolved HeadApproval and 105 steer refusals (exceeding STEER_REFUSAL_PAGE = 100).
    const approvalResult = await stores.cloud.approvals.awaitApproval(TENANT, {
      taskId,
      approvalId: 'appr-1',
      sourceEnvelopeId: `${taskId}-appr-1`,
      summary: 'Deploy draft?',
    });
    expect(approvalResult.outcome).toBe('committed');
    if (approvalResult.outcome !== 'committed') throw new Error('expected committed approval');
    const approvalRevision = approvalResult.record.revision;
    const refusalCount = 105;
    for (let i = 1; i <= refusalCount; i += 1) {
      db.clock.advance(10);
      await stores.cloud.steerRefusals.record(TENANT, {
        taskId,
        steerMessageId: `steer-${String(i).padStart(3, '0')}`,
        reason: 'steer_unsupported',
        deviceId: DEVICE_ID,
      });
    }

    const resumed = openReader(stores, liveProgress, taskId, { after: cursorAtC2 });
    // Expect: await_approval + 105 steer_refused + AwaitApproval state + c3 + c4 + artifact + c5..c8 = 114 entries.
    const afterC2 = await take(resumed.iter, 114);
    await resumed.iter.return!();

    expect(afterC2[0]!.event).toEqual({ kind: 'await_approval', summary: 'Deploy draft?', approvalId: 'appr-1' });
    const refusalEntries = afterC2.slice(1, 1 + refusalCount);
    expect(refusalEntries.map((entry) => entry.event.kind === 'steer_refused' ? entry.event.messageId : null))
      .toEqual(Array.from({ length: refusalCount }, (_, i) => `steer-${String(i + 1).padStart(3, '0')}`));
    expect(afterC2[1 + refusalCount]!.event).toMatchObject({ kind: 'state', state: 'AwaitApproval' });

    const allProgress = [...progressTexts(prefix.map((e) => e.event)), ...progressTexts(afterC2.map((e) => e.event))];
    expect(allProgress).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
    expect(afterC2.filter((e) => e.event.kind === 'artifact')).toHaveLength(1);

    // Resuming from steer-050 preserves log offset=2 inside batch rev 1 and approval revision.
    const cursorAtSteer50 = refusalEntries[49]!.cursor;
    expect(decodeTe2(cursorAtSteer50)).toEqual([taskId, expect.any(String), 0, 2, approvalRevision, 50, 'Running']);

    const cursorAtSteer100 = refusalEntries[99]!.cursor;
    const cursorAtC6 = afterC2.find((e) => e.event.kind === 'agent' && e.event.event.type === 'progress' && e.event.event.text === 'c6')!.cursor;
    expect(decodeTe2(cursorAtC6)).toEqual([taskId, expect.any(String), 2, 2, approvalRevision, refusalCount, 'AwaitApproval']);

    // Same-process resume at exact STEER_REFUSAL_PAGE boundary (steer-100) yields steer-101..105 + AwaitApproval + c3..c8.
    const fromSteer100SameProcess = openReader(stores, liveProgress, taskId, { after: cursorAtSteer100 });
    const restSameProcess = await take(fromSteer100SameProcess.iter, 13);
    await fromSteer100SameProcess.iter.return!();
    expect(restSameProcess.slice(0, 5).map((e) => e.event.kind === 'steer_refused' ? e.event.messageId : null))
      .toEqual(['steer-101', 'steer-102', 'steer-103', 'steer-104', 'steer-105']);
    expect(restSameProcess[5]!.event).toMatchObject({ kind: 'state', state: 'AwaitApproval' });
    expect(progressTexts(restSameProcess.map((e) => e.event))).toEqual(['c3', 'c4', 'c5', 'c6', 'c7', 'c8']);

    // Real SQLite close + reopen (process restart resets LiveProgressBuffer):
    // durable steer-101..105 + AwaitApproval resume intact, followed by one events_truncated marker.
    await closeStore(stores);
    stores = db.open();
    liveProgress = new LiveProgressBuffer();

    const fromSteer100Restart = openReader(stores, liveProgress, taskId, { after: cursorAtSteer100 });
    const restAfterRestart = await take(fromSteer100Restart.iter, 7); // 5 refusals + AwaitApproval + events_truncated
    await fromSteer100Restart.iter.return!();
    expect(restAfterRestart.slice(0, 5).map((e) => e.event.kind === 'steer_refused' ? e.event.messageId : null))
      .toEqual(['steer-101', 'steer-102', 'steer-103', 'steer-104', 'steer-105']);
    expect(restAfterRestart[5]!.event).toMatchObject({ kind: 'state', state: 'AwaitApproval' });
    expect(restAfterRestart[6]!.event).toEqual({ kind: 'error', reason: 'events_truncated' });

    const decided = await stores.cloud.approvals.decide(TENANT, {
      taskId,
      approvalId: 'appr-1',
      verdict: { decision: 'approve' },
      deriveMessageId: async () => globalThis.crypto.randomUUID(),
      materialize: (seq, messageId, approvalId) => {
        const body = encodeEnvelope(createEnvelope('task.approve', { approvalId }, { id: messageId, taskId, seq }));
        const digest = createHash('sha256').update(body, 'utf8').digest('hex');
        return { body, bodyHash: contentHash(`sha256:${digest}`), byteSize: BigInt(Buffer.byteLength(body, 'utf8')) };
      },
    });
    expect(decided.outcome).toBe('committed');
    await stores.cloud.tasks.recordStatus(TENANT, { taskId, status: 'complete', agentRef: AGENT_REF });

    // Resuming from pre-restart mid-batch c6 after terminal emits events_truncated + Complete (no duplicate refusals/approval).
    const fromC6 = openReader(stores, liveProgress, taskId, { after: cursorAtC6 });
    const tail = await collectAll(fromC6.iter);
    expect(tail.map((e) => e.event)).toEqual([
      { kind: 'error', reason: 'events_truncated' },
      { kind: 'state', state: 'Complete', at: expect.any(String) },
    ]);
  });

  it('fails closed with cursor_unknown on cross-task, tampered, and ahead-of-log cursors', async () => {
    const db = makeDb('byok-r9-cursor-guard-');
    const stores = db.open();
    const liveProgress = new LiveProgressBuffer();
    await registerAndStartTask(stores, 'task-a', true);
    await registerAndStartTask(stores, 'task-b', false);
    emitProgress(stores, liveProgress, 'task-a', ['a1', 'a2']);
    emitProgress(stores, liveProgress, 'task-b', ['b1']);
    const snapA = liveProgress.read('task-a');
    const snapB = liveProgress.read('task-b');
    if (snapA.status !== 'ok' || snapB.status !== 'ok') throw new Error('expected ok snapshots');
    const genA = snapA.snapshot.generation;
    const genB = snapB.snapshot.generation;

    const taskAReader = openReader(stores, liveProgress, 'task-a');
    const [runningA, a1] = await take(taskAReader.iter, 2);
    await taskAReader.iter.return!();

    const invalidCursors = [
      a1!.cursor, // valid cursor belonging to task-a, presented to task-b
      runningA!.cursor, // valid state cursor belonging to task-a
      'te1.' + Buffer.from(JSON.stringify(['task-b', null, 0, 0, 0, null])).toString('base64url'),
      'te2.',
      'te2.%%%invalid%%%',
      encodeTe2(['task-b', genB, 1, 0, 0, 0]), // wrong length
      encodeTe2(['task-b', null, 0, 1, 0, 0, 'Running']), // null generation with non-zero offset
      encodeTe2(['task-b', genB, 0, -1, 0, 0, 'Running']), // negative offset
      encodeTe2(['task-b', genB, 0, 1.5, 0, 0, 'Running']), // non-integer offset
      encodeTe2(['task-b', '', 0, 0, 0, 0, 'Running']), // empty generation
      encodeTe2(['task-b', genB, 0, 0, 0, 0, 'BogusState']), // unknown state
      encodeTe2(['task-b', genB, 99, 0, 0, 0, 'Running']), // real generation, ahead of head revision
    ];

    for (const after of invalidCursors) {
      const reader = openReader(stores, liveProgress, 'task-b', { after });
      const err = await reader.iter.next().catch((cause: unknown) => cause);
      expect(err).toBeInstanceOf(TaskEventsUnavailableError);
      expect(err).toMatchObject(unknownCursor('task-b'));
    }

    // Wrong generation is checked before revision > head, so LiveProgressBuffer reports gap -> events_truncated.
    const wrongGenReader = openReader(stores, liveProgress, 'task-b', { after: encodeTe2(['task-b', genA, 99, 0, 0, 0, 'Running']) });
    expect(await wrongGenReader.iter.next()).toMatchObject({ done: false, value: { event: { kind: 'error', reason: 'events_truncated' } } });
    await wrongGenReader.iter.return!();
  });

  it('emits one events_truncated marker at floor on capacity/byteCapacity eviction, vs clean fresh and from:state reads', async () => {
    const db = makeDb('byok-r9-eviction-');
    const stores = db.open();
    const taskId = 'evicted';
    await registerAndStartTask(stores, taskId);

    const openRing = (options: LiveProgressBufferOptions) => new LiveProgressBuffer(options);
    const liveProgress = openRing({ maxEntriesPerTask: 2 });

    const beforeLog = openReader(stores, liveProgress, taskId);
    const [runningWithoutLog] = await take(beforeLog.iter, 1);
    await beforeLog.iter.return!();

    // maxEntriesPerTask = 2 forces rev 1 and rev 2 to be evicted once rev 3 and rev 4 arrive.
    emitProgress(stores, liveProgress, taskId, ['e1', 'e2']);
    const first = liveProgress.read(taskId);
    if (first.status !== 'ok') throw new Error('expected ok');
    const reader = openReader(stores, liveProgress, taskId);
    const [, entryE1, entryE2] = await take(reader.iter, 3);
    await reader.iter.return!();
    expect(decodeTe2(entryE1!.cursor)).toEqual([taskId, first.snapshot.generation, 0, 1, 0, 0, 'Running']);

    emitProgress(stores, liveProgress, taskId, ['e3', 'e4']);
    emitProgress(stores, liveProgress, taskId, ['e5']);
    emitProgress(stores, liveProgress, taskId, ['e6']);
    const head = liveProgress.read(taskId);
    if (head.status !== 'ok') throw new Error('expected ok');
    expect(head.snapshot.floor).toBe(2);

    // Mid-batch cursor inside evicted rev 1, full-rev cursor at rev 1, and pre-log cursor all emit exactly one marker at floor=2.
    for (const staleCursor of [entryE1!.cursor, entryE2!.cursor, runningWithoutLog!.cursor]) {
      const resumed = openReader(stores, liveProgress, taskId, { after: staleCursor });
      const items = await take(resumed.iter, 3);
      await resumed.iter.return!();
      expect(items.map((item) => item.event)).toEqual([
        { kind: 'error', reason: 'events_truncated' },
        { kind: 'agent', event: { type: 'progress', text: 'e5' } },
        { kind: 'agent', event: { type: 'progress', text: 'e6' } },
      ]);
      expect(decodeTe2(items[0]!.cursor)).toEqual([taskId, head.snapshot.generation, 2, 0, 0, 0, 'Running']);

      const fromMarker = openReader(stores, liveProgress, taskId, { after: items[0]!.cursor });
      const afterMarker = await take(fromMarker.iter, 2);
      await fromMarker.iter.return!();
      expect(progressTexts(afterMarker.map((item) => item.event))).toEqual(['e5', 'e6']);
    }

    // Fresh read skips evicted prefix without false events_truncated marker.
    const fresh = openReader(stores, liveProgress, taskId);
    const freshItems = await take(fresh.iter, 3);
    await fresh.iter.return!();
    expect(freshItems.map((item) => item.event)).toEqual([
      { kind: 'state', state: 'Running', at: expect.any(String) },
      { kind: 'agent', event: { type: 'progress', text: 'e5' } },
      { kind: 'agent', event: { type: 'progress', text: 'e6' } },
    ]);

    // { from: 'state' } starts at logHead (revision=4) with no truncation error and no historical entries.
    const fromState = openReader(stores, liveProgress, taskId, { from: 'state' });
    const [seed] = await take(fromState.iter, 1);
    expect(seed!.event).toMatchObject({ kind: 'state', state: 'Running' });
    expect(decodeTe2(seed!.cursor)).toEqual([taskId, head.snapshot.generation, 4, 0, 0, 0, 'Running']);
    const pendingNext = fromState.iter.next();
    emitProgress(stores, liveProgress, taskId, ['e7']);
    expect((await pendingNext).value?.event).toEqual({ kind: 'agent', event: { type: 'progress', text: 'e7' } });
    await fromState.iter.return!();

    // maxBytesPerTask-driven eviction behaves identically.
    const byteTask = 'evicted-bytes';
    await registerAndStartTask(stores, byteTask, false);
    const byteBuffer = openRing({ maxBytesPerTask: 360 });
    emitProgress(stores, byteBuffer, byteTask, ['x'.repeat(120)]);
    const b1 = byteBuffer.read(byteTask);
    if (b1.status !== 'ok') throw new Error('expected ok');
    const bReader = openReader(stores, byteBuffer, byteTask);
    const [, b1Entry] = await take(bReader.iter, 2);
    await bReader.iter.return!();
    emitProgress(stores, byteBuffer, byteTask, ['y'.repeat(120)]);
    emitProgress(stores, byteBuffer, byteTask, ['z'.repeat(120)]);
    const b3 = byteBuffer.read(byteTask);
    if (b3.status !== 'ok') throw new Error('expected ok');
    expect(b3.snapshot.floor).toBeGreaterThanOrEqual(1);

    const bResumed = openReader(stores, byteBuffer, byteTask, { after: b1Entry!.cursor });
    const bItems = await take(bResumed.iter, 2);
    await bResumed.iter.return!();
    expect(bItems[0]!.event).toEqual({ kind: 'error', reason: 'events_truncated' });
    expect(decodeTe2(bItems[0]!.cursor)).toEqual([byteTask, b1.snapshot.generation, b3.snapshot.floor, 0, 0, 0, 'Running']);
    expect(bItems[1]!.event.kind).toBe('agent');
  });

  it('handles generation-change (restart) and buffer-eviction removal gaps with a single events_truncated marker', async () => {
    const db = makeDb('byok-r9-generation-');
    const stores = db.open();
    const taskId = 'gen-shift';
    await registerAndStartTask(stores, taskId, true);

    const firstBuffer = new LiveProgressBuffer({ maxEntriesPerTask: 2 });
    emitProgress(stores, firstBuffer, taskId, ['g1']);
    const firstSnap = firstBuffer.read(taskId);
    if (firstSnap.status !== 'ok') throw new Error('expected ok');
    const r1 = openReader(stores, firstBuffer, taskId);
    const [, g1Entry] = await take(r1.iter, 2);
    await r1.iter.return!();

    // A replacement buffer (process restart) has a new generation; populate with floor=1.
    const replacedBuffer = new LiveProgressBuffer({ maxEntriesPerTask: 2 });
    emitProgress(stores, replacedBuffer, taskId, ['dropped-in-new-gen']);
    emitProgress(stores, replacedBuffer, taskId, ['g2']);
    emitProgress(stores, replacedBuffer, taskId, ['g3']);
    const replacedSnap = replacedBuffer.read(taskId);
    if (replacedSnap.status !== 'ok') throw new Error('expected ok');

    expect(decodeTe2(g1Entry!.cursor)[1]).toBe(firstSnap.snapshot.generation);
    const rotated = openReader(stores, replacedBuffer, taskId, { after: g1Entry!.cursor });
    const items = await take(rotated.iter, 3);
    await rotated.iter.return!();
    expect(items.map((item) => item.event)).toEqual([
      { kind: 'error', reason: 'events_truncated' },
      { kind: 'agent', event: { type: 'progress', text: 'g2' } },
      { kind: 'agent', event: { type: 'progress', text: 'g3' } },
    ]);
    expect(decodeTe2(items[0]!.cursor)).toEqual([taskId, replacedSnap.snapshot.generation, 1, 0, 0, 0, 'Running']);

    // Buffer deletion (LRU eviction or shutdown) drops live entries; old cursor emits one marker then terminal state.
    const evictedTask = 'evicted-terminal';
    await registerAndStartTask(stores, evictedTask, false);
    emitProgress(stores, replacedBuffer, evictedTask, ['ev-1']);
    const evReader = openReader(stores, replacedBuffer, evictedTask);
    const [, evEntry] = await take(evReader.iter, 2);
    await evReader.iter.return!();
    await stores.cloud.tasks.recordStatus(TENANT, { taskId: evictedTask, status: 'complete', agentRef: AGENT_REF });
    replacedBuffer.delete(evictedTask);

    const afterDelete = openReader(stores, replacedBuffer, evictedTask, { after: evEntry!.cursor });
    expect((await collectAll(afterDelete.iter)).map((entry) => entry.event)).toEqual([
      { kind: 'error', reason: 'events_truncated' },
      { kind: 'state', state: 'Complete', at: expect.any(String) },
    ]);
  });

  it('drains all pre-terminal progress, artifact, and steer_refused before Cancelled, Failed, and Complete, and closes cleanly', async () => {
    const db = makeDb('byok-r9-terminal-');
    const stores = db.open();
    const liveProgress = new LiveProgressBuffer();

    // 1. Cancelled task drains pre-terminal live progress, artifacts, and durable steer refusals.
    const cancelledTask = 'cancel-drain';
    await registerAndStartTask(stores, cancelledTask, true);
    emitProgress(stores, liveProgress, cancelledTask, ['pre-1', 'pre-2']);
    emitArtifact(stores, liveProgress, cancelledTask, 'pre.txt');
    await stores.cloud.steerRefusals.record(TENANT, {
      taskId: cancelledTask,
      steerMessageId: 'steer-pre',
      reason: 'steer_unsupported',
      deviceId: DEVICE_ID,
    });
    await requestCancel(stores, cancelledTask, 'user cancelled');
    liveProgress.markClosed(cancelledTask);

    const cancelReader = openReader(stores, liveProgress, cancelledTask);
    const drained = await collectAll(cancelReader.iter);
    expect(await cancelReader.iter.next()).toEqual({ value: undefined, done: true });
    expect(drained.map((entry) => entry.event)).toEqual([
      { kind: 'steer_refused', messageId: 'steer-pre', reason: { reason: 'steer_unsupported' }, at: expect.any(String) },
      { kind: 'agent', event: { type: 'progress', text: 'pre-1' } },
      { kind: 'agent', event: { type: 'progress', text: 'pre-2' } },
      { kind: 'artifact', artifact: { name: 'pre.txt', contentType: 'text/plain', inline: Buffer.from('artifact:pre.txt').toString('base64') } },
      { kind: 'state', state: 'Cancelled', at: expect.any(String) },
    ]);

    // 2. Failed and Complete drain pre-terminal records before terminal state and terminate cleanly.
    for (const status of ['failed', 'complete'] as const) {
      const taskId = `terminal-${status}`;
      await registerAndStartTask(stores, taskId, false);
      emitProgress(stores, liveProgress, taskId, [`${status}-1`, `${status}-2`]);
      emitArtifact(stores, liveProgress, taskId, `${status}.txt`);
      await stores.cloud.steerRefusals.record(TENANT, {
        taskId,
        steerMessageId: `${status}-steer`,
        reason: 'steer_unsupported',
        deviceId: DEVICE_ID,
      });
      await stores.cloud.tasks.recordStatus(TENANT, { taskId, status, agentRef: AGENT_REF });
      liveProgress.markClosed(taskId);

      const reader = openReader(stores, liveProgress, taskId);
      const events = await collectAll(reader.iter);
      expect(await reader.iter.next()).toEqual({ value: undefined, done: true });
      expect(events.map((e) => e.event)).toEqual([
        { kind: 'steer_refused', messageId: `${status}-steer`, reason: { reason: 'steer_unsupported' }, at: expect.any(String) },
        { kind: 'agent', event: { type: 'progress', text: `${status}-1` } },
        { kind: 'agent', event: { type: 'progress', text: `${status}-2` } },
        { kind: 'artifact', artifact: { name: `${status}.txt`, contentType: 'text/plain', inline: Buffer.from(`artifact:${status}.txt`).toString('base64') } },
        { kind: 'state', state: status === 'failed' ? 'Failed' : 'Complete', at: expect.any(String) },
      ]);
    }
  });

  it('releases idle pending next() immediately on iterator.return() for ByokServer.tasks.events and TaskHandle.events() on SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-r9-return-'));
    tempDirs.push(dir);
    byok = createByokServer({
      productId: PRODUCT_ID,
      storage: { kind: 'sqlite', path: join(dir, 'server.sqlite') },
      longPollHoldMs: 20,
      tokenSigner: createHmacTokenSigner(randomBytes(32), { now: () => new Date() }),
    });
    const started = await startServer(byok);
    httpServer = started.server;
    const daemon = await connectFakeDaemonLongPoll(started.baseUrl, byok, {
      productId: PRODUCT_ID,
      capabilities: EXECUTION_CAPABILITIES,
    });
    const handle = await byok.dispatch({
      agentRef: AGENT_REF,
      sessionRef: 'sess-r9',
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      deviceId: daemon.deviceId,
      instruction: 'stay idle',
    });

    for (const reader of [
      byok.tasks.events(handle.taskId)[Symbol.asyncIterator](),
      handle.events()[Symbol.asyncIterator](),
    ] as Array<AsyncIterator<unknown>>) {
      await reader.next();
      const pending = reader.next();
      const t0 = performance.now();
      const [returned, settled] = await Promise.all([reader.return!(), pending]);
      const elapsedMs = performance.now() - t0;
      expect(returned).toEqual({ value: undefined, done: true });
      expect(settled).toEqual({ value: undefined, done: true });
      expect(elapsedMs).toBeLessThan(Math.min(500, DEFAULT_TASK_EVENTS_WAKE_FALLBACK_MS / 10));
      expect(await reader.next()).toEqual({ value: undefined, done: true });
    }
  });

  it('verifies SQLite single-writer exclusivity and measures wake-less persistent catch-up latency without LISTEN', async () => {
    const db = makeDb('byok-r9-catchup-');
    let stores = db.open();
    let liveProgress = new LiveProgressBuffer();

    // Opening a second read-write SQLite handle on the same file fails closed (PRAGMA locking_mode = EXCLUSIVE).
    expect(() => openSqliteDatabase(db.path, { timeout: 50 })).toThrow(SqliteOwnershipError);

    // 1. Same-process hinted baseline using coordinator.taskEventsWake.
    const hintedTask = 'wake-hinted';
    await registerAndStartTask(stores, hintedTask, true);
    const hinted = openReader(stores, liveProgress, hintedTask);
    await take(hinted.iter, 1);
    const hintedLatencies: number[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const waiting = hinted.iter.next();
      const t0 = performance.now();
      emitProgress(stores, liveProgress, hintedTask, [`h-${i}`]);
      const got = await waiting;
      hintedLatencies.push(performance.now() - t0);
      expect(got.value?.event).toEqual({ kind: 'agent', event: { type: 'progress', text: `h-${i}` } });
    }
    await hinted.iter.return!();

    // 2. Isolated wake-less readers (modeling separate instance / Hyperdrive without Postgres LISTEN).
    const measureIsolated = async (taskId: string, fallbackMs: number, offsetsMs: readonly number[]) => {
      await registerAndStartTask(stores, taskId, false);
      const rawWake = createInProcessTaskEventsWake({ fallbackMs });
      let hintCalls = 0;
      const isolatedWake: TaskEventsWake = {
        changed(tenant, id) {
          hintCalls += 1;
          rawWake.changed(tenant, id);
        },
        subscribe: rawWake.subscribe,
      };
      const reader = openReader(stores, liveProgress, taskId, { wake: isolatedWake });
      await take(reader.iter, 1); // Running

      const latencies: number[] = [];
      const seen: string[] = [];
      for (let i = 0; i < offsetsMs.length; i += 1) {
        const waiting = reader.iter.next();
        await sleep(offsetsMs[i]!);
        const seq = i + 1;
        const t0 = performance.now();
        await stores.cloud.steerRefusals.record(TENANT, {
          taskId,
          steerMessageId: `w-${seq}`,
          reason: 'steer_unsupported',
          deviceId: DEVICE_ID,
        });
        const got = await waiting;
        const elapsed = performance.now() - t0;
        latencies.push(elapsed);
        expect(elapsed).toBeLessThan(fallbackMs + 250);
        if (!got.done && got.value.event.kind === 'steer_refused') {
          seen.push(got.value.event.messageId);
        }
      }
      // Verify terminal state catch-up also works without any wake hint.
      const waitingTerminal = reader.iter.next();
      const tTerm = performance.now();
      await stores.cloud.tasks.recordStatus(TENANT, { taskId, status: 'complete', agentRef: AGENT_REF });
      const term = await waitingTerminal;
      const terminalLatencyMs = performance.now() - tTerm;
      expect(term.value?.event).toMatchObject({ kind: 'state', state: 'Complete' });
      expect(await reader.iter.next()).toEqual({ value: undefined, done: true });
      expect(hintCalls).toBe(0);
      expect(seen).toEqual(offsetsMs.map((_, i) => `w-${i + 1}`));
      return { fallbackMs, hintCalls, terminalLatencyMs: Number(terminalLatencyMs.toFixed(2)), ...stats(latencies) };
    };

    const isolated25 = await measureIsolated('wakeless-25', 25, [0, 5, 10, 15, 20, 3, 8, 13, 18, 22, 6, 12]);
    const isolated100 = await measureIsolated('wakeless-100', 100, [0, 25, 50, 75, 90]);

    // 3. Reconnect after writer committed durable steer refusal + terminal while reader was disconnected (close + reopen).
    const reconnectTask = 'reconnect-catchup';
    await registerAndStartTask(stores, reconnectTask, false);
    await stores.cloud.steerRefusals.record(TENANT, {
      taskId: reconnectTask,
      steerMessageId: 'before',
      reason: 'steer_unsupported',
      deviceId: DEVICE_ID,
    });
    const r0 = openReader(stores, liveProgress, reconnectTask);
    const [beforeEntry] = await take(r0.iter, 1);
    await r0.iter.return!();
    await stores.cloud.steerRefusals.record(TENANT, {
      taskId: reconnectTask,
      steerMessageId: 'during-disconnect',
      reason: 'steer_unsupported',
      deviceId: DEVICE_ID,
    });
    await stores.cloud.tasks.recordStatus(TENANT, { taskId: reconnectTask, status: 'complete', agentRef: AGENT_REF });
    await closeStore(stores);

    const tReopen = performance.now();
    stores = db.open();
    liveProgress = new LiveProgressBuffer();
    const r1 = openReader(stores, liveProgress, reconnectTask, { after: beforeEntry!.cursor });
    const reconnected = await collectAll(r1.iter);
    const reopenCatchupMs = Number((performance.now() - tReopen).toFixed(2));
    expect(reconnected.map((entry) => entry.event)).toEqual([
      { kind: 'steer_refused', messageId: 'during-disconnect', reason: { reason: 'steer_unsupported' }, at: expect.any(String) },
      { kind: 'error', reason: 'events_truncated' },
      { kind: 'state', state: 'Complete', at: expect.any(String) },
    ]);

    console.info(JSON.stringify({
      r9Metrics: {
        defaultFallbackMs: DEFAULT_TASK_EVENTS_WAKE_FALLBACK_MS,
        hintedSameProcess: stats(hintedLatencies),
        isolated25,
        isolated100,
        reopenCatchupMs,
      },
    }));
  });
});
