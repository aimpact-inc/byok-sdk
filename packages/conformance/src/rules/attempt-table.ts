import { readRules } from './rules-file';

/** The parts of `attempt.json`; its README in byok-rust explains them. */
export type Report =
  | { readonly kind: 'completed'; readonly result: string }
  | { readonly kind: 'failed' | 'declined'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'cancelled' | 'interrupted' };

export type Closing = { readonly report: Report } | { readonly retirement: { readonly cause: string } };

export type Phase =
  | { readonly phase: 'offered' }
  | { readonly phase: 'claimed' | 'running'; readonly executor: string }
  | { readonly phase: 'cancelling'; readonly executor: string | null; readonly reason: string }
  | {
      readonly phase: 'settled';
      readonly settlement:
        | { readonly by: 'installation'; readonly executor: string | null; readonly report: Report }
        | { readonly by: 'host'; readonly executor: string | null; readonly reason: string; readonly closed_by: Closing }
        | { readonly by: 'retired'; readonly cause: string };
    };

export type Outcome =
  | { readonly status: 'completed'; readonly result: string }
  | { readonly status: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly status: 'cancelled'; readonly reason: string | null };

export type Command =
  | { readonly type: 'claim'; readonly by: string; readonly executor: string }
  | { readonly type: 'start'; readonly by: string }
  | { readonly type: 'settle'; readonly by: string; readonly executor: string | null; readonly report: Report }
  | { readonly type: 'cancel'; readonly reason: string }
  | { readonly type: 'retire'; readonly cause: string };

export type Message =
  | { readonly type: 'offer'; readonly attempt: string; readonly agent: string }
  | { readonly type: 'cancel'; readonly attempt: string; readonly reason: string };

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
  readonly attempt: { readonly id: string; readonly installation: string; readonly agent: string };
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
