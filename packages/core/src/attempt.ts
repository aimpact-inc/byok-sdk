/**
 * The lifecycle of one dispatch, from offer to settlement.
 *
 * Pure kernel mirroring `aimpact-inc/byok-rust` `crates/byok-kernel/src/attempt.rs` 1:1.
 * The phase is a sum type: an attempt that nobody claimed has no executor, and an
 * attempt that is still running has no outcome.
 */

/** The most commits that can follow an offer: claim, start, cancel, settle. */
export const ATTEMPT_MAX_COMMITS = 4;

/** The terminal statement of an installation. */
export type AttemptReport =
  | { readonly kind: 'completed'; readonly result: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'declined'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'interrupted' };

/** What ended the wait for an installation after a cancellation. It is kept as evidence. */
export type AttemptClosing =
  | { readonly report: AttemptReport }
  | { readonly retirement: { readonly cause: string } };

/** What ended the attempt. The variant names the authority that decided. */
export type AttemptSettlement =
  | {
      readonly by: 'installation';
      readonly executor: string | null;
      readonly report: AttemptReport;
    }
  | {
      readonly by: 'host';
      readonly executor: string | null;
      readonly reason: string;
      readonly closed_by: AttemptClosing;
    }
  | {
      readonly by: 'retired';
      readonly cause: string;
    };

export type AttemptPhase =
  | { readonly phase: 'offered' }
  | { readonly phase: 'claimed'; readonly executor: string }
  | { readonly phase: 'running'; readonly executor: string }
  | { readonly phase: 'cancelling'; readonly executor: string | null; readonly reason: string }
  | { readonly phase: 'settled'; readonly settlement: AttemptSettlement };

export interface Attempt {
  readonly id: string;
  /** The run that this attempt can end or repeat. No rule of this module reads it. */
  readonly run?: string;
  readonly installation: string;
  readonly agent: string;
  readonly phase: AttemptPhase;
}

/** The outcome that every reader sees. Once present it never changes. */
export type AttemptOutcome =
  | { readonly status: 'completed'; readonly result: string }
  | { readonly status: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly status: 'cancelled'; readonly reason: string | null };

export type AttemptCommand =
  | { readonly type: 'claim'; readonly by: string; readonly executor: string }
  | { readonly type: 'start'; readonly by: string }
  | {
      readonly type: 'settle';
      readonly by: string;
      /** The executor that the installation echoes. Absent before a claim, and always in a decline. */
      readonly executor: string | null;
      readonly report: AttemptReport;
    }
  | { readonly type: 'cancel'; readonly reason: string }
  | { readonly type: 'retire'; readonly cause: string };

/** A message to the installation. It is stored in the same commit as the state. */
export type AttemptMessage =
  | { readonly type: 'offer'; readonly attempt: string; readonly agent: string }
  | { readonly type: 'cancel'; readonly attempt: string; readonly reason: string };

export type AttemptRefusal =
  | 'WrongInstallation'
  | 'ExecutorMismatch'
  | 'NotClaimed'
  | 'AlreadyClaimed'
  | 'Cancelled'
  | 'AlreadySettled';

export type AttemptDecision =
  | {
      readonly decision: 'commit';
      readonly next: Attempt;
      readonly messages: readonly AttemptMessage[];
    }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: AttemptRefusal };

export type AttemptAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly refusal: AttemptRefusal };

/** Creates an attempt together with its offer. Both must reach the store in one commit. */
export function offerAttempt(
  id: string,
  installation: string,
  agent: string,
  run?: string,
): { readonly attempt: Attempt; readonly messages: readonly AttemptMessage[] } {
  return {
    attempt: {
      id,
      ...(run === undefined ? {} : { run }),
      installation,
      agent,
      phase: { phase: 'offered' },
    },
    messages: [{ type: 'offer', attempt: id, agent }],
  };
}

/** The outcome that every reader sees. Once present it never changes. */
export function attemptOutcome(attempt: Attempt): AttemptOutcome | null {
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

/**
 * Whether the installation may send what the claimed work makes. A cancellation
 * does not end this, because the work goes on until the installation confirms
 * that it stopped.
 */
export function attemptAdmitsOutput(attempt: Attempt, by: string): AttemptAdmission {
  if (attempt.installation !== by) return { admitted: false, refusal: 'WrongInstallation' };
  switch (attempt.phase.phase) {
    case 'claimed':
    case 'running':
      return { admitted: true };
    case 'cancelling':
      return attempt.phase.executor !== null
        ? { admitted: true }
        : { admitted: false, refusal: 'NotClaimed' };
    case 'offered':
      return { admitted: false, refusal: 'NotClaimed' };
    case 'settled':
      return { admitted: false, refusal: 'AlreadySettled' };
  }
}

/**
 * Whether the claimed work may ask the coordinator for something, such as a
 * tool. A cancellation ends this at once.
 */
export function attemptAdmitsCalls(attempt: Attempt, by: string): AttemptAdmission {
  const output = attemptAdmitsOutput(attempt, by);
  if (!output.admitted) return output;
  if (attempt.phase.phase === 'cancelling') return { admitted: false, refusal: 'Cancelled' };
  return { admitted: true };
}

/** Decides one command. This is the only transition function for attempts. */
export function decideAttempt(attempt: Attempt, command: AttemptCommand): AttemptDecision {
  switch (command.type) {
    case 'claim':
      return claim(attempt, command.by, command.executor);
    case 'start':
      return start(attempt, command.by);
    case 'settle':
      return settle(attempt, command.by, command.executor, command.report);
    case 'cancel':
      return cancel(attempt, command.reason);
    case 'retire':
      return retire(attempt, command.cause);
  }
}

function withPhase(attempt: Attempt, phase: AttemptPhase): Attempt {
  return { ...attempt, phase };
}

function commit(attempt: Attempt, phase: AttemptPhase, messages: readonly AttemptMessage[] = []): AttemptDecision {
  return { decision: 'commit', next: withPhase(attempt, phase), messages };
}

function refuse(refusal: AttemptRefusal): AttemptDecision {
  return { decision: 'refuse', refusal };
}

function checkClaim(holder: string | null, echoed: string | null, report: AttemptReport): AttemptRefusal | undefined {
  // Without a claim, an echoed executor is not evidence of ownership. A decline
  // names none: its installation started nothing, for example because a
  // cancellation refused its repeated claim.
  if (holder === null || holder === echoed || report.kind === 'declined') return undefined;
  return 'ExecutorMismatch';
}

function sameReport(left: AttemptReport, right: AttemptReport): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'completed':
      return left.result === (right as Extract<AttemptReport, { kind: 'completed' }>).result;
    case 'failed':
    case 'declined': {
      const other = right as Extract<AttemptReport, { kind: 'failed' | 'declined' }>;
      return left.reason === other.reason && left.retryable === other.retryable;
    }
    case 'cancelled':
    case 'interrupted':
      return true;
  }
}

function claim(attempt: Attempt, by: string, executor: string): AttemptDecision {
  if (attempt.installation !== by) return refuse('WrongInstallation');
  switch (attempt.phase.phase) {
    case 'offered':
      return commit(attempt, { phase: 'claimed', executor });
    case 'claimed':
    case 'running':
      return attempt.phase.executor === executor ? { decision: 'replay' } : refuse('ExecutorMismatch');
    case 'cancelling':
      return refuse('Cancelled');
    case 'settled':
      return refuse('AlreadySettled');
  }
}

function start(attempt: Attempt, by: string): AttemptDecision {
  if (attempt.installation !== by) return refuse('WrongInstallation');
  switch (attempt.phase.phase) {
    case 'offered':
      return refuse('NotClaimed');
    case 'claimed':
      return commit(attempt, { phase: 'running', executor: attempt.phase.executor });
    case 'running':
      return { decision: 'replay' };
    case 'cancelling':
      return refuse('Cancelled');
    case 'settled':
      return refuse('AlreadySettled');
  }
}

function settle(
  attempt: Attempt,
  by: string,
  executor: string | null,
  report: AttemptReport,
): AttemptDecision {
  if (attempt.installation !== by) return refuse('WrongInstallation');
  switch (attempt.phase.phase) {
    case 'offered':
      // Work starts at the claim, so only these reports make sense before one.
      if (report.kind === 'completed' || report.kind === 'failed') return refuse('NotClaimed');
      // An interruption can name an executor whose claim never arrived. It proves
      // no ownership, so the settlement records none.
      return commit(attempt, {
        phase: 'settled',
        settlement: { by: 'installation', executor: null, report },
      });
    case 'claimed':
    case 'running': {
      // A completion proves that the work started, also when the Start was lost.
      const mismatch = checkClaim(attempt.phase.executor, executor, report);
      if (mismatch !== undefined) return refuse(mismatch);
      if (report.kind === 'declined') return refuse('AlreadyClaimed');
      return commit(attempt, {
        phase: 'settled',
        settlement: { by: 'installation', executor, report },
      });
    }
    case 'cancelling': {
      const mismatch = checkClaim(attempt.phase.executor, executor, report);
      if (mismatch !== undefined) return refuse(mismatch);
      return commit(attempt, {
        phase: 'settled',
        settlement: {
          by: 'host',
          executor: attempt.phase.executor,
          reason: attempt.phase.reason,
          closed_by: { report },
        },
      });
    }
    case 'settled': {
      const { settlement } = attempt.phase;
      let holder: string | null;
      let recorded: AttemptReport | undefined;
      switch (settlement.by) {
        case 'installation':
          holder = settlement.executor;
          recorded = settlement.report;
          break;
        case 'host':
          holder = settlement.executor;
          recorded = 'report' in settlement.closed_by ? settlement.closed_by.report : undefined;
          break;
        case 'retired':
          return refuse('AlreadySettled');
      }
      if (recorded === undefined || !sameReport(recorded, report)) return refuse('AlreadySettled');
      const mismatch = checkClaim(holder, executor, report);
      if (mismatch !== undefined) return refuse(mismatch);
      return { decision: 'replay' };
    }
  }
}

function cancel(attempt: Attempt, reason: string): AttemptDecision {
  let executor: string | null;
  switch (attempt.phase.phase) {
    case 'offered':
      executor = null;
      break;
    case 'claimed':
    case 'running':
      executor = attempt.phase.executor;
      break;
    case 'cancelling':
      return { decision: 'replay' };
    case 'settled':
      return attempt.phase.settlement.by === 'host'
        ? { decision: 'replay' }
        : refuse('AlreadySettled');
  }
  return commit(
    attempt,
    { phase: 'cancelling', executor, reason },
    [{ type: 'cancel', attempt: attempt.id, reason }],
  );
}

function retire(attempt: Attempt, cause: string): AttemptDecision {
  switch (attempt.phase.phase) {
    case 'offered':
    case 'claimed':
    case 'running':
      return commit(attempt, { phase: 'settled', settlement: { by: 'retired', cause } });
    case 'cancelling':
      return commit(attempt, {
        phase: 'settled',
        settlement: {
          by: 'host',
          executor: attempt.phase.executor,
          reason: attempt.phase.reason,
          closed_by: { retirement: { cause } },
        },
      });
    case 'settled':
      // Revocation closes whatever is open; an attempt that ended needs nothing.
      return { decision: 'replay' };
  }
}
