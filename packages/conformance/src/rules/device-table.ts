import { readRules } from './rules-file';

/** The parts of `device.json`; its README in byok-rust explains them. */
export interface DeviceRuleOffer {
  readonly attempt: string;
  readonly agent: string;
  readonly seals_input: boolean;
  readonly seals_output: boolean;
}

export interface DeviceRuleRunner {
  readonly executor: string;
  readonly steer: boolean;
}

export type DeviceRuleOpen = 'worker_and_answer' | 'worker' | 'answer';

export type DeviceRuleReport =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed' | 'declined'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'cancelled' | 'interrupted' };

export type DeviceRulePhase =
  | { readonly phase: 'received' }
  | { readonly phase: 'claiming' | 'starting'; readonly runner: DeviceRuleRunner }
  | { readonly phase: 'running'; readonly runner: DeviceRuleRunner; readonly approvals: readonly string[] }
  | {
      readonly phase: 'ending';
      readonly executor: string | null;
      readonly report: DeviceRuleReport;
      readonly sealed: boolean;
      readonly open: DeviceRuleOpen;
    }
  | { readonly phase: 'ended'; readonly report: DeviceRuleReport };

export interface DeviceRuleSaid {
  readonly message: string;
  readonly accepted: boolean | null;
}

export interface DeviceRuleState extends DeviceRuleOffer {
  readonly phase: DeviceRulePhase;
  readonly said?: DeviceRuleSaid;
}

export type DeviceRuleOpenFault =
  | 'key_unavailable'
  | 'open_failed'
  | 'content_mismatch'
  | 'policy_mismatch';

export type DeviceRuleVerdict =
  | 'allow'
  | { readonly deny: { readonly reason: string } };

export type DeviceRuleNotSteered =
  | 'unsupported'
  | 'not_active'
  | 'too_long'
  | 'invalid';

export type DeviceRuleMessage =
  | { readonly claim: { readonly executor: string } }
  | 'start'
  | { readonly say: string }
  | {
      readonly settle: {
        readonly executor: string | null;
        readonly report: DeviceRuleReport;
        readonly sealed: boolean;
      };
    };

export type DeviceRuleEffect =
  | 'persist'
  | 'acknowledge'
  | 'admit'
  | 'start_worker'
  | 'revoke_tools'
  | 'stop_worker'
  | 'release_workspace'
  | 'steer'
  | { readonly send: DeviceRuleMessage }
  | { readonly ask_host: { readonly approval: string; readonly sealed: boolean } }
  | { readonly tell_host: { readonly approval: string; readonly allowed: boolean } }
  | { readonly answer: { readonly approval: string; readonly verdict: DeviceRuleVerdict } }
  | { readonly refuse_steer: DeviceRuleNotSteered }
  | { readonly message_decided: { readonly accepted: boolean } };

export type DeviceRuleCommand =
  | 'claim_accepted'
  | 'worker_started'
  | 'completed'
  | 'unsealable'
  | 'cancel'
  | 'worker_stopped'
  | 'stop_failed'
  | 'report_answered'
  | 'report_too_early'
  | 'recover'
  | { readonly offer: DeviceRuleOffer }
  | { readonly admitted: DeviceRuleRunner }
  | { readonly unopenable: DeviceRuleOpenFault }
  | { readonly claim_refused: { readonly reason: string } }
  | { readonly fail: { readonly reason: string; readonly retryable: boolean } }
  | { readonly steer: { readonly sealed: boolean } }
  | { readonly say: string }
  | { readonly message_decided: { readonly message: string | null; readonly accepted: boolean } }
  | { readonly approval_requested: string }
  | { readonly host_decided: { readonly approval: string; readonly verdict: DeviceRuleVerdict } }
  | { readonly device_decided: { readonly approval: string; readonly verdict: DeviceRuleVerdict } };

export type DeviceRuleRefusal =
  | 'Unknown'
  | 'NotAdmitted'
  | 'AlreadyAdmitted'
  | 'ClaimAccepted'
  | 'NotStarted'
  | 'NotStopping'
  | 'NotReported'
  | 'ReportFixed'
  | 'NotWaiting'
  | 'TooManyApprovals'
  | 'SteerUnsupported'
  | 'SteerSealing'
  | 'NotSealed'
  | 'AlreadySaid'
  | 'MessageOpen'
  | 'NotSaid';

export type DeviceRuleDecision =
  | {
      readonly decision: 'commit';
      readonly phase: DeviceRulePhase;
      readonly said: DeviceRuleSaid | null;
      readonly effects: readonly DeviceRuleEffect[];
    }
  | { readonly decision: 'keep'; readonly effects: readonly DeviceRuleEffect[] }
  | {
      readonly decision: 'refuse';
      readonly refusal: DeviceRuleRefusal;
      readonly effects: readonly DeviceRuleEffect[];
    };

export interface DeviceTable {
  readonly maxWaitingApprovals: number;
  readonly walked: number;
  readonly commands: readonly DeviceRuleCommand[];
  readonly states: readonly (DeviceRuleState | null)[];
  /** `decisions[state][command]`. */
  readonly decisions: readonly (readonly DeviceRuleDecision[])[];
}

export function readDeviceTable(): DeviceTable {
  const rules = readRules('device.json') as {
    readonly maxWaitingApprovals: number;
    readonly walked: number;
    readonly commands: readonly DeviceRuleCommand[];
    readonly states: readonly {
      readonly state: DeviceRuleState | null;
      readonly on: readonly (DeviceRuleDecision & { readonly commands: readonly number[] })[];
    }[];
  };
  const decisions = rules.states.map((entry, s) => {
    const row: DeviceRuleDecision[] = [];
    for (const { commands, ...decision } of entry.on) {
      for (const c of commands) {
        if (row[c] !== undefined || rules.commands[c] === undefined) {
          throw new Error(`state ${s}: command ${c} is unknown or decided twice`);
        }
        row[c] = decision;
      }
    }
    if (Object.keys(row).length !== rules.commands.length) {
      throw new Error(`state ${s} does not decide every command`);
    }
    return row;
  });
  const states = rules.states.map(({ state }) => state);
  return {
    maxWaitingApprovals: rules.maxWaitingApprovals,
    walked: rules.walked,
    commands: rules.commands,
    states,
    decisions,
  };
}
