import type { AgentId, AttemptId, Digest, Executor, InstallationId } from '@byok-sdk/kernel';
import { readRules } from './rules-file';

/** The parts of `attempt.json`; its README in byok-rust explains them. */
export type Report =
  | { readonly kind: 'completed'; readonly result: Digest }
  | { readonly kind: 'failed' | 'declined'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'cancelled' | 'interrupted' };

export type Closing = { readonly report: Report } | { readonly retirement: { readonly cause: string } };

export type Phase =
  | { readonly phase: 'offered' }
  | { readonly phase: 'claimed' | 'running'; readonly executor: Executor }
  | { readonly phase: 'cancelling'; readonly executor: Executor | null; readonly reason: string }
  | {
      readonly phase: 'settled';
      readonly settlement:
        | { readonly by: 'installation'; readonly executor: Executor | null; readonly report: Report }
        | { readonly by: 'host'; readonly executor: Executor | null; readonly reason: string; readonly closed_by: Closing }
        | { readonly by: 'retired'; readonly cause: string };
    };

export type Outcome =
  | { readonly status: 'completed'; readonly result: Digest }
  | { readonly status: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly status: 'cancelled'; readonly reason: string | null };

export type Command =
  | { readonly type: 'claim'; readonly by: InstallationId; readonly executor: Executor }
  | { readonly type: 'start'; readonly by: InstallationId }
  | { readonly type: 'settle'; readonly by: InstallationId; readonly executor: Executor | null; readonly report: Report }
  | { readonly type: 'cancel'; readonly reason: string }
  | { readonly type: 'retire'; readonly cause: string };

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
  | { readonly decision: 'commit'; readonly next: number; readonly messages: readonly Message[] }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: Refusal };

export interface AttemptState {
  readonly phase: Phase;
  readonly outcome: Outcome | null;
}

export interface AttemptTable {
  readonly attempt: { readonly id: AttemptId; readonly installation: InstallationId; readonly agent: AgentId };
  readonly offer: Extract<Decision, { decision: 'commit' }>;
  readonly commands: readonly Command[];
  readonly states: readonly AttemptState[];
  /** `decisions[state][command]`. */
  readonly decisions: readonly (readonly Decision[])[];
}

export function readAttemptTable(): AttemptTable {
  const rules = readRules('attempt.json') as Omit<AttemptTable, 'decisions' | 'states'> & {
    readonly states: readonly (AttemptState & { readonly on: readonly (Decision & { readonly commands: readonly number[] })[] })[];
  };
  const decisions = rules.states.map((state, s) => {
    const row: Decision[] = [];
    for (const { commands, ...decision } of state.on) {
      for (const c of commands) {
        if (row[c] !== undefined || rules.commands[c] === undefined) throw new Error(`state ${s}: command ${c} is unknown or decided twice`);
        row[c] = decision;
      }
    }
    if (Object.keys(row).length !== rules.commands.length) throw new Error(`state ${s} does not decide every command`);
    return row;
  });
  const states = rules.states.map(({ phase, outcome }) => ({ phase, outcome }));
  return { attempt: rules.attempt, offer: rules.offer, commands: rules.commands, states, decisions };
}
