/**
 * Where TypeScript decides differently from the kernel of byok-rust, and which
 * cases of the rules cannot be asked at all. Rust is the base
 * (`docs/adr/ADR-0094-align-with-rust.md`).
 *
 * Every behavioral difference and unreachable state has been eliminated: both
 * `DIFFERENCES` and `UNREACHABLE` are empty, leaving only the two wire-v9
 * schema gates (`UNSENDABLE` and `INVALID`).
 */
import type { Observed } from './attempt-host';
import type { Command, Message, Outcome, Phase, Refusal } from './attempt-table';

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

export const DIFFERENCES: readonly Difference[] = [];

/** States that no sequence of commands reaches in TypeScript. All their cases are left out. */
export const UNREACHABLE: readonly { readonly reason: string; readonly states: number; readonly when: (phase: Phase) => boolean }[] = [];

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
