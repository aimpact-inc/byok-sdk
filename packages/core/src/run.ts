/**
 * Pure run & queue transition kernel mirroring `aimpact-inc/byok-rust`
 * (`crates/byok-kernel/src/run.rs` + `attempt.rs` + `retention.rs`) 1:1.
 *
 * Zero I/O, zero store/cloud/protocol imports. All timestamps, waits, retry
 * delays, queue positions, and retention periods are unsigned 64-bit `bigint`
 * milliseconds matching Rust `u64` (with signed 64-bit `MAX_RUN_TIME` as the
 * maximum persisted deadline).
 */

export const MAX_RUN_TIME = 9_223_372_036_854_775_807n;
const MAX_U64 = 18_446_744_073_709_551_615n;
const MAX_U32 = 4_294_967_295;
export const MIN_RUN_KEEP_MS = 7n * 24n * 60n * 60n * 1000n;

export type RunAttemptReport =
  | { readonly kind: 'completed'; readonly result: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'declined'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'interrupted' };

export type RunAttemptClosing =
  | { readonly report: RunAttemptReport }
  | { readonly retirement: { readonly cause: string } };

export type RunAttemptSettlement =
  | { readonly by: 'installation'; readonly executor: string | null; readonly report: RunAttemptReport }
  | { readonly by: 'host'; readonly executor: string | null; readonly reason: string; readonly closed_by: RunAttemptClosing }
  | { readonly by: 'retired'; readonly cause: string };

export type RunAttemptPhase =
  | { readonly phase: 'offered' }
  | { readonly phase: 'claimed'; readonly executor: string }
  | { readonly phase: 'running'; readonly executor: string }
  | { readonly phase: 'cancelling'; readonly executor: string | null; readonly reason: string }
  | { readonly phase: 'settled'; readonly settlement: RunAttemptSettlement };

export type RunAttemptOutcome =
  | { readonly status: 'completed'; readonly result: string }
  | { readonly status: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly status: 'cancelled'; readonly reason: string | null };

export interface RunAttempt {
  readonly id: string;
  readonly run: string;
  readonly installation: string;
  readonly agent: string;
  readonly phase: RunAttemptPhase;
}

export type RunAttemptCommand =
  | { readonly type: 'claim'; readonly by: string; readonly executor: string }
  | { readonly type: 'start'; readonly by: string }
  | { readonly type: 'settle'; readonly by: string; readonly executor: string | null; readonly report: RunAttemptReport }
  | { readonly type: 'cancel'; readonly reason: string }
  | { readonly type: 'retire'; readonly cause: string };

export type RunMessage =
  | { readonly type: 'offer'; readonly attempt: string; readonly agent: string }
  | { readonly type: 'cancel'; readonly attempt: string; readonly reason: string };

export type RunAttemptRefusal =
  | 'WrongInstallation'
  | 'ExecutorMismatch'
  | 'NotClaimed'
  | 'AlreadyClaimed'
  | 'Cancelled'
  | 'AlreadySettled';

export type RunHome =
  | { readonly access: 'writer' }
  | { readonly access: 'reader'; readonly lane: string };

export interface RunQueueKey {
  readonly installation: string;
  readonly agent: string;
  readonly home: RunHome;
}

export interface RunRetry {
  readonly delays: readonly bigint[];
  readonly failures: boolean;
}

export const DEFAULT_RUN_RETRY: RunRetry = Object.freeze({
  delays: Object.freeze([5n * 60_000n, 15n * 60_000n]),
  failures: false,
});

export interface RunSubmission {
  readonly id: string;
  readonly installation: string;
  readonly agent: string;
  readonly home: RunHome;
  readonly wait: bigint;
  readonly retry: RunRetry;
}

export type RunConclusion =
  | { readonly kind: 'completed'; readonly result: string }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'declined'; readonly reason: string }
  | { readonly kind: 'cancelled'; readonly reason: string | null }
  | { readonly kind: 'expired' };

export type RunPhase =
  | { readonly phase: 'queued' }
  | { readonly phase: 'waiting'; readonly until: bigint }
  | { readonly phase: 'offered' }
  | { readonly phase: 'working' }
  | { readonly phase: 'stopping' }
  | { readonly phase: 'ended'; readonly conclusion: RunConclusion };

export interface Run {
  readonly submission: RunSubmission;
  readonly submitted: bigint;
  readonly position: bigint;
  readonly attempts: number;
  readonly phase: RunPhase;
  readonly ended: bigint | null;
  readonly forgotten: string | null;
}

export interface RunQueue {
  readonly holder: string | null;
  readonly last: bigint;
}

export type RunCommand =
  | { readonly type: 'wake' }
  | { readonly type: 'cancel'; readonly reason: string }
  | { readonly type: 'retire'; readonly cause: string }
  | { readonly type: 'report'; readonly command: RunAttemptCommand };

export interface RunState {
  readonly queue: RunQueue;
  readonly run: Run;
  readonly attempt: RunAttempt | null;
  readonly next: Run | null;
}

export interface RunChange {
  readonly queue: RunQueue | null;
  readonly runs: readonly Run[];
  readonly attempt: RunAttempt | null;
  readonly started: RunAttempt | null;
  readonly messages: readonly RunMessage[];
}

export type RunRefusal = RunAttemptRefusal | 'Ended' | 'AttemptMissing' | 'WaitTooLong';

export type RunDecision =
  | { readonly decision: 'commit'; readonly change: RunChange }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: RunRefusal };

export type RunSubmitDecision =
  | { readonly decision: 'commit'; readonly change: RunChange }
  | { readonly decision: 'refuse'; readonly refusal: 'WaitTooLong' };

interface MutableChange {
  queue: RunQueue | null;
  runs: Run[];
  attempt: RunAttempt | null;
  started: RunAttempt | null;
  messages: RunMessage[];
}

type AttemptDecision =
  | { readonly decision: 'commit'; readonly next: RunAttempt; readonly messages: readonly RunMessage[] }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: RunAttemptRefusal };

function assertU64(value: bigint, label: string): void {
  if (value < 0n || value > MAX_U64) {
    throw new RangeError(`${label} (${value}) must be within unsigned 64-bit range [0, ${MAX_U64}]`);
  }
}

function assertU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(`${label} (${value}) must be within unsigned 32-bit range [0, ${MAX_U32}]`);
  }
}

function saturatingAddU64(a: bigint, b: bigint): bigint {
  const sum = a + b;
  return sum > MAX_U64 ? MAX_U64 : sum;
}

function emptyChange(): MutableChange {
  return { queue: null, runs: [], attempt: null, started: null, messages: [] };
}

function sameReport(a: RunAttemptReport, b: RunAttemptReport): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'completed':
      return b.kind === 'completed' && a.result === b.result;
    case 'failed':
      return b.kind === 'failed' && a.reason === b.reason && a.retryable === b.retryable;
    case 'declined':
      return b.kind === 'declined' && a.reason === b.reason && a.retryable === b.retryable;
    case 'cancelled':
    case 'interrupted':
      return true;
  }
}

function checkClaim(
  holder: string | null,
  echoed: string | null,
  report: RunAttemptReport,
): RunAttemptRefusal | null {
  if (holder === null || holder === echoed || report.kind === 'declined') return null;
  return 'ExecutorMismatch';
}

function offerAttemptOfRun(
  runId: string,
  attemptId: string,
  installation: string,
  agent: string,
): { readonly attempt: RunAttempt; readonly messages: readonly RunMessage[] } {
  return {
    attempt: { id: attemptId, run: runId, installation, agent, phase: { phase: 'offered' } },
    messages: [{ type: 'offer', attempt: attemptId, agent }],
  };
}

function attemptOutcome(attempt: RunAttempt): RunAttemptOutcome | null {
  const { phase } = attempt;
  switch (phase.phase) {
    case 'offered':
    case 'claimed':
    case 'running':
      return null;
    case 'cancelling':
      return { status: 'cancelled', reason: phase.reason };
    case 'settled': {
      const { settlement } = phase;
      switch (settlement.by) {
        case 'host':
          return { status: 'cancelled', reason: settlement.reason };
        case 'retired':
          return { status: 'cancelled', reason: settlement.cause };
        case 'installation': {
          const { report } = settlement;
          switch (report.kind) {
            case 'completed':
              return { status: 'completed', result: report.result };
            case 'failed':
            case 'declined':
              return { status: 'failed', reason: report.reason, retryable: report.retryable };
            case 'cancelled':
              return { status: 'cancelled', reason: null };
            case 'interrupted':
              return { status: 'failed', reason: 'interrupted', retryable: false };
          }
        }
      }
    }
  }
}

function decideAttempt(attempt: RunAttempt, command: RunAttemptCommand): AttemptDecision {
  const commit = (phase: RunAttemptPhase, messages: readonly RunMessage[] = []): AttemptDecision => ({
    decision: 'commit',
    next: { ...attempt, phase },
    messages,
  });

  switch (command.type) {
    case 'claim': {
      if (attempt.installation !== command.by) return { decision: 'refuse', refusal: 'WrongInstallation' };
      switch (attempt.phase.phase) {
        case 'offered':
          return commit({ phase: 'claimed', executor: command.executor });
        case 'claimed':
        case 'running':
          return attempt.phase.executor === command.executor
            ? { decision: 'replay' }
            : { decision: 'refuse', refusal: 'ExecutorMismatch' };
        case 'cancelling':
          return { decision: 'refuse', refusal: 'Cancelled' };
        case 'settled':
          return { decision: 'refuse', refusal: 'AlreadySettled' };
      }
    }
    case 'start': {
      if (attempt.installation !== command.by) return { decision: 'refuse', refusal: 'WrongInstallation' };
      switch (attempt.phase.phase) {
        case 'offered':
          return { decision: 'refuse', refusal: 'NotClaimed' };
        case 'claimed':
          return commit({ phase: 'running', executor: attempt.phase.executor });
        case 'running':
          return { decision: 'replay' };
        case 'cancelling':
          return { decision: 'refuse', refusal: 'Cancelled' };
        case 'settled':
          return { decision: 'refuse', refusal: 'AlreadySettled' };
      }
    }
    case 'settle': {
      if (attempt.installation !== command.by) return { decision: 'refuse', refusal: 'WrongInstallation' };
      const { phase } = attempt;
      switch (phase.phase) {
        case 'offered': {
          if (command.report.kind === 'completed' || command.report.kind === 'failed') {
            return { decision: 'refuse', refusal: 'NotClaimed' };
          }
          return commit({
            phase: 'settled',
            settlement: { by: 'installation', executor: null, report: command.report },
          });
        }
        case 'claimed':
        case 'running': {
          const mismatch = checkClaim(phase.executor, command.executor, command.report);
          if (mismatch !== null) return { decision: 'refuse', refusal: mismatch };
          if (command.report.kind === 'declined') return { decision: 'refuse', refusal: 'AlreadyClaimed' };
          return commit({
            phase: 'settled',
            settlement: { by: 'installation', executor: command.executor, report: command.report },
          });
        }
        case 'cancelling': {
          const mismatch = checkClaim(phase.executor, command.executor, command.report);
          if (mismatch !== null) return { decision: 'refuse', refusal: mismatch };
          return commit({
            phase: 'settled',
            settlement: {
              by: 'host',
              executor: phase.executor,
              reason: phase.reason,
              closed_by: { report: command.report },
            },
          });
        }
        case 'settled': {
          const { settlement } = phase;
          if (settlement.by === 'retired') return { decision: 'refuse', refusal: 'AlreadySettled' };
          const recorded = settlement.by === 'installation'
            ? settlement.report
            : 'report' in settlement.closed_by
              ? settlement.closed_by.report
              : null;
          if (recorded === null || !sameReport(recorded, command.report)) {
            return { decision: 'refuse', refusal: 'AlreadySettled' };
          }
          const mismatch = checkClaim(settlement.executor, command.executor, command.report);
          if (mismatch !== null) return { decision: 'refuse', refusal: mismatch };
          return { decision: 'replay' };
        }
      }
    }
    case 'cancel': {
      const { phase } = attempt;
      let executor: string | null;
      switch (phase.phase) {
        case 'offered':
          executor = null;
          break;
        case 'claimed':
        case 'running':
          executor = phase.executor;
          break;
        case 'cancelling':
          return { decision: 'replay' };
        case 'settled':
          return phase.settlement.by === 'host'
            ? { decision: 'replay' }
            : { decision: 'refuse', refusal: 'AlreadySettled' };
      }
      return commit(
        { phase: 'cancelling', executor, reason: command.reason },
        [{ type: 'cancel', attempt: attempt.id, reason: command.reason }],
      );
    }
    case 'retire': {
      const { phase } = attempt;
      switch (phase.phase) {
        case 'offered':
        case 'claimed':
        case 'running':
          return commit({ phase: 'settled', settlement: { by: 'retired', cause: command.cause } });
        case 'cancelling':
          return commit({
            phase: 'settled',
            settlement: {
              by: 'host',
              executor: phase.executor,
              reason: phase.reason,
              closed_by: { retirement: { cause: command.cause } },
            },
          });
        case 'settled':
          return { decision: 'replay' };
      }
    }
  }
}

export function runQueueKey(submission: RunSubmission): RunQueueKey {
  return {
    installation: submission.installation,
    agent: submission.agent,
    home: submission.home,
  };
}

export function sameRunSubmission(a: RunSubmission, b: RunSubmission): boolean {
  if (
    a.id !== b.id
    || a.installation !== b.installation
    || a.agent !== b.agent
    || a.wait !== b.wait
    || a.retry.failures !== b.retry.failures
    || a.retry.delays.length !== b.retry.delays.length
    || a.home.access !== b.home.access
  ) {
    return false;
  }
  if (a.home.access === 'reader' && b.home.access === 'reader' && a.home.lane !== b.home.lane) {
    return false;
  }
  for (let index = 0; index < a.retry.delays.length; index += 1) {
    if (a.retry.delays[index] !== b.retry.delays[index]) return false;
  }
  return true;
}

export function runDeadline(run: Run): bigint {
  return saturatingAddU64(run.submitted, run.submission.wait);
}

export function runConclusion(run: Run): RunConclusion | null {
  return run.phase.phase === 'ended' ? run.phase.conclusion : null;
}

export function runAttemptId(run: Run): string | null {
  switch (run.phase.phase) {
    case 'offered':
    case 'working':
    case 'stopping':
      return `${run.submission.id}.${run.attempts}`;
    case 'queued':
    case 'waiting':
    case 'ended':
      return null;
  }
}

export function runAttemptIds(run: Run): readonly string[] {
  assertU32(run.attempts, 'run.attempts');
  const ids: string[] = [];
  for (let n = 1; n <= run.attempts; n += 1) {
    ids.push(`${run.submission.id}.${n}`);
  }
  return ids;
}

export function runQueuedAt(run: Run): bigint | null {
  return run.phase.phase === 'queued' ? run.position : null;
}

export function runWake(run: Run): bigint | null {
  const deadline = runDeadline(run);
  switch (run.phase.phase) {
    case 'queued':
    case 'offered':
      return deadline;
    case 'waiting':
      return run.phase.until < deadline ? run.phase.until : deadline;
    case 'working':
    case 'stopping':
    case 'ended':
      return null;
  }
}

function startRun(run: Run, at: bigint, now: bigint, change: MutableChange): void {
  if (now < at || now >= runDeadline(run)) {
    change.runs.push({ ...run, phase: { phase: 'waiting', until: at } });
    return;
  }
  const attempts = run.attempts + 1;
  assertU32(attempts, 'run.attempts');
  const offered = offerAttemptOfRun(
    run.submission.id,
    `${run.submission.id}.${attempts}`,
    run.submission.installation,
    run.submission.agent,
  );
  change.started = offered.attempt;
  change.messages.push(...offered.messages);
  change.runs.push({ ...run, attempts, phase: { phase: 'offered' } });
}

function retryAt(run: Run, attempt: RunAttempt, now: bigint): bigint | null {
  if (attempt.phase.phase !== 'settled' || attempt.phase.settlement.by !== 'installation') {
    return null;
  }
  const { report } = attempt.phase.settlement;
  let repeats: boolean;
  switch (report.kind) {
    case 'declined':
      repeats = report.retryable;
      break;
    case 'failed':
      repeats = report.retryable && run.submission.retry.failures;
      break;
    case 'completed':
    case 'cancelled':
    case 'interrupted':
      repeats = false;
      break;
  }
  if (!repeats || run.attempts < 1) return null;
  const delay = run.submission.retry.delays[run.attempts - 1];
  if (delay === undefined) return null;
  const at = saturatingAddU64(now, delay);
  return at < runDeadline(run) ? at : null;
}

function cancelled(reason: string): RunConclusion {
  return { kind: 'cancelled', reason };
}

function conclude(attempt: RunAttempt, outcome: RunAttemptOutcome): RunConclusion {
  switch (outcome.status) {
    case 'completed':
      return { kind: 'completed', result: outcome.result };
    case 'failed': {
      const isDeclined = attempt.phase.phase === 'settled'
        && attempt.phase.settlement.by === 'installation'
        && attempt.phase.settlement.report.kind === 'declined';
      return isDeclined
        ? { kind: 'declined', reason: outcome.reason }
        : { kind: 'failed', reason: outcome.reason };
    }
    case 'cancelled':
      return { kind: 'cancelled', reason: outcome.reason };
  }
}

function finishRun(state: RunState, conclusion: RunConclusion, now: bigint, change: MutableChange): void {
  let holder = state.queue.holder;
  change.runs.push({
    ...state.run,
    phase: { phase: 'ended', conclusion },
    ended: now,
  });
  if (state.run.phase.phase !== 'queued') {
    holder = state.next === null ? null : state.next.submission.id;
    if (state.next !== null) {
      startRun(state.next, now, now, change);
    }
  }
  change.queue = { holder, last: state.queue.last };
}

function endRun(state: RunState, conclusion: RunConclusion, now: bigint): RunDecision {
  const change = emptyChange();
  finishRun(state, conclusion, now, change);
  return { decision: 'commit', change };
}

function followAttempt(
  state: RunState,
  attempt: RunAttempt,
  conclusionOverride: RunConclusion | null,
  now: bigint,
  change: MutableChange,
): void {
  const outcome = attemptOutcome(attempt);
  let nextPhase: RunPhase;
  if (outcome === null) {
    nextPhase = { phase: 'working' };
  } else if (attempt.phase.phase === 'cancelling' && attempt.phase.executor !== null) {
    nextPhase = { phase: 'stopping' };
  } else {
    const at = retryAt(state.run, attempt, now);
    if (at !== null) {
      change.queue = { ...state.queue };
      startRun(state.run, at, now, change);
    } else {
      const conclusion = conclusionOverride ?? conclude(attempt, outcome);
      finishRun(state, conclusion, now, change);
    }
    return;
  }

  if (nextPhase.phase !== state.run.phase.phase) {
    change.queue = { ...state.queue };
    change.runs.push({ ...state.run, phase: nextPhase });
  }
}

function forwardToAttempt(
  state: RunState,
  command: RunAttemptCommand,
  conclusionOverride: RunConclusion | null,
  now: bigint,
): RunDecision {
  if (state.attempt === null) return { decision: 'refuse', refusal: 'AttemptMissing' };
  const decided = decideAttempt(state.attempt, command);
  if (decided.decision === 'refuse') return decided;
  if (decided.decision === 'replay') return { decision: 'replay' };

  const change = emptyChange();
  change.messages.push(...decided.messages);
  // A run that ended by cancellation leaves an attempt that still settles independently.
  if (runAttemptId(state.run) === decided.next.id) {
    followAttempt(state, decided.next, conclusionOverride, now, change);
  }
  change.attempt = decided.next;
  return { decision: 'commit', change };
}

/** Creates a run, and its first attempt immediately when nobody holds the queue. */
export function submitRun(submission: RunSubmission, queue: RunQueue, now: bigint): RunSubmitDecision {
  assertU64(now, 'now');
  assertU64(submission.wait, 'submission.wait');
  assertU64(queue.last, 'queue.last');
  for (const delay of submission.retry.delays) assertU64(delay, 'submission.retry.delays');

  if (now + submission.wait > MAX_RUN_TIME) {
    return { decision: 'refuse', refusal: 'WaitTooLong' };
  }
  const position = queue.last + 1n;
  assertU64(position, 'queue.position');

  const run: Run = {
    submission,
    submitted: now,
    position,
    attempts: 0,
    phase: { phase: 'queued' },
    ended: null,
    forgotten: null,
  };
  const change = emptyChange();
  let holder = queue.holder;
  if (holder === null) {
    holder = run.submission.id;
    startRun(run, now, now, change);
  } else {
    change.runs.push(run);
  }
  change.queue = { holder, last: position };
  return { decision: 'commit', change };
}

/** Applies an installation report command to `state.attempt` and cascades to the run and queue. */
export function reportRun(state: RunState, command: RunAttemptCommand, now: bigint): RunDecision {
  assertU64(now, 'now');
  return forwardToAttempt(state, command, null, now);
}

/** Decides one run command (`wake`, `cancel`, `retire`, or `report`) at timestamp `now`. */
export function decideRun(state: RunState, command: RunCommand, now: bigint): RunDecision {
  assertU64(now, 'now');
  if (command.type === 'report') {
    return forwardToAttempt(state, command.command, null, now);
  }

  const { phase } = state.run;
  switch (command.type) {
    case 'cancel': {
      switch (phase.phase) {
        case 'queued':
        case 'waiting':
          return endRun(state, cancelled(command.reason), now);
        case 'offered':
        case 'working':
          return forwardToAttempt(state, { type: 'cancel', reason: command.reason }, null, now);
        case 'stopping':
          return { decision: 'replay' };
        case 'ended':
          return phase.conclusion.kind === 'cancelled'
            ? { decision: 'replay' }
            : { decision: 'refuse', refusal: 'Ended' };
      }
    }
    case 'retire': {
      switch (phase.phase) {
        case 'queued':
        case 'waiting':
          return endRun(state, cancelled(command.cause), now);
        case 'offered':
        case 'working':
        case 'stopping':
          return forwardToAttempt(state, { type: 'retire', cause: command.cause }, null, now);
        case 'ended':
          return { decision: 'replay' };
      }
    }
    case 'wake': {
      const due = runWake(state.run);
      if (due === null || now < due) return { decision: 'replay' };
      if (now < runDeadline(state.run)) {
        const change = emptyChange();
        change.queue = { ...state.queue };
        startRun(state.run, now, now, change);
        return { decision: 'commit', change };
      }
      if (runAttemptId(state.run) === null) {
        return endRun(state, { kind: 'expired' }, now);
      }
      return forwardToAttempt(
        state,
        { type: 'cancel', reason: 'expired' },
        { kind: 'expired' },
        now,
      );
    }
  }
}

/** Returns the run marked with forgotten content digest once retention expires, or `null`. */
export function forgetRun(run: Run, content: string, keepMs: bigint, now: bigint): Run | null {
  assertU64(now, 'now');
  assertU64(keepMs, 'keepMs');
  if (keepMs < MIN_RUN_KEEP_MS) {
    throw new RangeError(`keepMs (${keepMs}) must be at least ${MIN_RUN_KEEP_MS} ms (7 days)`);
  }
  if (run.ended === null || run.forgotten !== null) return null;
  assertU64(run.ended, 'run.ended');
  return saturatingAddU64(run.ended, keepMs) <= now
    ? { ...run, forgotten: content }
    : null;
}

/** Lossless JSON encoding of a {@link Run} preserving 64-bit `bigint` fields as strings. */
export function serializeRun(run: Run): string {
  return JSON.stringify({
    submission: {
      ...run.submission,
      wait: run.submission.wait.toString(),
      retry: {
        delays: run.submission.retry.delays.map((delay) => delay.toString()),
        failures: run.submission.retry.failures,
      },
    },
    submitted: run.submitted.toString(),
    position: run.position.toString(),
    attempts: run.attempts,
    phase: run.phase.phase === 'waiting'
      ? { phase: 'waiting', until: run.phase.until.toString() }
      : run.phase,
    ended: run.ended === null ? null : run.ended.toString(),
    forgotten: run.forgotten,
  });
}

/** Decodes a {@link Run} encoded with {@link serializeRun}. */
export function deserializeRun(body: string): Run {
  const raw = JSON.parse(body) as {
    submission: {
      id: string;
      installation: string;
      agent: string;
      home: RunHome;
      wait: string | number;
      retry: { delays: (string | number)[]; failures: boolean };
    };
    submitted: string | number;
    position: string | number;
    attempts: number;
    phase:
      | { phase: 'queued' | 'offered' | 'working' | 'stopping' }
      | { phase: 'waiting'; until: string | number }
      | { phase: 'ended'; conclusion: RunConclusion };
    ended: string | number | null;
    forgotten: string | null;
  };
  return {
    submission: {
      id: raw.submission.id,
      installation: raw.submission.installation,
      agent: raw.submission.agent,
      home: raw.submission.home,
      wait: BigInt(raw.submission.wait),
      retry: {
        delays: raw.submission.retry.delays.map((delay) => BigInt(delay)),
        failures: raw.submission.retry.failures,
      },
    },
    submitted: BigInt(raw.submitted),
    position: BigInt(raw.position),
    attempts: raw.attempts,
    phase: raw.phase.phase === 'waiting'
      ? { phase: 'waiting', until: BigInt(raw.phase.until) }
      : raw.phase,
    ended: raw.ended === null ? null : BigInt(raw.ended),
    forgotten: raw.forgotten,
  };
}
