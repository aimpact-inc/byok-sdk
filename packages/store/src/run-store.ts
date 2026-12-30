/**
 * Unified row-based Host Run & Extension Row Store port contract, mirroring
 * `aimpact-inc/byok-rust` `crates/byok-store/src/runs.rs` 1:1.
 *
 * Every durable state mutation — queues, runs, requests, attempts, extension
 * rows, extension place indexes, and optional mailbox messages — commits in ONE
 * atomic transaction with optimistic revision checks (`RowCheck` + `RowChange`).
 */

import type {
  Attempt,
  AttemptId,
  Change,
  ContentHash,
  Home,
  InstallationId,
  Message,
  Queue,
  QueueKey,
  Run,
  RunId,
  State,
  Submission,
} from '@byok-sdk/kernel';
import type { Command as AttemptCommand } from '@byok-sdk/kernel/attempt';
import type { Command, Refusal } from '@byok-sdk/kernel/run';
import { type Digest, type Keep, digest, forgetEndedRun, forgetRun, runQueueKey, submitRun } from '@byok-sdk/kernel';
import { decideRun, reportRun, sameRunSubmission } from '@byok-sdk/kernel/internal';
import type { TenantId } from '@byok-sdk/kernel';

/** Maximum conflict retries when contending writers race the same queue or row. */
export const RUN_STORE_MAX_CONFLICTS = 32;

/** Maximum signed 64-bit integer used for newest-first descending place ordering (`NEWEST_FIRST - at`). */
export const NEWEST_FIRST = 9_223_372_036_854_775_807n;

/** Extension area used by `RunStore` to persist versioned `Attempt` records atomically alongside runs. */
export const RUN_ATTEMPT_EXTENSION_AREA = 'run.attempt';

/** A stored value paired with its monotonically increasing optimistic revision (>= 1). */
export interface Versioned<T> {
  readonly revision: number;
  readonly value: T;
}

/** One secondary index entry in `extension_places` maintained atomically with its row. */
export interface Place {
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
  readonly places?: readonly Place[];
  /** Wake timestamp (`bigint` ms) indexed in `waking_rows`, or `null` / absent for none. */
  readonly wake?: bigint | null;
  /**
   * The committed objects that this row names, such as the images of a message whose run does not exist
   * yet. They replace what the row held before, so an empty list lets go of everything. Without this
   * field the row keeps what it holds. A run holds what it uses for itself, so its end takes nothing
   * from the row. Only a {@link RunStore} can hold objects.
   */
  readonly holds?: readonly HeldObject[];
}

/** One run transition ready to persist inside a {@link RunCommit}. */
export interface RunChange {
  readonly key: QueueKey;
  readonly change: Change;
  /** Expected queue revision, or `null` when creating the queue row. */
  readonly expectedQueue: number | null;
  /** Expected attempt revision when updating `change.attempt`, or `null`. */
  readonly expectedAttempt: number | null;
  /** Submission request body when creating a new run. */
  readonly request?: string;
}

/**
 * What the Host says to an installation: a reference to stored state. The Host renders the message
 * from that state on each poll, so no copy of a content has to be found, counted or expired.
 */
export type Mail =
  /** The content of an offer is the request of its run. */
  | { readonly kind: 'attempt'; readonly message: Message }
  | ({ readonly kind: 'row' } & RowMail);

/** Points to a row that the same commit writes and that may change later. */
export interface RowMail {
  readonly area: string;
  readonly key: string;
  /** The id of the message, not the revision of the row. The owner of the row knows by it whether the message still counts. */
  readonly version: string;
  /** The attempt that the message is about. It goes with the content of the run. Without one it goes when the device acknowledges it. */
  readonly attempt?: AttemptId;
}

/** An object that somebody needs. Clean-up leaves it alone. Without such a committed object, the commit fails with {@link ObjectNotHereError}. */
export interface HeldObject {
  readonly hash: ContentHash;
  readonly byteSize: bigint;
  readonly contentType: string;
}

/** A committed object that a run needs until {@link RunStore.forgetRun}, such as sealed content outside its request. */
export interface BlobHold extends HeldObject {
  readonly run: RunId;
  /** Without such an object, the commit goes on and holds nothing for it. Otherwise it fails with {@link ObjectNotHereError}. */
  readonly ifHere?: true;
}

/** Who the references of {@link BlobHold} belong to in `object_reference`. */
export const RUN_REFERENCE_KIND = 'run';
/** Who the references of {@link RowChange.holds} belong to. */
export const ROW_REFERENCE_KIND = 'row';

export function rowReferenceId({ area, key }: RowKey): string {
  return JSON.stringify([area, key]);
}

/** A stored message. The sequence numbers of one installation start at 1 and grow by 1. */
export interface Delivery {
  readonly seq: number;
  readonly mail: Mail;
}

/** The attempt with whose run the message goes, or `null`. */
export function mailAttempt(mail: Mail): AttemptId | null {
  return mail.kind === 'attempt' ? mail.message.attempt : mail.attempt ?? null;
}

/** Tells that there may be news. See {@link RunStore.listen} and {@link RunStore.listenTenant}. */
export interface News {
  readonly arrived: Promise<void>;
  /** Ends the listening of a caller that no longer waits. */
  close(): void;
}

/** A hold of a run without content would never be released. */
export const HELD_BY_NO_RUN = 'The run of a hold was forgotten';

/**
 * Everything written in ONE durable transaction: run changes in order,
 * read-only row revision checks, row upserts + place index replacements,
 * holds of runs and rows on objects, and a message beside those of the runs. It fails with
 * {@link ObjectNotHereError} when an object to hold is not committed, and with
 * {@link StoreConflictError} when the run that holds it was forgotten.
 */
export interface Commit {
  readonly runs: readonly RunChange[];
  readonly checks: readonly RowCheck[];
  readonly rows: readonly RowChange[];
  readonly holds?: readonly BlobHold[];
  readonly mail?: { readonly installation: InstallationId; readonly mail: RowMail };
}

/** A consistent snapshot of one run, its queue, its active/target attempt, and next queued run. */
export interface Scope {
  readonly run: Run;
  readonly queue: Versioned<Queue>;
  readonly attempt: Versioned<Attempt> | null;
  readonly next: Run | null;
}

/** A run whose wake or end timestamp was returned by a time-indexed scan. */
export interface Due {
  readonly at: bigint;
  readonly tenantId: TenantId;
  readonly runId: RunId;
}

/** An extension row whose `wake` timestamp was returned by `wakingRows`. */
export interface WakingRow {
  readonly at: bigint;
  readonly tenantId: TenantId;
  readonly key: string;
}

/** Result of applying one run step (`submit`, `execute`, or `report`). */
export type Applied = 'committed' | 'replayed';

/** The code of a {@link RunStoreError}. */
export type RunStoreErrorCode =
  | 'store_conflict'
  | 'not_registered'
  | 'nul_byte'
  | 'run_not_found'
  | 'run_id_reused'
  | 'run_refused'
  | 'object_not_here'
  | 'join_refused';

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
  constructor(installation: InstallationId) {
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
  constructor(readonly refusal: Refusal) {
    super('run_refused', `Run step refused: ${refusal}`);
    this.name = 'RunRefusedError';
  }
}

/** Another commit may have removed the object, or it was never committed with this size. */
export class ObjectNotHereError extends RunStoreError {
  constructor(readonly hash: ContentHash) {
    super('object_not_here', `Object ${hash} is not committed in this tenant with the given size`);
    this.name = 'ObjectNotHereError';
  }
}

/** A join throws this to refuse the step. Nothing is written, and the caller of the step gets it. */
export class JoinRefusedError<R = unknown> extends RunStoreError {
  constructor(readonly refusal: R) {
    super('join_refused', 'The other aggregate refused the step');
    this.name = 'JoinRefusedError';
  }
}

/** Encodes {@link RunHome} into the canonical `lane` column value shared by SQLite and Postgres. */
export function runLaneKey(home: Home): string {
  return home.access === 'writer' ? '' : `r:${home.lane}`;
}

/** Rejects NUL (`\0`) bytes in any text persisted to Postgres/SQLite TEXT columns. */
function assertNoNulText(value: string, label = 'value'): void {
  if (value.includes('\0')) {
    throw new StoreNulByteError(`${label} contains a NUL byte`);
  }
}

/** Validates every text field in a {@link RunCommit} for NUL bytes and duplicate place keys. */
export function validateRunCommit(commit: Commit): void {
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
    for (const object of row.holds ?? []) assertNoNulText(object.contentType, 'row.holds.contentType');
  }
  for (const hold of commit.holds ?? []) assertNoNulText(hold.contentType, 'hold.contentType');
  if (commit.mail !== undefined) {
    assertNoNulText(commit.mail.installation, 'mail.installation');
    assertNoNulText(commit.mail.mail.area, 'mail.area');
    assertNoNulText(commit.mail.mail.key, 'mail.key');
    assertNoNulText(commit.mail.mail.version, 'mail.version');
  }
}

/**
 * The areas whose rows hang on a device. While such a row has its place, in the index
 * {@link DEVICE_PLACES} with the installation as the group, a revocation of the device is unfinished.
 */
export const DEVICE_ROW_AREAS = ['agent-homes', 'input-preparations'] as const;
export const DEVICE_PLACES = 'device';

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
 *
 * A new run, or a message of {@link Commit.mail}, for an installation that is not registered in the
 * tenant, or that is being revoked, fails with {@link StoreNotRegisteredError}. The messages of a run
 * step are not checked, so a run of a revoked installation can still be closed.
 */
export interface RunStore extends ExtensionRowStore {
  loadRun(tenant: TenantId, runId: RunId): Promise<Run | null>;
  loadRequest(tenant: TenantId, runId: RunId): Promise<string | null>;
  loadQueue(tenant: TenantId, key: QueueKey): Promise<Versioned<Queue> | null>;
  loadAttempt(tenant: TenantId, attemptId: AttemptId): Promise<Versioned<Attempt> | null>;
  scope(tenant: TenantId, runId: RunId, attemptId?: AttemptId): Promise<Scope | null>;
  commit(tenant: TenantId, commit: Commit): Promise<void>;
  due(now: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]>;
  ended(until: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]>;
  /** Stores a run that has let go of its content, and removes its request, its holds and every message about its attempts. */
  forgetRun(tenant: TenantId, run: Run, rows?: readonly RowChange[]): Promise<void>;
  nextWake(): Promise<bigint | null>;
  /** A run that has not ended. One that holds a queue comes last, so that ending them in this order starts nothing. */
  openRun(tenant: TenantId, installation: InstallationId): Promise<RunId | null>;
  /** Messages with a sequence number above `after`, in order. */
  deliveries(tenant: TenantId, installation: InstallationId, after: number, limit: number): Promise<readonly Delivery[]>;
  /** The position up to which the installation was given its messages, or 0. */
  delivered(tenant: TenantId, installation: InstallationId): Promise<number>;
  /** Raises {@link delivered}. It never goes back. */
  markDelivered(tenant: TenantId, installation: InstallationId, upTo: number): Promise<void>;
  /** Removes the messages up to `upTo` that are about no attempt. It writes only when there is one. */
  dropAcknowledged(tenant: TenantId, installation: InstallationId, upTo: number): Promise<void>;
  /**
   * Listens from the moment that this resolves, for the next commit that sends a message to the
   * installation. Read after this call and before the wait, and no news can fall between the two. It
   * may tell without news, and it may miss what another process wrote.
   */
  listen(tenant: TenantId, installation: InstallationId): Promise<News>;
  /** Like {@link listen}, for the next commit of this tenant that changes a run or a row. */
  listenTenant(tenant: TenantId): Promise<News>;
}

export type Step =
  | { readonly kind: 'submit'; readonly submission: Submission; readonly request: string }
  | { readonly kind: 'execute'; readonly runId: RunId; readonly command: Command }
  | { readonly kind: 'report'; readonly attemptId: AttemptId; readonly command: AttemptCommand };

/** Additional extension rows, checks, holds, and chained run submissions joined to a run step commit. */
export interface Joined {
  readonly checks?: readonly RowCheck[];
  readonly rows?: readonly RowChange[];
  readonly holds?: readonly BlobHold[];
  readonly submissions?: readonly { readonly submission: Submission; readonly request: string }[];
}

/** Adds rows, checks and runs to the commit of a run step, after it saw what the step changes. */
export type Join = (change: Change) => Joined | Promise<Joined>;

/** What goes into the commit of a step beside its run. Both are asked again after a lost race, and neither for a replay. */
export interface StepOptions {
  readonly join?: Join;
  /** Rows that follow from every change of the commit, so also from the runs that `join` adds. */
  readonly rows?: (changes: readonly Change[]) => Promise<readonly RowChange[]>;
}

function sameQueueKey(a: QueueKey, b: QueueKey): boolean {
  if (a.installation !== b.installation || a.agent !== b.agent || a.home.access !== b.home.access) {
    return false;
  }
  return a.home.access === 'writer' || (b.home.access === 'reader' && a.home.lane === b.home.lane);
}

async function createRunChange(
  store: RunStore,
  tenant: TenantId,
  submission: Submission,
  request: string,
  now: bigint,
  earlier: readonly RunChange[],
): Promise<RunChange> {
  const key = runQueueKey(submission);
  let expectedQueue: number | null = null;
  let queue: Queue = { holder: null, last: 0n };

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

/** What stays of a request when its content goes, as `sha256:<hex>`. */
export async function requestDigest(content: string): Promise<Digest> {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return digest(`sha256:${Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')}`);
}

async function hasRequestContent(
  store: RunStore,
  tenant: TenantId,
  run: Run,
  content: string,
): Promise<boolean> {
  if (run.forgotten === null) {
    const stored = await store.loadRequest(tenant, run.submission.id);
    if (stored !== null) return stored === content;
  }
  const latest = await store.loadRun(tenant, run.submission.id);
  if (latest?.forgotten == null) return false;
  return latest.forgotten === (await requestDigest(content));
}

async function decideStep(
  store: RunStore,
  tenant: TenantId,
  step: Step,
  now: bigint,
): Promise<RunChange | null> {
  let runId: RunId;
  let attemptId: AttemptId | undefined;

  if (step.kind === 'submit') {
    const existing = await store.loadRun(tenant, step.submission.id);
    if (existing === null) {
      return createRunChange(store, tenant, step.submission, step.request, now, []);
    }
    const same = sameRunSubmission(existing.submission, step.submission)
      && (await hasRequestContent(store, tenant, existing, step.request));
    if (same) return null;
    throw new RunIdReusedError(step.submission.id);
  }
  if (step.kind === 'execute') {
    runId = step.runId;
  } else {
    const found = await store.loadAttempt(tenant, step.attemptId);
    if (found === null) throw new RunNotFoundError(step.attemptId);
    // An attempt that belongs to no run has no run to report to.
    if (found.value.run === undefined) throw new RunNotFoundError(step.attemptId);
    runId = found.value.run;
    attemptId = step.attemptId;
  }

  const scope = await store.scope(tenant, runId, attemptId);
  if (scope === null) throw new RunNotFoundError(runId);

  const state: State = {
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
  step: Step,
  now: bigint,
  options?: StepOptions,
): Promise<Applied> {
  let lastError: Error = new StoreConflictError();
  for (let attempt = 0; attempt < RUN_STORE_MAX_CONFLICTS; attempt += 1) {
    const change = await decideStep(store, tenant, step, now);
    if (change === null) return 'replayed';

    const joined = options?.join === undefined ? undefined : await options.join(change.change);
    const runs: RunChange[] = [change];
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

    const commit: Commit = {
      runs,
      checks: joined?.checks ?? [],
      rows: [...joined?.rows ?? [], ...await options?.rows?.(runs.map((run) => run.change)) ?? []],
      holds: joined?.holds ?? [],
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
  submission: Submission,
  request: string,
  now: bigint,
  options?: StepOptions,
): Promise<Applied> {
  return applyRunStep(store, tenant, { kind: 'submit', submission, request }, now, options);
}

export function executeRunStep(
  store: RunStore,
  tenant: TenantId,
  runId: RunId,
  command: Command,
  now: bigint,
  options?: StepOptions,
): Promise<Applied> {
  return applyRunStep(store, tenant, { kind: 'execute', runId, command }, now, options);
}

export function reportRunStep(
  store: RunStore,
  tenant: TenantId,
  attemptId: AttemptId,
  command: AttemptCommand,
  now: bigint,
  options?: StepOptions,
): Promise<Applied> {
  return applyRunStep(store, tenant, { kind: 'report', attemptId, command }, now, options);
}

/**
 * Lets go of the content of a run that ended at least `keep` ago, with the changes of `rows`. They
 * are read again after a lost race. Returns whether something was written.
 */
export function forgetRunStep(
  store: RunStore,
  tenant: TenantId,
  runId: RunId,
  keep: Keep,
  now: bigint,
  rows?: (run: Run) => Promise<readonly RowChange[]>,
): Promise<boolean> {
  return forgetStep(store, tenant, runId, (run, content) => forgetRun(run, content, keep, now), rows);
}

/** Like {@link forgetRunStep}, but at any time after the end of the run. */
export function forgetEndedRunStep(
  store: RunStore,
  tenant: TenantId,
  runId: RunId,
  rows?: (run: Run) => Promise<readonly RowChange[]>,
): Promise<boolean> {
  return forgetStep(store, tenant, runId, forgetEndedRun, rows);
}

async function forgetStep(
  store: RunStore,
  tenant: TenantId,
  runId: RunId,
  forget: (run: Run, content: Digest) => Run | null,
  rows: (run: Run) => Promise<readonly RowChange[]> = async () => [],
): Promise<boolean> {
  for (let attempt = 0; attempt < RUN_STORE_MAX_CONFLICTS; attempt += 1) {
    const stored = await store.loadRun(tenant, runId);
    if (stored === null) return false;
    const content = await store.loadRequest(tenant, runId);
    if (content === null) return false;
    const next = forget(stored, await requestDigest(content));
    if (next === null) return false;
    try {
      await store.forgetRun(tenant, next, await rows(stored));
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

/**
 * Writes a row, together with other checked and changed rows, and tells an installation about it.
 * `version` is the id of the message.
 */
export function tellExtensionRow(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  row: RowChange,
  message: { readonly version: string; readonly attempt?: AttemptId },
  checks: readonly RowCheck[] = [],
  extraRows: readonly RowChange[] = [],
): Promise<void> {
  return store.commit(tenant, {
    runs: [],
    checks,
    rows: [row, ...extraRows],
    mail: { installation, mail: { area: row.area, key: row.key, ...message } },
  });
}
