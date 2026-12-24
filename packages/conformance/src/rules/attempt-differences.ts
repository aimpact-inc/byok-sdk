/**
 * Where TypeScript decides differently from the kernel of byok-rust, and which
 * cases of the rules cannot be asked at all. Rust is the base
 * (`docs/adr/ADR-0094-align-with-rust.md`), so every entry here is work that is
 * left or a decision that is still open.
 *
 * An entry says what both sides decide, and for how many cases. A case that is
 * in no entry, a case that TypeScript decides in a third way, and an entry that
 * no longer happens all fail the suite.
 */
import type { InboundRefusalReason } from '@byok-sdk/cloud';
import type { Observed } from './attempt-host';
import type { Closing, Command, Message, Outcome, Phase, Refusal } from './attempt-table';

/** What the kernel decides, with the next state written out. */
export type Expected =
  | { readonly decision: 'commit'; readonly after: { readonly phase: Phase; readonly outcome: Outcome | null; readonly terminal: boolean }; readonly messages: readonly Message[] }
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

type Settle = Extract<Command, { type: 'settle' }>;

const REPLAY = { decision: 'replay' } as const;
const refuses = (refusal: Refusal) => ({ decision: 'refuse', refusal }) as const;
const notPermitted = (reason: InboundRefusalReason) => ({ decision: 'refuse', reason, answer: 'not_permitted' }) as const;

/** The executor that claimed the attempt; null before a claim. A retired attempt keeps none in the rules. */
function holder(phase: Phase): string | null {
  if (phase.phase === 'offered') return null;
  if (phase.phase !== 'settled') return phase.executor;
  return phase.settlement.by === 'retired' ? null : phase.settlement.executor;
}

/** A report that starts from work, so it needs a claim. */
const needsClaim = ({ report }: Settle) => report.kind === 'completed' || report.kind === 'failed';
/**
 * Whether the executor of a report passes the check of inbound.ts. A decline
 * names none, and an unclaimed interruption may name any that the offer allows.
 */
const echoes = (phase: Phase, { report, executor }: Settle) => report.kind === 'declined' || executor === holder(phase)
  || (report.kind === 'interrupted' && holder(phase) === null);
const cancelledOrEnded = (phase: Phase) => phase.phase === 'cancelling' || phase.phase === 'settled';
const retiredByCloud = (phase: Phase) => phase.phase === 'settled'
  && (phase.settlement.by === 'retired' || (phase.settlement.by === 'host' && 'retirement' in phase.settlement.closed_by));
/** The cloud settled it, and no Host cancellation: TypeScript refuses every report, as Rust does. */
const retiredOnly = (phase: Phase) => phase.phase === 'settled' && phase.settlement.by === 'retired';
const refusedAsOver = (phase: Phase) => refuses(phase.phase === 'cancelling' ? 'Cancelled' : 'AlreadySettled');

/** The settlement of a cancelled attempt. The Host reason stays the outcome. */
function closed(phase: Phase, closing: Closing): Extract<Observed & Expected, { decision: 'commit' }> {
  const { executor, reason } = phase.phase === 'cancelling'
    ? phase
    : (phase as { settlement: { executor: string | null; reason: string } }).settlement;
  return {
    decision: 'commit',
    after: {
      phase: { phase: 'settled', settlement: { by: 'host', executor, reason, closed_by: closing } },
      outcome: { status: 'cancelled', reason },
      terminal: true,
    },
    messages: [],
  };
}

const cancelling = (reason: string, terminal: boolean) => ({
  decision: 'commit',
  after: { phase: { phase: 'cancelling', executor: null, reason }, outcome: { status: 'cancelled', reason }, terminal },
  messages: [{ type: 'cancel', attempt: 'attempt-1', reason }],
}) as const;

export const DIFFERENCES: readonly Difference[] = [
  {
    id: 'decline after the claim',
    reason: 'inbound.ts takes task.decline in every state and records it as `failed` (recordTerminal). Rust ADR-0003 allows a decline after a claim only once the Host cancelled. The TypeScript device never sends one before that.',
    cases: 12,
    when: (phase, command) => (phase.phase === 'claimed' || phase.phase === 'running') && command.type === 'settle' && command.report.kind === 'declined',
    rust: () => refuses('AlreadyClaimed'),
    ts: (phase, command) => {
      const { report } = command as { report: { kind: 'declined'; reason: string; retryable: boolean } };
      return {
        decision: 'commit',
        after: {
          phase: { phase: 'settled', settlement: { by: 'installation', executor: holder(phase), report } },
          outcome: { status: 'failed', reason: report.reason, retryable: report.retryable },
          terminal: true,
        },
        messages: [],
      };
    },
  },
  {
    id: 'another report after the end',
    reason: 'inbound.ts answers `accepted` and keeps the first terminal receipt (recordTerminal, "First terminal wins"). Rust ADR-0003 answers `state_conflict`.',
    cases: 570,
    when: (phase, command) => phase.phase === 'settled' && !retiredByCloud(phase) && command.type === 'settle' && echoes(phase, command),
    rust: () => refuses('AlreadySettled'),
    ts: () => REPLAY,
  },
  {
    id: 'claim again after the cancellation or the end',
    reason: 'The store returns the owned attempt unchanged, so inbound.ts accepts the claim of the same executor as a replay. Rust ADR-0003 refuses it, so that the device does not start.',
    cases: 66,
    when: (phase, command) => cancelledOrEnded(phase) && command.type === 'claim' && command.executor === holder(phase),
    rust: refusedAsOver,
    ts: () => REPLAY,
  },
  {
    id: 'start after the cancellation or the end',
    reason: 'recordStatus ignores `running` on a cancelled or terminal attempt, and inbound.ts answers `accepted` without reading the result. Rust ADR-0003 refuses it.',
    cases: 66,
    when: (phase, command) => cancelledOrEnded(phase) && holder(phase) !== null && command.type === 'start',
    rust: refusedAsOver,
    ts: () => REPLAY,
  },
  {
    id: 'cancel after the end',
    reason: 'cancellations.request returns a terminal attempt unchanged, so the Host reads the status to learn that nothing was cancelled. Rust ADR-0003 refuses with `AlreadySettled`.',
    cases: 42,
    when: (phase, command) => phase.phase === 'settled' && phase.settlement.by !== 'host' && command.type === 'cancel',
    rust: () => refuses('AlreadySettled'),
    ts: () => REPLAY,
  },
  {
    id: 'cancel before the claim ends the attempt at once',
    reason: 'Both stores set `cancelled` and terminal_at when nobody claimed (task-cancellations.ts). In Rust the outcome is as final, but the attempt stays open until the device reports or is retired.',
    cases: 2,
    when: (phase, command) => phase.phase === 'offered' && command.type === 'cancel',
    rust: (_, command) => cancelling((command as { reason: string }).reason, false),
    ts: (_, command) => cancelling((command as { reason: string }).reason, true),
  },
  {
    id: 'retire after a cancel before the claim',
    reason: 'Follows from "cancel before the claim ends the attempt at once": abandon and device retirement change only unfinished attempts, so the cause is not kept.',
    cases: 4,
    when: (phase, command) => phase.phase === 'cancelling' && phase.executor === null && command.type === 'retire',
    rust: (phase, command) => closed(phase, { retirement: { cause: (command as { cause: string }).cause } }),
    ts: () => REPLAY,
  },
  {
    id: 'completion or failure after a cancel before the claim',
    reason: 'inbound.ts takes no report of work without a claim (#2289, `task_not_claimed`). Rust ADR-0003 keeps it as the evidence that closed the cancellation.',
    cases: 26,
    when: (phase, command) => phase.phase === 'cancelling' && phase.executor === null && command.type === 'settle' && needsClaim(command),
    rust: (phase, command) => closed(phase, { report: (command as Settle).report }),
    ts: () => notPermitted('task_not_claimed'),
  },
  {
    id: 'cancelled with an executor before the claim',
    reason: 'inbound.ts requires the echo to equal the claimed executor, and here there is none (`terminal_executor_mismatch`). Rust ADR-0003 takes the report and does not record the executor.',
    cases: 6,
    when: (phase, command) => (phase.phase === 'offered' || (phase.phase === 'cancelling' && phase.executor === null))
      && command.type === 'settle' && command.report.kind === 'cancelled' && command.executor !== null,
    rust: (phase, command) => phase.phase === 'cancelling'
      ? closed(phase, { report: (command as Settle).report })
      : {
          decision: 'commit',
          after: {
            phase: { phase: 'settled', settlement: { by: 'installation', executor: null, report: { kind: 'cancelled' } } },
            outcome: { status: 'cancelled', reason: null },
            terminal: true,
          },
          messages: [],
        },
    ts: () => notPermitted('terminal_executor_mismatch'),
  },
  {
    id: 'the same report with an executor before the claim',
    reason: 'As "cancelled with an executor before the claim", sent again after the end. Rust answers `duplicate`.',
    cases: 6,
    when: (phase, command) => phase.phase === 'settled' && holder(phase) === null
      && command.type === 'settle' && command.report.kind === 'cancelled' && command.executor !== null,
    rust: () => REPLAY,
    ts: () => notPermitted('terminal_executor_mismatch'),
  },
  {
    id: 'refused for the missing claim, not for the end',
    reason: 'Both refuse, for another reason. inbound.ts checks the claim before it looks at the cancellation or the end, and answers `not_permitted` where Rust answers `state_conflict`. The device settles both in the same way.',
    cases: 212,
    when: (phase, command) => cancelledOrEnded(phase) && !retiredOnly(phase) && holder(phase) === null
      && (command.type === 'start' || (command.type === 'settle' && needsClaim(command))),
    rust: refusedAsOver,
    ts: () => notPermitted('task_not_claimed'),
  },
  {
    id: 'refused for the executor, not for the end',
    reason: 'Both refuse, for another reason. inbound.ts compares the executor before it looks at the cancellation or the end, and answers `not_permitted` where Rust answers `state_conflict`. The device settles both in the same way.',
    cases: 762,
    when: (phase, command) => cancelledOrEnded(phase) && !retiredOnly(phase)
      && ((command.type === 'claim' && holder(phase) !== null && command.executor !== holder(phase))
        || (command.type === 'settle' && !echoes(phase, command))),
    rust: refusedAsOver,
    ts: (_, command) => notPermitted(command.type === 'claim' ? 'claim_executor_mismatch' : 'terminal_executor_mismatch'),
  },
  {
    id: 'report after a retirement that closed a cancellation',
    defect: true,
    reason: 'inbound.ts refuses reports about an attempt that the cloud settled, but not when the Host cancelled it first, so the report is stored as a new terminal receipt. `ByokCloud.abandonTask` promises that later reports are refused, and Rust refuses them.',
    cases: 80,
    when: (phase, command) => phase.phase === 'settled' && phase.settlement.by === 'host' && retiredByCloud(phase)
      && command.type === 'settle' && echoes(phase, command),
    rust: () => refuses('AlreadySettled'),
    ts: (phase, command) => {
      const { closed_by } = (phase as { settlement: { closed_by: Closing } }).settlement;
      return closed(phase, { ...closed_by, report: (command as Settle).report });
    },
  },
];

/** States that no sequence of commands reaches in TypeScript. All their cases are left out. */
export const UNREACHABLE: readonly { readonly reason: string; readonly states: number; readonly when: (phase: Phase) => boolean }[] = [
  {
    reason: 'closed by a completion or failure before a claim: TypeScript refuses that report, see "completion or failure after a cancel before the claim"',
    states: 10,
    when: (phase) => phase.phase === 'settled' && phase.settlement.by === 'host' && phase.settlement.executor === null
      && 'report' in phase.settlement.closed_by && ['completed', 'failed'].includes(phase.settlement.closed_by.report.kind),
  },
  {
    reason: 'closed by a retirement before a claim: the attempt is over already, see "retire after a cancel before the claim"',
    states: 4,
    when: (phase) => phase.phase === 'settled' && phase.settlement.by === 'host' && phase.settlement.executor === null
      && 'retirement' in phase.settlement.closed_by,
  },
];

/** Wire v9 has no executor in `task.decline`; the schema would drop it without a word. */
export const UNSENDABLE = {
  reason: 'a decline that names an executor: wire v9 has no such field, so the command is not sent',
  when: (command: Command) => command.type === 'settle' && command.report.kind === 'declined' && command.executor !== null,
};

/** Refused as `payload_invalid` by the schema of `POST /byok/messages`. */
export const INVALID = {
  reason: 'a completion without an executor: the schema of POST /byok/messages refuses it before a store is read',
  when: (command: Command) => command.type === 'settle' && command.report.kind === 'completed' && command.executor === null,
};
