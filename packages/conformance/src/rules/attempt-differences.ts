/**
 * Where the Host answers differently from the rules of a single attempt, and
 * which of their cases cannot be asked at all. A command of the Host goes to the
 * run and not to its attempt, so the rules of runs (`run.json`) decide first: a
 * run that ended takes no command any more.
 */
import type { Observed } from './attempt-host';
import type { Command, Message, Outcome, Phase, Refusal } from './attempt-table';

/** What the kernel decides, with the next state written out. */
export type Expected =
  | { readonly decision: 'commit'; readonly after: { readonly phase: Phase; readonly outcome: Outcome | null }; readonly messages: readonly Message[] }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: Refusal };

export interface Difference {
  readonly id: string;
  readonly reason: string;
  /** The behavior contradicts the documentation of the SDK itself; aligning with Rust is not the only reason to change it. */
  readonly defect?: true;
  readonly cases: number;
  readonly when: (phase: Phase, command: Command) => boolean;
  readonly rust: (phase: Phase, command: Command) => Expected;
  readonly ts: (phase: Phase, command: Command) => Observed;
}

const isCancelledRun = (phase: Phase): boolean => phase.phase === 'settled'
  && (phase.settlement.by === 'retired' || (phase.settlement.by === 'installation' && phase.settlement.report.kind === 'cancelled'));

export const DIFFERENCES: readonly Difference[] = [
  {
    id: 'cancel a run that ended as cancelled',
    reason: 'The run is cancelled already, so this is a repetition whatever cancelled it.',
    cases: 10,
    when: (phase, { type }) => type === 'cancel' && isCancelledRun(phase),
    rust: () => ({ decision: 'refuse', refusal: 'AlreadySettled' }),
    ts: () => ({ decision: 'replay' }),
  },
  {
    id: 'retire a run whose offer was cancelled',
    reason: 'A cancellation before the claim ends the run at once, and an ended run needs no retirement.',
    cases: 4,
    when: (phase, { type }) => type === 'retire' && phase.phase === 'cancelling' && phase.executor === null,
    rust: (phase, command) => {
      if (phase.phase !== 'cancelling' || command.type !== 'retire') throw new Error('not this difference');
      const { executor, reason } = phase;
      return {
        decision: 'commit',
        after: {
          phase: { phase: 'settled', settlement: { by: 'host', executor, reason, closed_by: { retirement: { cause: command.cause } } } },
          outcome: { status: 'cancelled', reason },
        },
        messages: [],
      };
    },
    ts: () => ({ decision: 'replay' }),
  },
];

/** States that no sequence of commands reaches. All their cases are left out. */
export const UNREACHABLE: readonly { readonly reason: string; readonly states: number; readonly when: (phase: Phase) => boolean }[] = [
  {
    reason: 'an attempt that is retired after a cancellation before its claim: its run ended with the cancellation',
    states: 4,
    when: (phase) => phase.phase === 'settled' && phase.settlement.by === 'host' && phase.settlement.executor === null
      && 'retirement' in phase.settlement.closed_by,
  },
];

/** Wire v10 has no executor in `task.decline`; the schema would drop it without a word. */
export const UNSENDABLE = {
  reason: 'a decline that names an executor: wire v10 has no such field, so the command is not sent',
  when: (command: Command) => command.type === 'settle' && command.report.kind === 'declined' && command.executor !== null,
};

/** Refused as `payload_invalid` by the schema of `POST /byok/messages`. */
export const INVALID = {
  reason: 'a completion without an executor: the schema of POST /byok/messages refuses it before a store is read',
  when: (command: Command) => command.type === 'settle' && command.report.kind === 'completed' && command.executor === null,
};
