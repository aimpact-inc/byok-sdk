/**
 * Unified row-based Host Run & Extension Row Store port contract, mirroring
 * `aimpact-inc/byok-rust` `crates/byok-store/src/runs.rs` 1:1.
 *
 * Every durable state mutation — queues, runs, requests, attempts, extension
 * rows, extension place indexes, and optional mailbox messages — commits in ONE
 * atomic transaction with optimistic revision checks (`RowCheck` + `RowChange`).
 */

import type {
  Run,
  RunAttempt,
  RunAttemptCommand,
  RunChange,
  RunCommand,
  RunHome,
  RunMessage,
  RunQueue,
  RunQueueKey,
  RunRefusal,
  RunState,
  RunSubmission,
} from './run.js';
import {
  decideRun,
  forgetRun,
  reportRun,
  runQueueKey,
  sameRunSubmission,
  submitRun,
} from './run.js';
import type { TenantId } from './tenant.js';

/** Maximum conflict retries when contending writers race the same queue or row. */
export const RUN_STORE_MAX_CONFLICTS = 32;

/** Maximum signed 64-bit integer used for newest-first descending place ordering (`NEWEST_FIRST - at`). */
export const NEWEST_FIRST = 9_223_372_036_854_775_807n;

/** Extension area used by `RunStore` to persist versioned `RunAttempt` records atomically alongside runs. */
export const RUN_ATTEMPT_EXTENSION_AREA = 'run.attempt';

/** A stored value paired with its monotonically increasing optimistic revision (>= 1). */
export interface Versioned<T> {
  readonly revision: number;
  readonly value: T;
}

/** One secondary index entry in `extension_places` maintained atomically with its row. */
export interface RowPlace {
  readonly index: string;
  /** Entries of one group sort ascending by `(at, key)`. */
  readonly group: string;
  readonly at: bigint;
}

/**
 * A row read during decision-making that is NOT written, yet whose revision
 * (or absence, when `revision === null`) must still hold at commit time.
 */
export interface RowCheck {
  readonly area: string;
  readonly key: string;
  /** Expected revision (`>= 1`), or `null` to require that the row still does not exist. */
  readonly revision: number | null;
}

/**
 * A single row write in `extension_rows` (+ full replacement of its `extension_places`).
 * Rows are never deleted so revisions never repeat.
 */
export interface RowChange {
  readonly area: string;
  readonly key: string;
  /** Revision this body was computed from, or `null` to insert a new row at revision 1. */
  readonly expected: number | null;
  readonly body: string;
  /** Secondary index entries in `extension_places` for this row. */
  readonly places?: readonly RowPlace[];
  /** Wake timestamp (`bigint` ms) indexed in `waking_rows`, or `null` / absent for none. */
  readonly wake?: bigint | null;
}

/** One run transition ready to persist inside a {@link RunCommit}. */
export interface RunChangeInput {
  readonly key: RunQueueKey;
  readonly change: RunChange;
  /** Expected queue revision, or `null` when creating the queue row. */
  readonly expectedQueue: number | null;
  /** Expected attempt revision when updating `change.attempt`, or `null`. */
  readonly expectedAttempt: number | null;
  /** Submission request body when creating a new run. */
  readonly request?: string;
}

/** A mailbox notification committed atomically alongside rows/runs. */
export interface RunMail {
  readonly installation: string;
  readonly messageId: string;
  readonly kind: 'row' | 'offer' | 'cancel';
  readonly body: string;
}

/**
 * Authoritative offer metadata produced by {@link RunMailboxEncoder.prepareOffer} so a
 * `RunStore` commit writes `task_attempt`/`task`, `request_receipt`/`device_request_receipts`,
 * and the canonical `task.offer` mailbox/outbox row in one atomic transaction.
 */
export interface EncodedRunOffer {
  readonly messageId: string;
  readonly agentRef: { readonly agentId: string; readonly profileRevision: string };
  readonly offerReceipt: { readonly key: string; readonly body: string };
  readonly encodeAtSeq: (seq: number) => string;
}

/**
 * Host/wire codec injected into row-based {@link RunStore} implementations so the `store`
 * layer never imports wire schemas directly while still emitting valid current-protocol envelopes.
 */
export interface RunMailboxEncoder {
  encodeMessage(input: {
    readonly id: string;
    readonly ts: string;
    readonly seq: number;
    readonly message: RunMessage;
    readonly requestBody: string | null;
  }): string;
  prepareOffer?(input: {
    readonly tenant: TenantId;
    readonly installation: string;
    readonly ts: string;
    readonly message: Extract<RunMessage, { readonly type: 'offer' }>;
    readonly requestBody: string | null;
  }): EncodedRunOffer | Promise<EncodedRunOffer>;
  offerMessageId?(input: {
    readonly tenant: TenantId;
    readonly installation: string;
    readonly taskId: string;
    readonly agentRef: { readonly agentId: string; readonly profileRevision: string };
  }): string | Promise<string>;
  stampMail(body: string, seq: number): string;
}

/**
 * Everything written in ONE durable transaction: run changes in order,
 * read-only row revision checks, row upserts + place index replacements,
 * and optional mailbox delivery.
 */
export interface RunCommit {
  readonly runs: readonly RunChangeInput[];
  readonly checks: readonly RowCheck[];
  readonly rows: readonly RowChange[];
  readonly mail?: RunMail;
}

/** A consistent snapshot of one run, its queue, its active/target attempt, and next queued run. */
export interface RunScope {
  readonly run: Run;
  readonly queue: Versioned<RunQueue>;
  readonly attempt: Versioned<RunAttempt> | null;
  readonly next: Run | null;
}

/** A run whose wake or end timestamp was returned by a time-indexed scan. */
export interface DueRun {
  readonly at: bigint;
  readonly tenantId: TenantId;
  readonly runId: string;
}

/** An extension row whose `wake` timestamp was returned by `wakingRows`. */
export interface WakingRow {
  readonly at: bigint;
  readonly tenantId: TenantId;
  readonly key: string;
}

/** Result of applying one run step (`submit`, `execute`, or `report`). */
export type RunApplied = 'committed' | 'replayed';

export type RunStoreErrorCode =
  | 'store_conflict'
  | 'not_registered'
  | 'nul_byte'
  | 'run_not_found'
  | 'run_id_reused'
  | 'run_refused';

export class RunStoreError extends Error {
  constructor(readonly code: RunStoreErrorCode, message: string) {
    super(message);
    this.name = 'RunStoreError';
  }
}

export class StoreConflictError extends RunStoreError {
  constructor(message = 'Concurrent row or queue revision conflict') {
    super('store_conflict', message);
    this.name = 'StoreConflictError';
  }
}

export class StoreNotRegisteredError extends RunStoreError {
  constructor(installation: string) {
    super('not_registered', `Installation ${installation} is not registered in this tenant`);
    this.name = 'StoreNotRegisteredError';
  }
}

export class StoreNulByteError extends RunStoreError {
  constructor(message = 'Store text fields must not contain NUL bytes') {
    super('nul_byte', message);
    this.name = 'StoreNulByteError';
  }
}

export class RunNotFoundError extends RunStoreError {
  constructor(id: string) {
    super('run_not_found', `Run or attempt ${id} does not exist`);
    this.name = 'RunNotFoundError';
  }
}

export class RunIdReusedError extends RunStoreError {
  constructor(id: string) {
    super('run_id_reused', `Run id ${id} is already used for a different request`);
    this.name = 'RunIdReusedError';
  }
}

export class RunRefusedError extends RunStoreError {
  constructor(readonly refusal: RunRefusal) {
    super('run_refused', `Run step refused: ${refusal}`);
    this.name = 'RunRefusedError';
  }
}

/** Encodes {@link RunHome} into the canonical `lane` column value shared by SQLite and Postgres. */
export function runLaneKey(home: RunHome): string {
  return home.access === 'writer' ? '' : `r:${home.lane}`;
}

/** Rejects NUL (`\0`) bytes in any text persisted to Postgres/SQLite TEXT columns. */
export function assertNoNulText(value: string, label = 'value'): void {
  if (value.includes('\0')) {
    throw new StoreNulByteError(`${label} contains a NUL byte`);
  }
}

/** Validates every text field in a {@link RunCommit} for NUL bytes and duplicate place keys. */
export function validateRunCommit(commit: RunCommit): void {
  for (const runChange of commit.runs) {
    if (runChange.request !== undefined) assertNoNulText(runChange.request, 'run.request');
    assertNoNulText(runChange.key.installation, 'run.installation');
    assertNoNulText(runChange.key.agent, 'run.agent');
    if (runChange.key.home.access === 'reader') assertNoNulText(runChange.key.home.lane, 'run.lane');
  }
  for (const check of commit.checks) {
    assertNoNulText(check.area, 'check.area');
    assertNoNulText(check.key, 'check.key');
  }
  for (const row of commit.rows) {
    assertNoNulText(row.area, 'row.area');
    assertNoNulText(row.key, 'row.key');
    assertNoNulText(row.body, 'row.body');
    if (row.wake !== undefined && row.wake !== null && row.wake < 0n) {
      throw new RangeError(`Negative wake timestamp ${row.wake} on ${row.area}/${row.key}`);
    }
    if (row.places !== undefined) {
      const seen = new Set<string>();
      for (const place of row.places) {
        assertNoNulText(place.index, 'place.index');
        assertNoNulText(place.group, 'place.group');
        if (place.at < 0n) {
          throw new RangeError(`Negative place.at ${place.at} on ${row.area}/${row.key}`);
        }
        const id = `${place.index}\0${place.group}\0${place.at.toString()}`;
        if (seen.has(id)) {
          throw new RangeError(`Duplicate place (${place.index}, ${place.group}, ${place.at}) on ${row.area}/${row.key}`);
        }
        seen.add(id);
      }
    }
  }
  if (commit.mail !== undefined) {
    assertNoNulText(commit.mail.installation, 'mail.installation');
    assertNoNulText(commit.mail.messageId, 'mail.messageId');
    assertNoNulText(commit.mail.body, 'mail.body');
  }
}

/** Key identifying one row in `extension_rows`. */
export interface RowKey {
  readonly area: string;
  readonly key: string;
}

/** Composite map key for {@link ExtensionRowStore.loadRows}. */
export function extensionRowMapKey(area: string, key: string): string {
  return `${area}\0${key}`;
}

/**
 * Row-based extension store backed by `extension_rows` and `extension_places`.
 * Every operation reads/writes O(1) rows (or O(limit) index entries), never scanning history.
 */
export interface ExtensionRowStore {
  loadRow(tenant: TenantId, area: string, key: string): Promise<Versioned<string> | null>;
  loadRows(tenant: TenantId, keys: readonly RowKey[]): Promise<ReadonlyMap<string, Versioned<string>>>;
  places(
    tenant: TenantId,
    area: string,
    index: string,
    group: string,
    options?: { readonly after?: { readonly at: bigint; readonly key: string }; readonly limit?: number },
  ): Promise<readonly { readonly at: bigint; readonly key: string }[]>;
  countPlaces(
    tenant: TenantId,
    area: string,
    index: string,
    group: string,
    options?: { readonly upTo?: { readonly at: bigint; readonly key: string } },
  ): Promise<number>;
  wakingRows(
    area: string,
    until: bigint,
    options?: { readonly after?: WakingRow; readonly limit?: number },
  ): Promise<readonly WakingRow[]>;
  writeRows(
    tenant: TenantId,
    input: { readonly checks?: readonly RowCheck[]; readonly rows: readonly RowChange[] },
  ): Promise<void>;
}

/**
 * Unified row-based Host Run + Extension Store mirroring `byok_store::runs::RunStore`.
 * Every step commits queues, runs, requests, attempts, extension rows, places, and mail
 * in ONE atomic transaction.
 */
export interface RunStore extends ExtensionRowStore {
  loadRun(tenant: TenantId, runId: string): Promise<Run | null>;
  loadRequest(tenant: TenantId, runId: string): Promise<string | null>;
  loadQueue(tenant: TenantId, key: RunQueueKey): Promise<Versioned<RunQueue> | null>;
  loadAttempt(tenant: TenantId, attemptId: string): Promise<Versioned<RunAttempt> | null>;
  scope(tenant: TenantId, runId: string, attemptId?: string): Promise<RunScope | null>;
  commit(tenant: TenantId, commit: RunCommit): Promise<void>;
  due(now: bigint, options?: { readonly after?: DueRun; readonly limit?: number }): Promise<readonly DueRun[]>;
  ended(until: bigint, options?: { readonly after?: DueRun; readonly limit?: number }): Promise<readonly DueRun[]>;
  forgetRun(tenant: TenantId, run: Run, rows?: readonly RowChange[]): Promise<void>;
  nextWake(): Promise<bigint | null>;
  openRun(tenant: TenantId, installation: string): Promise<string | null>;
}

export type RunStep =
  | { readonly kind: 'submit'; readonly submission: RunSubmission; readonly request: string }
  | { readonly kind: 'execute'; readonly runId: string; readonly command: Exclude<RunCommand, { readonly type: 'report' }> }
  | { readonly kind: 'report'; readonly attemptId: string; readonly command: RunAttemptCommand };

/** Additional extension rows, checks, and chained run submissions joined to a run step commit. */
export interface RunJoined {
  readonly checks?: readonly RowCheck[];
  readonly rows?: readonly RowChange[];
  readonly submissions?: readonly { readonly submission: RunSubmission; readonly request: string }[];
  readonly mail?: RunMail;
}

export type RunJoinFn = (change: RunChange) => RunJoined | Promise<RunJoined>;

function sameQueueKey(a: RunQueueKey, b: RunQueueKey): boolean {
  if (a.installation !== b.installation || a.agent !== b.agent || a.home.access !== b.home.access) {
    return false;
  }
  return a.home.access === 'writer' || (b.home.access === 'reader' && a.home.lane === b.home.lane);
}

async function createRunChange(
  store: RunStore,
  tenant: TenantId,
  submission: RunSubmission,
  request: string,
  now: bigint,
  earlier: readonly RunChangeInput[],
): Promise<RunChangeInput> {
  const key = runQueueKey(submission);
  let expectedQueue: number | null = null;
  let queue: RunQueue = { holder: null, last: 0n };

  let foundEarlier = false;
  for (let idx = earlier.length - 1; idx >= 0; idx -= 1) {
    const prev = earlier[idx]!;
    if (prev.change.queue !== null && sameQueueKey(prev.key, key)) {
      expectedQueue = prev.expectedQueue === null ? 1 : prev.expectedQueue + 1;
      queue = prev.change.queue;
      foundEarlier = true;
      break;
    }
  }
  if (!foundEarlier) {
    const stored = await store.loadQueue(tenant, key);
    if (stored !== null) {
      expectedQueue = stored.revision;
      queue = stored.value;
    }
  }
  const decided = submitRun(submission, queue, now);
  if (decided.decision === 'refuse') {
    throw new RunRefusedError(decided.refusal);
  }
  return {
    key,
    change: decided.change,
    expectedQueue,
    expectedAttempt: null,
    request,
  };
}

async function hasRequestContent(
  store: RunStore,
  tenant: TenantId,
  run: Run,
  content: string,
  digestFn?: (content: string) => string | Promise<string>,
): Promise<boolean> {
  if (run.forgotten === null) {
    const stored = await store.loadRequest(tenant, run.submission.id);
    if (stored !== null) return stored === content;
  }
  const latest = await store.loadRun(tenant, run.submission.id);
  if (latest?.forgotten == null || digestFn === undefined) return false;
  return latest.forgotten === (await digestFn(content));
}

async function decideStep(
  store: RunStore,
  tenant: TenantId,
  step: RunStep,
  now: bigint,
  digestFn?: (content: string) => string | Promise<string>,
): Promise<RunChangeInput | null> {
  let runId: string;
  let attemptId: string | undefined;

  if (step.kind === 'submit') {
    const existing = await store.loadRun(tenant, step.submission.id);
    if (existing === null) {
      return createRunChange(store, tenant, step.submission, step.request, now, []);
    }
    const same = sameRunSubmission(existing.submission, step.submission)
      && (await hasRequestContent(store, tenant, existing, step.request, digestFn));
    if (same) return null;
    throw new RunIdReusedError(step.submission.id);
  }
  if (step.kind === 'execute') {
    runId = step.runId;
  } else {
    const found = await store.loadAttempt(tenant, step.attemptId);
    if (found === null) throw new RunNotFoundError(step.attemptId);
    runId = found.value.run;
    attemptId = step.attemptId;
  }

  const scope = await store.scope(tenant, runId, attemptId);
  if (scope === null) throw new RunNotFoundError(runId);

  const state: RunState = {
    queue: scope.queue.value,
    run: scope.run,
    attempt: scope.attempt?.value ?? null,
    next: scope.next,
  };
  const decision = step.kind === 'execute'
    ? decideRun(state, step.command, now)
    : reportRun(state, step.command, now);

  if (decision.decision === 'refuse') throw new RunRefusedError(decision.refusal);
  if (decision.decision === 'replay') return null;

  return {
    key: runQueueKey(scope.run.submission),
    change: decision.change,
    expectedQueue: scope.queue.revision,
    expectedAttempt: scope.attempt?.revision ?? null,
  };
}

/**
 * Executes one run step together with optional joined extension rows / checks /
 * chained run submissions in ONE atomic transaction, retrying optimistic
 * conflicts up to {@link RUN_STORE_MAX_CONFLICTS} times.
 */
export async function applyRunStep(
  store: RunStore,
  tenant: TenantId,
  step: RunStep,
  now: bigint,
  options?: {
    readonly join?: RunJoinFn;
    readonly digest?: (content: string) => string | Promise<string>;
  },
): Promise<RunApplied> {
  let lastError: Error = new StoreConflictError();
  for (let attempt = 0; attempt < RUN_STORE_MAX_CONFLICTS; attempt += 1) {
    const change = await decideStep(store, tenant, step, now, options?.digest);
    if (change === null) return 'replayed';

    const joined = options?.join === undefined ? undefined : await options.join(change.change);
    const runs: RunChangeInput[] = [change];
    let retryIdReused = false;
    for (const sub of joined?.submissions ?? []) {
      const existing = await store.loadRun(tenant, sub.submission.id);
      if (existing !== null) {
        lastError = new RunIdReusedError(sub.submission.id);
        retryIdReused = true;
        break;
      }
      runs.push(await createRunChange(store, tenant, sub.submission, sub.request, now, runs));
    }
    if (retryIdReused) continue;

    const commit: RunCommit = {
      runs,
      checks: joined?.checks ?? [],
      rows: joined?.rows ?? [],
      ...(joined?.mail === undefined ? {} : { mail: joined.mail }),
    };
    try {
      await store.commit(tenant, commit);
      return 'committed';
    } catch (error) {
      if (error instanceof StoreConflictError) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export function submitRunStep(
  store: RunStore,
  tenant: TenantId,
  submission: RunSubmission,
  request: string,
  now: bigint,
  options?: { readonly join?: RunJoinFn; readonly digest?: (content: string) => string | Promise<string> },
): Promise<RunApplied> {
  return applyRunStep(store, tenant, { kind: 'submit', submission, request }, now, options);
}

export function executeRunStep(
  store: RunStore,
  tenant: TenantId,
  runId: string,
  command: Exclude<RunCommand, { readonly type: 'report' }>,
  now: bigint,
  options?: { readonly join?: RunJoinFn },
): Promise<RunApplied> {
  return applyRunStep(store, tenant, { kind: 'execute', runId, command }, now, options);
}

export function reportRunStep(
  store: RunStore,
  tenant: TenantId,
  attemptId: string,
  command: RunAttemptCommand,
  now: bigint,
  options?: { readonly join?: RunJoinFn },
): Promise<RunApplied> {
  return applyRunStep(store, tenant, { kind: 'report', attemptId, command }, now, options);
}

/** Forgets an ended run's request content once retention expires, retrying on conflict. */
export async function forgetRunStep(
  store: RunStore,
  tenant: TenantId,
  runId: string,
  keepMs: bigint,
  now: bigint,
  digestFn: (content: string) => string | Promise<string>,
  rows: readonly RowChange[] = [],
): Promise<boolean> {
  for (let attempt = 0; attempt < RUN_STORE_MAX_CONFLICTS; attempt += 1) {
    const stored = await store.loadRun(tenant, runId);
    if (stored === null) return false;
    const content = await store.loadRequest(tenant, runId);
    if (content === null) return false;
    const next = forgetRun(stored, await digestFn(content), keepMs, now);
    if (next === null) return false;
    try {
      await store.forgetRun(tenant, next, rows);
      return true;
    } catch (error) {
      if (error instanceof StoreConflictError) continue;
      throw error;
    }
  }
  throw new StoreConflictError();
}

/** Writes extension rows with read-only revision checks in one transaction (no run changes). */
export function writeExtensionRows(
  store: RunStore,
  tenant: TenantId,
  checks: readonly RowCheck[],
  rows: readonly RowChange[],
): Promise<void> {
  return store.commit(tenant, { runs: [], checks, rows });
}

/** Writes extension rows together with an installation mailbox notification in one transaction. */
export function tellExtensionRow(
  store: RunStore,
  tenant: TenantId,
  mail: RunMail,
  row: RowChange,
  checks: readonly RowCheck[] = [],
  extraRows: readonly RowChange[] = [],
): Promise<void> {
  return store.commit(tenant, {
    runs: [],
    checks,
    rows: [row, ...extraRows],
    mail,
  });
}
