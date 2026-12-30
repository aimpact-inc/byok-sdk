/**
 * The lifecycle of one dispatch, from offer to settlement.
 *
 * Pure kernel mirroring `aimpact-inc/byok-rust` `crates/byok-kernel/src/attempt.rs` 1:1.
 * The phase is a sum type: an attempt that nobody claimed has no executor, and an
 * attempt that is still running has no outcome.
 */

import { sha256Hex } from './execution-core/canonical.js';
import type { AgentId, AttemptId, Digest, Executor, InstallationId, RunId } from './ids.js';

/** The most commits that can follow an offer: claim, start, cancel, settle. */
export const MAX_COMMITS = 4;

/** The terminal statement of an installation. */
export type Report =
  | { readonly kind: 'completed'; readonly result: Digest }
  | { readonly kind: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'declined'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'interrupted' };

/** What ended the wait for an installation after a cancellation. It is kept as evidence. */
export type Closing =
  | { readonly report: Report }
  | { readonly retirement: { readonly cause: string } };

/** What ended the attempt. The variant names the authority that decided. */
export type Settlement =
  | {
      readonly by: 'installation';
      readonly executor: Executor | null;
      readonly report: Report;
    }
  | {
      readonly by: 'host';
      readonly executor: Executor | null;
      readonly reason: string;
      readonly closed_by: Closing;
    }
  | {
      readonly by: 'retired';
      readonly cause: string;
    };

export type Phase =
  | { readonly phase: 'offered' }
  | { readonly phase: 'claimed'; readonly executor: Executor }
  | { readonly phase: 'running'; readonly executor: Executor }
  | { readonly phase: 'cancelling'; readonly executor: Executor | null; readonly reason: string }
  | { readonly phase: 'settled'; readonly settlement: Settlement };

export interface Attempt {
  readonly id: AttemptId;
  /** The run that this attempt can end or repeat. No rule of this module reads it. */
  readonly run?: RunId;
  readonly installation: InstallationId;
  readonly agent: AgentId;
  readonly phase: Phase;
}

/** The outcome that every reader sees. Once present it never changes. */
export type Outcome =
  | { readonly status: 'completed'; readonly result: Digest }
  | { readonly status: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly status: 'cancelled'; readonly reason: string | null };

export type Command =
  | { readonly type: 'claim'; readonly by: InstallationId; readonly executor: Executor }
  | { readonly type: 'start'; readonly by: InstallationId }
  | {
      readonly type: 'settle';
      readonly by: InstallationId;
      /** The executor that the installation echoes. Absent before a claim, and always in a decline. */
      readonly executor: Executor | null;
      readonly report: Report;
    }
  | { readonly type: 'cancel'; readonly reason: string }
  | { readonly type: 'retire'; readonly cause: string };

/** A message to the installation. It is stored in the same commit as the state. */
export type Message =
  | { readonly type: 'offer'; readonly attempt: AttemptId; readonly agent: AgentId }
  | { readonly type: 'cancel'; readonly attempt: AttemptId; readonly reason: string };

export type Refusal =
  | 'WrongInstallation'
  | 'ExecutorMismatch'
  | 'NotClaimed'
  | 'AlreadyClaimed'
  | 'Cancelled'
  | 'AlreadySettled';

export type Decision =
  | {
      readonly decision: 'commit';
      readonly next: Attempt;
      readonly messages: readonly Message[];
    }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: Refusal };

export type AttemptAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly refusal: Refusal };

/** Creates an attempt together with its offer. Both must reach the store in one commit. */
export function offer(
  id: AttemptId,
  installation: InstallationId,
  agent: AgentId,
  run?: RunId,
): { readonly attempt: Attempt; readonly messages: readonly Message[] } {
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
export function outcome(attempt: Attempt): Outcome | null {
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
export function admits_output(attempt: Attempt, by: InstallationId): AttemptAdmission {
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
export function admits_calls(attempt: Attempt, by: InstallationId): AttemptAdmission {
  const output = admits_output(attempt, by);
  if (!output.admitted) return output;
  if (attempt.phase.phase === 'cancelling') return { admitted: false, refusal: 'Cancelled' };
  return { admitted: true };
}

/** A report as it stays when its content goes. The digest still tells a repetition from another report. */
export function forgottenReport(report: Report): Report {
  return report.kind === 'failed' || report.kind === 'declined'
    ? { ...report, reason: `sha256:${sha256Hex(report.reason)}` }
    : report;
}

/** An attempt of a run that ended, without the reasons. They are text of a user or a device and go with the content of the run. */
export function withoutReasons(attempt: Attempt): Attempt {
  const { phase } = attempt;
  // The run of a cancelled offer ends at once, and its installation may never answer.
  if (phase.phase === 'cancelling') return withPhase(attempt, { ...phase, reason: '' });
  if (phase.phase !== 'settled') return attempt;
  const { settlement } = phase;
  switch (settlement.by) {
    case 'installation':
      return withPhase(attempt, { phase: 'settled', settlement: { ...settlement, report: forgottenReport(settlement.report) } });
    case 'host': {
      const closed_by = 'report' in settlement.closed_by
        ? { report: forgottenReport(settlement.closed_by.report) }
        : { retirement: { cause: '' } };
      return withPhase(attempt, { phase: 'settled', settlement: { ...settlement, reason: '', closed_by } });
    }
    case 'retired':
      return withPhase(attempt, { phase: 'settled', settlement: { ...settlement, cause: '' } });
  }
}

/** Decides one command. This is the only transition function for attempts. */
export function decide(attempt: Attempt, command: Command): Decision {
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

function withPhase(attempt: Attempt, phase: Phase): Attempt {
  return { ...attempt, phase };
}

function commit(attempt: Attempt, phase: Phase, messages: readonly Message[] = []): Decision {
  return { decision: 'commit', next: withPhase(attempt, phase), messages };
}

function refuse(refusal: Refusal): Decision {
  return { decision: 'refuse', refusal };
}

function checkClaim(holder: Executor | null, echoed: Executor | null, report: Report): Refusal | undefined {
  // Without a claim, an echoed executor is not evidence of ownership. A decline
  // names none: its installation started nothing, for example because a
  // cancellation refused its repeated claim.
  if (holder === null || holder === echoed || report.kind === 'declined') return undefined;
  return 'ExecutorMismatch';
}

function sameReport(left: Report, right: Report): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'completed':
      return left.result === (right as Extract<Report, { kind: 'completed' }>).result;
    case 'failed':
    case 'declined': {
      const other = right as Extract<Report, { kind: 'failed' | 'declined' }>;
      return left.reason === other.reason && left.retryable === other.retryable;
    }
    case 'cancelled':
    case 'interrupted':
      return true;
  }
}

function claim(attempt: Attempt, by: InstallationId, executor: Executor): Decision {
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

function start(attempt: Attempt, by: InstallationId): Decision {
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
  by: InstallationId,
  executor: Executor | null,
  report: Report,
): Decision {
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
      let holder: Executor | null;
      let recorded: Report | undefined;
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

function cancel(attempt: Attempt, reason: string): Decision {
  let executor: Executor | null;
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

function retire(attempt: Attempt, cause: string): Decision {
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
