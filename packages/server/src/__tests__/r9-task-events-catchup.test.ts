/**
 * R9 verification (#3350) against real embedded SQLite durable stores:
 * 1. Mid-batch `progress` offset + interleaved `await_approval` + paginated
 *    `steer_refused` `te2.` cursor resume across SQLite restart, plus fail-closed
 *    `cursor_unknown` for cross-task, malformed, and ahead-of-log cursors.
 * 2. Eviction (`capacity` and `byteCapacity`), generation-change, and archive
 *    `activity_history_gap` -> single `events_truncated` marker at `floor`,
 *    contrasted with fresh read and `{ from: 'state' }`.
 * 3. `Cancelled`, `Failed`, and `Complete` terminal ordering/drain with
 *    concurrent late writes and immediate `iterator.return()` release.
 * 4. Single-writer exclusivity + wake-less isolated-reader catch-up latency
 *    modeling multi-instance / Hyperdrive deployments without Postgres LISTEN.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createInProcessTaskEventsWake,
  createWebCrypto,
  DEFAULT_TASK_EVENTS_WAKE_FALLBACK_MS,
  isCloudError,
  pendingApproval,
  type ActivityAppendInput,
  type TaskEventsWake,
  type TaskRedactionCodec,
} from '@byok-sdk/cloud';
import { contentHash, createMutableClock, tenantId, type MutableClock } from '@byok-sdk/core';
import {
  createEnvelope,
  encodeEnvelope,
  readSteerRefusalReason,
  type AgentEventOrUnknown,
} from '@byok-sdk/protocol';
import {
  createByokServer,
  createHmacTokenSigner,
  TaskEventsUnavailableError,
  type ByokServer,
  type ServerTaskEvent,
  type TaskEventEntry,
} from '../index';
import { TaskEventRelay } from '../relay';
import { toTaskSnapshot } from '../snapshot';
import { isSqliteAvailable, openSqliteDatabase, SqliteOwnershipError } from '../sqlite-support';
import { createSqliteEmbeddedStores, type SqliteEmbeddedStores } from '../stores/sqlite';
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
const TTL_MS = 600_000;

const REDACTION_CODEC: TaskRedactionCodec = {
  async tombstone(body) {
    const tombstone = `{"byokRedacted":1,"bytes":${String(body.length)}}`;
    return { body: tombstone, bodyHash: contentHash(`sha256:${'0'.repeat(64)}`), byteSize: BigInt(tombstone.length) };
  },
  absent: '{"byokRedacted":1,"absent":true}',
  isTombstone: (body) => body.startsWith('{"byokRedacted":1,'),
  blobHashes: () => [],
};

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

function progressBatch(
  taskId: string,
  seq: number,
  texts: readonly string[],
  extra: Partial<ActivityAppendInput> = {},
): ActivityAppendInput {
  return {
    taskId,
    sourceEnvelopeId: `${taskId}-progress-${seq}`,
    batchSeq: seq,
    events: texts.map((text): AgentEventOrUnknown => ({ type: 'progress', text })),
    dropped: 0,
    ttlMs: TTL_MS,
    ...extra,
  } as ActivityAppendInput;
}

function artifactEntry(
  taskId: string,
  seq: number,
  name: string,
  extra: Partial<ActivityAppendInput> = {},
): ActivityAppendInput {
  return {
    taskId,
    sourceEnvelopeId: `${taskId}-artifact-${seq}`,
    artifact: { name, contentType: 'text/plain', inline: Buffer.from(`artifact:${name}`).toString('base64') },
    ttlMs: TTL_MS,
    ...extra,
  } as ActivityAppendInput;
}

function sqliteEventSources(stores: SqliteEmbeddedStores): TaskEventSources {
  return {
    async readFacts(taskId): Promise<TaskEventFacts | undefined> {
      const attempt = await stores.cloud.tasks.get(TENANT, taskId);
      if (attempt === undefined) return undefined;
      const timeline = await stores.cloud.approvals.read(TENANT, taskId);
      const pending = pendingApproval(timeline);
      const snapshot = toTaskSnapshot(attempt, pending, undefined, undefined);
      if (pending === undefined) return { state: snapshot.state, at: snapshot.updatedAt };
      const event = timeline?.entries.find((entry) => entry.revision === pending.revision)?.event;
      const request: ServerTaskEvent | undefined = event?.type === 'approval_requested' && 'summary' in event
        ? { kind: 'await_approval', summary: event.summary, approvalId: event.approvalId }
        : undefined;
      return {
        state: snapshot.state,
        at: snapshot.updatedAt,
        approval: { revision: pending.revision, ...(request === undefined ? {} : { request }) },
      };
    },
    readActivity(taskId, after) {
      return stores.cloud.activity.read(TENANT, taskId, after === undefined ? {} : {
        after: { version: 1, tenantId: TENANT, taskId, generation: after.generation, revision: after.revision },
      });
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
  taskId: string,
  options: { after?: string; from?: 'state'; signal?: AbortSignal; wake?: TaskEventsWake } = {},
) {
  const relay = new TaskEventRelay();
  const shutdown = new AbortController();
  const iter = readTaskEvents(
    {
      relay,
      tenant: TENANT,
      sources: sqliteEventSources(stores),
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
        openStores.add(stores);
        return stores;
      },
    };
  }

  async function closeStore(stores: SqliteEmbeddedStores): Promise<void> {
    openStores.delete(stores);
    await stores.close();
  }

  it('resumes mid-batch progress offsets with interleaved await_approval and paginated steer_refused across SQLite restart', async () => {
    const db = makeDb('byok-r9-resume-');
    let stores = db.open();
    const taskId = 'multi-source';
    await registerAndStartTask(stores, taskId);

    await stores.cloud.activity.append(TENANT, progressBatch(taskId, 1, ['c1', 'c2', 'c3', 'c4']));
    await stores.cloud.activity.append(TENANT, artifactEntry(taskId, 2, 'draft.txt'));
    await stores.cloud.activity.append(TENANT, progressBatch(taskId, 3, ['c5', 'c6', 'c7', 'c8']));

    const initial = openReader(stores, taskId);
    const prefix = await take(initial.iter, 3);
    await initial.iter.return!();
    expect(prefix.map((entry) => entry.event)).toEqual([
      { kind: 'state', state: 'Running', at: expect.any(String) },
      { kind: 'agent', event: { type: 'progress', text: 'c1' } },
      { kind: 'agent', event: { type: 'progress', text: 'c2' } },
    ]);
    const cursorAtC2 = prefix[2]!.cursor;
    expect(decodeTe2(cursorAtC2)).toEqual([taskId, expect.any(String), 0, 2, 0, 0, 'Running']);

    // Interleave an unresolved approval and 105 steer refusals (exceeding STEER_REFUSAL_PAGE = 100).
    const approvalTail = await stores.cloud.approvals.append(TENANT, {
      taskId,
      sourceEnvelopeId: `${taskId}-appr-1`,
      event: { type: 'approval_requested', summary: 'Deploy draft?', approvalId: 'appr-1' },
    });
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

    // Real SQLite close + reopen before resuming.
    await closeStore(stores);
    stores = db.open();

    const resumed = openReader(stores, taskId, { after: cursorAtC2 });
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

    // Resuming from steer-050 must preserve log offset=2 inside batch rev 1 and approval revision.
    const cursorAtSteer50 = refusalEntries[49]!.cursor;
    expect(decodeTe2(cursorAtSteer50)).toEqual([taskId, expect.any(String), 0, 2, approvalTail.cursor, 50, 'Running']);

    // Resuming at exact STEER_REFUSAL_PAGE boundary (steer-100) after another restart yields steer-101..105 + c3..c8.
    const cursorAtSteer100 = refusalEntries[99]!.cursor;
    const cursorAtC6 = afterC2.find((e) => e.event.kind === 'agent' && e.event.event.type === 'progress' && e.event.event.text === 'c6')!.cursor;
    expect(decodeTe2(cursorAtC6)).toEqual([taskId, expect.any(String), 2, 2, approvalTail.cursor, refusalCount, 'AwaitApproval']);

    await closeStore(stores);
    stores = db.open();

    const fromSteer100 = openReader(stores, taskId, { after: cursorAtSteer100 });
    const restFrom100 = await take(fromSteer100.iter, 13); // 5 refusals + AwaitApproval + c3,c4 + art + c5..c8
    await fromSteer100.iter.return!();
    expect(restFrom100.slice(0, 5).map((e) => e.event.kind === 'steer_refused' ? e.event.messageId : null))
      .toEqual(['steer-101', 'steer-102', 'steer-103', 'steer-104', 'steer-105']);
    expect(restFrom100[5]!.event).toMatchObject({ kind: 'state', state: 'AwaitApproval' });
    expect(progressTexts(restFrom100.map((e) => e.event))).toEqual(['c3', 'c4', 'c5', 'c6', 'c7', 'c8']);

    const pendingReq = approvalTail.entries[0]!;
    await stores.cloud.approvals.resolvePending(TENANT, {
      taskId,
      sourceEnvelopeId: `${taskId}-appr-resolved`,
      expectedSourceEnvelopeId: pendingReq.sourceEnvelopeId,
      expectedRevision: pendingReq.revision,
      event: { type: 'approval_resolved', approvalId: 'appr-1', decision: 'approve', resolvedBy: 'host', at: db.clock.now().toISOString() },
    });
    await stores.cloud.tasks.recordStatus(TENANT, { taskId, status: 'complete', agentRef: AGENT_REF });

    // Resuming from mid-batch c6 after terminal emits only c7, c8, and Complete (no duplicate refusals/approval).
    const fromC6 = openReader(stores, taskId, { after: cursorAtC6 });
    const tail = await collectAll(fromC6.iter);
    expect(tail.map((e) => e.event)).toEqual([
      { kind: 'agent', event: { type: 'progress', text: 'c7' } },
      { kind: 'agent', event: { type: 'progress', text: 'c8' } },
      { kind: 'state', state: 'Complete', at: expect.any(String) },
    ]);
  });

  it('fails closed with cursor_unknown on cross-task, tampered, and ahead-of-log SQLite cursors', async () => {
    const db = makeDb('byok-r9-cursor-guard-');
    const stores = db.open();
    await registerAndStartTask(stores, 'task-a', true);
    await registerAndStartTask(stores, 'task-b', false);
    const appended = await stores.cloud.activity.append(TENANT, progressBatch('task-a', 1, ['a1', 'a2']));
    const otherAppended = await stores.cloud.activity.append(TENANT, progressBatch('task-b', 1, ['b1']));
    const genA = appended.cursor.generation;
    const genB = otherAppended.cursor.generation;

    const taskAReader = openReader(stores, 'task-a');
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
      encodeTe2(['task-b', genB, 99, 0, 0, 0, 'Running']), // real generation, ahead of SQLite head revision
    ];

    for (const after of invalidCursors) {
      const reader = openReader(stores, 'task-b', { after });
      const err = await reader.iter.next().catch((cause: unknown) => cause);
      expect(err).toBeInstanceOf(TaskEventsUnavailableError);
      expect(err).toMatchObject(unknownCursor('task-b'));
    }

    // Wrong generation is checked before revision > head, so SQLite reports activity_history_gap -> events_truncated.
    const wrongGenReader = openReader(stores, 'task-b', { after: encodeTe2(['task-b', genA, 99, 0, 0, 0, 'Running']) });
    expect(await wrongGenReader.iter.next()).toMatchObject({ done: false, value: { event: { kind: 'error', reason: 'events_truncated' } } });
    await wrongGenReader.iter.return!();
  });

  it('emits one events_truncated marker at floor on capacity/byteCapacity eviction, vs clean fresh and from:state reads', async () => {
    const db = makeDb('byok-r9-eviction-');
    const stores = db.open();
    const taskId = 'evicted';
    await registerAndStartTask(stores, taskId);

    const beforeLog = openReader(stores, taskId);
    const [runningWithoutLog] = await take(beforeLog.iter, 1);
    await beforeLog.iter.return!();

    // capacity = 2 forces rev 1 and rev 2 to be evicted once rev 3 and rev 4 arrive.
    const first = await stores.cloud.activity.append(TENANT, progressBatch(taskId, 1, ['e1', 'e2'], { capacity: 2 }));
    const reader = openReader(stores, taskId);
    const [, entryE1, entryE2] = await take(reader.iter, 3);
    await reader.iter.return!();
    expect(decodeTe2(entryE1!.cursor)).toEqual([taskId, first.cursor.generation, 0, 1, 0, 0, 'Running']);

    await stores.cloud.activity.append(TENANT, progressBatch(taskId, 2, ['e3', 'e4'], { capacity: 2 }));
    await stores.cloud.activity.append(TENANT, progressBatch(taskId, 3, ['e5'], { capacity: 2 }));
    const head = await stores.cloud.activity.append(TENANT, progressBatch(taskId, 4, ['e6'], { capacity: 2 }));
    expect(head.floor).toBe(2);
    expect(head.dropped).toBe(2);

    // Mid-batch cursor inside evicted rev 1, full-rev cursor at rev 1, and pre-log cursor all emit exactly one marker at floor=2.
    for (const staleCursor of [entryE1!.cursor, entryE2!.cursor, runningWithoutLog!.cursor]) {
      const resumed = openReader(stores, taskId, { after: staleCursor });
      const items = await take(resumed.iter, 3);
      await resumed.iter.return!();
      expect(items.map((item) => item.event)).toEqual([
        { kind: 'error', reason: 'events_truncated' },
        { kind: 'agent', event: { type: 'progress', text: 'e5' } },
        { kind: 'agent', event: { type: 'progress', text: 'e6' } },
      ]);
      expect(decodeTe2(items[0]!.cursor)).toEqual([taskId, head.cursor.generation, 2, 0, 0, 0, 'Running']);

      const fromMarker = openReader(stores, taskId, { after: items[0]!.cursor });
      const afterMarker = await take(fromMarker.iter, 2);
      await fromMarker.iter.return!();
      expect(progressTexts(afterMarker.map((item) => item.event))).toEqual(['e5', 'e6']);
    }

    // Fresh read skips evicted prefix without false events_truncated marker.
    const fresh = openReader(stores, taskId);
    const freshItems = await take(fresh.iter, 3);
    await fresh.iter.return!();
    expect(freshItems.map((item) => item.event)).toEqual([
      { kind: 'state', state: 'Running', at: expect.any(String) },
      { kind: 'agent', event: { type: 'progress', text: 'e5' } },
      { kind: 'agent', event: { type: 'progress', text: 'e6' } },
    ]);

    // { from: 'state' } starts at logHead (revision=4) with no truncation error and no historical entries.
    const fromState = openReader(stores, taskId, { from: 'state' });
    const [seed] = await take(fromState.iter, 1);
    expect(seed!.event).toMatchObject({ kind: 'state', state: 'Running' });
    expect(decodeTe2(seed!.cursor)).toEqual([taskId, head.cursor.generation, 4, 0, 0, 0, 'Running']);
    const pendingNext = fromState.iter.next();
    await stores.cloud.activity.append(TENANT, progressBatch(taskId, 5, ['e7'], { capacity: 2 }));
    expect((await pendingNext).value?.event).toEqual({ kind: 'agent', event: { type: 'progress', text: 'e7' } });
    await fromState.iter.return!();

    // byteCapacity-driven eviction behaves identically on real SQLite.
    const byteTask = 'evicted-bytes';
    await registerAndStartTask(stores, byteTask, false);
    const byteCap = 520;
    const b1 = await stores.cloud.activity.append(TENANT, progressBatch(byteTask, 1, ['x'.repeat(120)], { byteCapacity: byteCap }));
    const bReader = openReader(stores, byteTask);
    const [, b1Entry] = await take(bReader.iter, 2);
    await bReader.iter.return!();
    await stores.cloud.activity.append(TENANT, progressBatch(byteTask, 2, ['y'.repeat(120)], { byteCapacity: byteCap }));
    const b3 = await stores.cloud.activity.append(TENANT, progressBatch(byteTask, 3, ['z'.repeat(120)], { byteCapacity: byteCap }));
    expect(b3.floor).toBeGreaterThanOrEqual(1);

    const bResumed = openReader(stores, byteTask, { after: b1Entry!.cursor });
    const bItems = await take(bResumed.iter, 2);
    await bResumed.iter.return!();
    expect(bItems[0]!.event).toEqual({ kind: 'error', reason: 'events_truncated' });
    expect(decodeTe2(bItems[0]!.cursor)).toEqual([byteTask, b1.cursor.generation, b3.floor, 0, 0, 0, 'Running']);
    expect(bItems[1]!.event.kind).toBe('agent');
  });

  it('handles generation-change and archive removal gaps with a single events_truncated marker at floor', async () => {
    const db = makeDb('byok-r9-generation-');
    let stores = db.open();
    const taskId = 'gen-shift';
    await registerAndStartTask(stores, taskId, true);
    const first = await stores.cloud.activity.append(TENANT, progressBatch(taskId, 1, ['g1'], { capacity: 2 }));
    const r1 = openReader(stores, taskId);
    const [, g1Entry] = await take(r1.iter, 2);
    await r1.iter.return!();
    await stores.cloud.activity.append(TENANT, progressBatch(taskId, 2, ['g2'], { capacity: 2 }));
    await stores.cloud.activity.append(TENANT, progressBatch(taskId, 3, ['g3'], { capacity: 2 }));

    // Rotate activity_log_head.generation while closed to model a rebuilt log generation at floor=1.
    await closeStore(stores);
    const newGen = 'gen-replacement-r9';
    const raw = new DatabaseSync(db.path);
    try {
      raw.prepare('UPDATE activity_log_head SET generation = ? WHERE tenant_id = ? AND task_id = ?').run(newGen, TENANT, taskId);
    } finally {
      raw.close();
    }
    stores = db.open();

    expect(decodeTe2(g1Entry!.cursor)[1]).toBe(first.cursor.generation);
    const rotated = openReader(stores, taskId, { after: g1Entry!.cursor });
    const items = await take(rotated.iter, 3);
    await rotated.iter.return!();
    expect(items.map((item) => item.event)).toEqual([
      { kind: 'error', reason: 'events_truncated' },
      { kind: 'agent', event: { type: 'progress', text: 'g2' } },
      { kind: 'agent', event: { type: 'progress', text: 'g3' } },
    ]);
    expect(decodeTe2(items[0]!.cursor)).toEqual([taskId, newGen, 1, 0, 0, 0, 'Running']);

    // Archived task removes activity rows behind a gap; old cursor emits one marker then terminal state.
    const archivedTask = 'archived-gap';
    await registerAndStartTask(stores, archivedTask, false);
    await stores.cloud.activity.append(TENANT, progressBatch(archivedTask, 1, ['arch-1']));
    const archReader = openReader(stores, archivedTask);
    const [, archEntry] = await take(archReader.iter, 2);
    await archReader.iter.return!();
    await stores.cloud.tasks.recordStatus(TENANT, { taskId: archivedTask, status: 'complete', agentRef: AGENT_REF });
    const terminalKey = `task:${archivedTask}:terminal`;
    await expect(stores.cloud.taskArchive.archive(TENANT, {
      taskId: archivedTask,
      receiptKeys: [terminalKey],
      terminalReceiptKey: terminalKey,
      releaseObjectReferences: [],
      archivedAt: db.clock.now().toISOString(),
      codec: REDACTION_CODEC,
    })).resolves.toMatchObject({ outcome: 'archived' });

    const afterArchive = openReader(stores, archivedTask, { after: archEntry!.cursor });
    expect((await collectAll(afterArchive.iter)).map((entry) => entry.event)).toEqual([
      { kind: 'error', reason: 'events_truncated' },
      { kind: 'state', state: 'Complete', at: expect.any(String) },
    ]);
  });

  it('drains all pre-terminal progress, artifact, and steer_refused before Cancelled, Failed, and Complete, and closes cleanly', async () => {
    const db = makeDb('byok-r9-terminal-');
    const stores = db.open();

    // 1. Concurrent cancel + late progress/artifact/steer_refusal on real SQLite.
    const cancelledTask = 'cancel-race';
    await registerAndStartTask(stores, cancelledTask, true);
    await stores.cloud.activity.append(TENANT, progressBatch(cancelledTask, 1, ['pre-1', 'pre-2']));
    await stores.cloud.activity.append(TENANT, artifactEntry(cancelledTask, 2, 'pre.txt'));
    await stores.cloud.steerRefusals.record(TENANT, {
      taskId: cancelledTask,
      steerMessageId: 'steer-pre',
      reason: 'steer_unsupported',
      deviceId: DEVICE_ID,
    });

    const raceResults = await Promise.allSettled([
      stores.cloud.activity.append(TENANT, progressBatch(cancelledTask, 3, ['late-1', 'late-2'])),
      stores.cloud.activity.append(TENANT, artifactEntry(cancelledTask, 4, 'late.txt')),
      stores.cloud.steerRefusals.record(TENANT, {
        taskId: cancelledTask,
        steerMessageId: 'steer-late',
        reason: 'task_not_active',
        deviceId: DEVICE_ID,
      }),
      requestCancel(stores, cancelledTask, 'user cancelled'),
    ]);
    expect(raceResults[3]!.status).toBe('fulfilled');

    // Any append after cancel committed MUST be refused by SQLite trigger task_output_closed.
    const postCancelAppend = await stores.cloud.activity.append(TENANT, progressBatch(cancelledTask, 5, ['after-cancel']))
      .catch((error: unknown) => error);
    expect(isCloudError(postCancelAppend, 'activity_task_settled')).toBe(true);

    const durableActivity = (await stores.cloud.activity.read(TENANT, cancelledTask))!;
    const expectedLogEvents: ServerTaskEvent[] = durableActivity.entries.flatMap((entry): ServerTaskEvent[] => (
      entry.kind === 'progress'
        ? entry.events.map((event) => ({ kind: 'agent', event }))
        : entry.kind === 'artifact'
          ? [{ kind: 'artifact', artifact: entry.artifact }]
          : []
    ));
    const durableRefusals = await stores.cloud.steerRefusals.list(TENANT, { taskId: cancelledTask, afterRevision: 0, limit: 100 });

    const cancelReader = openReader(stores, cancelledTask);
    const drained = await collectAll(cancelReader.iter);
    expect(await cancelReader.iter.next()).toEqual({ value: undefined, done: true });

    expect(drained.at(-1)!.event).toMatchObject({ kind: 'state', state: 'Cancelled' });
    const beforeTerminal = drained.slice(0, -1).map((entry) => entry.event);
    expect(beforeTerminal.filter((e) => e.kind === 'agent' || e.kind === 'artifact')).toEqual(expectedLogEvents);
    expect(beforeTerminal.filter((e) => e.kind === 'steer_refused').map((e) => e.messageId))
      .toEqual(durableRefusals.map((row) => row.steerMessageId));
    expect(beforeTerminal.some((e) => e.kind === 'state')).toBe(false);

    // 2. Failed and Complete drain pre-terminal records before terminal state and terminate cleanly.
    for (const status of ['failed', 'complete'] as const) {
      const taskId = `terminal-${status}`;
      await registerAndStartTask(stores, taskId, false);
      await stores.cloud.activity.append(TENANT, progressBatch(taskId, 1, [`${status}-1`, `${status}-2`]));
      await stores.cloud.activity.append(TENANT, artifactEntry(taskId, 2, `${status}.txt`));
      await stores.cloud.steerRefusals.record(TENANT, {
        taskId,
        steerMessageId: `${status}-steer`,
        reason: 'steer_unsupported',
        deviceId: DEVICE_ID,
      });
      await stores.cloud.tasks.recordStatus(TENANT, { taskId, status, agentRef: AGENT_REF });

      const reader = openReader(stores, taskId);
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

    // Opening a second read-write SQLite handle on the same file fails closed (PRAGMA locking_mode = EXCLUSIVE).
    expect(() => openSqliteDatabase(db.path, { timeout: 50 })).toThrow(SqliteOwnershipError);

    // 1. Same-process hinted baseline using coordinator.taskEventsWake (SQLite temp triggers).
    const hintedTask = 'wake-hinted';
    await registerAndStartTask(stores, hintedTask, true);
    const hinted = openReader(stores, hintedTask);
    await take(hinted.iter, 1);
    const hintedLatencies: number[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const waiting = hinted.iter.next();
      const t0 = performance.now();
      await stores.cloud.activity.append(TENANT, progressBatch(hintedTask, i, [`h-${i}`]));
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
      const reader = openReader(stores, taskId, { wake: isolatedWake });
      await take(reader.iter, 1); // Running

      const latencies: number[] = [];
      const seen: string[] = [];
      for (let i = 0; i < offsetsMs.length; i += 1) {
        const waiting = reader.iter.next();
        await sleep(offsetsMs[i]!);
        const seq = i + 1;
        const t0 = performance.now();
        await stores.cloud.activity.append(TENANT, progressBatch(taskId, seq, [`w-${seq}`]));
        const got = await waiting;
        const elapsed = performance.now() - t0;
        latencies.push(elapsed);
        expect(elapsed).toBeLessThan(fallbackMs + 250);
        if (!got.done && got.value.event.kind === 'agent' && got.value.event.event.type === 'progress' && typeof got.value.event.event.text === 'string') {
          seen.push(got.value.event.event.text);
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

    // 3. Reconnect after writer committed while reader was disconnected (close + reopen).
    const reconnectTask = 'reconnect-catchup';
    await registerAndStartTask(stores, reconnectTask, false);
    await stores.cloud.activity.append(TENANT, progressBatch(reconnectTask, 1, ['before']));
    const r0 = openReader(stores, reconnectTask);
    const [, beforeEntry] = await take(r0.iter, 2);
    await r0.iter.return!();
    await stores.cloud.activity.append(TENANT, progressBatch(reconnectTask, 2, ['during-disconnect']));
    await stores.cloud.tasks.recordStatus(TENANT, { taskId: reconnectTask, status: 'complete', agentRef: AGENT_REF });
    await closeStore(stores);

    const tReopen = performance.now();
    stores = db.open();
    const r1 = openReader(stores, reconnectTask, { after: beforeEntry!.cursor });
    const reconnected = await collectAll(r1.iter);
    const reopenCatchupMs = Number((performance.now() - tReopen).toFixed(2));
    expect(reconnected.map((entry) => entry.event)).toEqual([
      { kind: 'agent', event: { type: 'progress', text: 'during-disconnect' } },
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
