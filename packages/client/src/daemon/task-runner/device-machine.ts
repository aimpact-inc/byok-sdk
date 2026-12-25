/**
 * Pure device execution state machine matching `byok-kernel::device::decide`
 * (`aimpact-inc/byok-rust@051168eb6774e8efc2295b82abe4c1e90dbdf222`).
 *
 * This module performs no I/O and imports no Node or runtime modules.
 * {@link decideDevice} is the single transition function: every `commit`
 * emits `{ kind: 'persist' }` first so durability always precedes any
 * externally visible effect.
 */

/** Approval requests of one execution that can wait behind the one the Host sees. */
export const DEVICE_MAX_WAITING_APPROVALS = 16;

/** Closed decline/failure code for a scope key the device does not hold. */
export const DEVICE_SEALED_KEY_UNAVAILABLE = 'sealed_key_unavailable';

export interface DeviceOffer {
  readonly attempt: string;
  readonly agent: string;
  readonly sealsInput: boolean;
  readonly sealsOutput: boolean;
}

export interface DeviceRunner {
  readonly executor: string;
  readonly steer: boolean;
}

export type DeviceReport =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'declined'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'interrupted' };

export type DeviceOpen = 'worker_and_answer' | 'worker' | 'answer';

export interface DeviceEndingPhase {
  readonly phase: 'ending';
  readonly executor: string | null;
  readonly report: DeviceReport;
  readonly sealed: boolean;
  readonly open: DeviceOpen;
}

export type DevicePhase =
  | { readonly phase: 'received' }
  | { readonly phase: 'claiming'; readonly runner: DeviceRunner }
  | { readonly phase: 'starting'; readonly runner: DeviceRunner }
  | {
      readonly phase: 'running';
      readonly runner: DeviceRunner;
      readonly approvals: readonly string[];
    }
  | DeviceEndingPhase
  | { readonly phase: 'ended'; readonly report: DeviceReport };

export interface DeviceSaid {
  readonly message: string;
  /** `null` while the Host has not decided. */
  readonly accepted: boolean | null;
}

export interface DeviceExecution {
  readonly offer: DeviceOffer;
  readonly phase: DevicePhase;
  readonly said: DeviceSaid | null;
}

export type DeviceOpenFault =
  | 'key_unavailable'
  | 'open_failed'
  | 'content_mismatch'
  | 'policy_mismatch';

export type DeviceVerdict =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string };

export type DeviceNotSteered =
  | 'unsupported'
  | 'not_active'
  | 'too_long'
  | 'invalid';

export type DeviceMessage =
  | { readonly kind: 'claim'; readonly executor: string }
  | { readonly kind: 'start' }
  | { readonly kind: 'say'; readonly message: string }
  | {
      readonly kind: 'settle';
      readonly executor: string | null;
      readonly report: DeviceReport;
      readonly sealed: boolean;
    };

export type DeviceEffect =
  | { readonly kind: 'persist' }
  | { readonly kind: 'acknowledge' }
  | { readonly kind: 'admit' }
  | { readonly kind: 'send'; readonly message: DeviceMessage }
  | { readonly kind: 'start_worker' }
  | { readonly kind: 'revoke_tools' }
  | { readonly kind: 'stop_worker' }
  | { readonly kind: 'release_workspace' }
  | { readonly kind: 'ask_host'; readonly approval: string; readonly sealed: boolean }
  | { readonly kind: 'tell_host'; readonly approval: string; readonly allowed: boolean }
  | { readonly kind: 'answer'; readonly approval: string; readonly verdict: DeviceVerdict }
  | { readonly kind: 'steer' }
  | { readonly kind: 'refuse_steer'; readonly reason: DeviceNotSteered }
  | { readonly kind: 'message_decided'; readonly accepted: boolean };

export type DeviceInput =
  | { readonly kind: 'offer'; readonly offer: DeviceOffer }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'steer'; readonly sealed: boolean }
  | { readonly kind: 'host_decided'; readonly approval: string; readonly verdict: DeviceVerdict }
  | { readonly kind: 'message_decided'; readonly message: string | null; readonly accepted: boolean }
  | { readonly kind: 'claim_accepted' }
  | { readonly kind: 'claim_refused'; readonly reason: string }
  | { readonly kind: 'report_answered' }
  | { readonly kind: 'report_too_early' }
  | { readonly kind: 'admitted'; readonly runner: DeviceRunner }
  | { readonly kind: 'fail'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'unopenable'; readonly fault: DeviceOpenFault }
  | { readonly kind: 'unsealable' }
  | { readonly kind: 'worker_started' }
  | { readonly kind: 'say'; readonly message: string }
  | { readonly kind: 'completed' }
  | { readonly kind: 'worker_stopped' }
  | { readonly kind: 'stop_failed' }
  | { readonly kind: 'approval_requested'; readonly approval: string }
  | { readonly kind: 'device_decided'; readonly approval: string; readonly verdict: DeviceVerdict }
  | { readonly kind: 'recover' };

export type DeviceRefusal =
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

export type DeviceDecision =
  | { readonly decision: 'commit'; readonly next: DeviceExecution; readonly effects: readonly DeviceEffect[] }
  | { readonly decision: 'keep'; readonly effects: readonly DeviceEffect[] }
  | { readonly decision: 'refuse'; readonly cause: DeviceRefusal; readonly effects: readonly DeviceEffect[] };

const REFUSAL_MESSAGES: Readonly<Record<DeviceRefusal, string>> = {
  Unknown: 'this device does not know the execution',
  NotAdmitted: 'the execution has not been admitted',
  AlreadyAdmitted: 'the execution was already admitted',
  ClaimAccepted: 'the claim was already accepted',
  NotStarted: 'the worker has not started',
  NotStopping: 'the worker was not asked to stop',
  NotReported: 'no report was sent',
  ReportFixed: 'the report of the execution is fixed',
  NotWaiting: 'no approval request with this id waits for this decision',
  TooManyApprovals: 'too many approval requests wait',
  SteerUnsupported: 'the runtime cannot steer',
  SteerSealing: 'the steer is not sealed like the input of the execution',
  NotSealed: 'the execution does not seal this content',
  AlreadySaid: 'the agent has said something already',
  MessageOpen: 'the Host has not accepted what the agent said',
  NotSaid: 'the agent did not say this',
};

const OPEN_FAULT_CODES: Readonly<Record<DeviceOpenFault, string>> = {
  key_unavailable: DEVICE_SEALED_KEY_UNAVAILABLE,
  open_failed: 'sealed_open_failed',
  content_mismatch: 'sealed_content_mac_mismatch',
  policy_mismatch: 'sealing_policy_mismatch',
};

export function openFaultCode(fault: DeviceOpenFault): string {
  return OPEN_FAULT_CODES[fault];
}

export function refusalMessage(cause: DeviceRefusal): string {
  return REFUSAL_MESSAGES[cause];
}

export function hasExecutionEnded(execution: DeviceExecution): boolean {
  return execution.phase.phase === 'ended';
}

export function executionReport(execution: DeviceExecution): DeviceReport | null {
  switch (execution.phase.phase) {
    case 'ending':
    case 'ended':
      return execution.phase.report;
    case 'received':
    case 'claiming':
    case 'starting':
    case 'running':
      return null;
  }
}

const PERSIST: DeviceEffect = { kind: 'persist' };
const ACKNOWLEDGE: DeviceEffect = { kind: 'acknowledge' };
const ADMIT: DeviceEffect = { kind: 'admit' };
const START_WORKER: DeviceEffect = { kind: 'start_worker' };
const REVOKE_TOOLS: DeviceEffect = { kind: 'revoke_tools' };
const STOP_WORKER: DeviceEffect = { kind: 'stop_worker' };
const RELEASE_WORKSPACE: DeviceEffect = { kind: 'release_workspace' };
const STEER: DeviceEffect = { kind: 'steer' };

function commit(next: DeviceExecution, effects: readonly DeviceEffect[]): DeviceDecision {
  return { decision: 'commit', next, effects: [PERSIST, ...effects] };
}

function commitPhase(
  execution: DeviceExecution,
  phase: DevicePhase,
  effects: readonly DeviceEffect[],
): DeviceDecision {
  return commit({ offer: execution.offer, phase, said: execution.said }, effects);
}

function commitSaid(
  execution: DeviceExecution,
  message: string,
  accepted: boolean | null,
  effects: readonly DeviceEffect[],
): DeviceDecision {
  return commit({ offer: execution.offer, phase: execution.phase, said: { message, accepted } }, effects);
}

function keep(effects: readonly DeviceEffect[]): DeviceDecision {
  return { decision: 'keep', effects };
}

function refuse(cause: DeviceRefusal, effects: readonly DeviceEffect[]): DeviceDecision {
  return { decision: 'refuse', cause, effects };
}

function deny(cause: DeviceRefusal, approval: string): DeviceDecision {
  return refuse(cause, [
    { kind: 'answer', approval, verdict: { kind: 'deny', reason: refusalMessage(cause) } },
  ]);
}

function notRunning(execution: DeviceExecution): DeviceRefusal {
  switch (execution.phase.phase) {
    case 'received':
      return 'NotAdmitted';
    case 'claiming':
    case 'starting':
    case 'running':
      return 'NotStarted';
    case 'ending':
    case 'ended':
      return 'ReportFixed';
  }
}

function isReported(ending: DeviceEndingPhase): boolean {
  return ending.report.kind !== 'cancelled' || ending.open !== 'worker_and_answer';
}

function settleMessage(ending: DeviceEndingPhase): DeviceMessage {
  return {
    kind: 'settle',
    executor: ending.executor,
    report: ending.report,
    sealed: ending.sealed,
  };
}

function cleanupEffect(ending: DeviceEndingPhase): DeviceEffect {
  return ending.open === 'answer' ? RELEASE_WORKSPACE : STOP_WORKER;
}

function sayBeforeReport(
  said: DeviceSaid | null,
  report: DeviceReport,
  effects: DeviceEffect[],
): void {
  if (said === null || said.accepted !== null || report.kind === 'cancelled') return;
  const position = effects.findIndex(
    (effect) => effect.kind === 'send' && effect.message.kind === 'settle',
  );
  if (position !== -1) {
    effects.splice(position, 0, { kind: 'send', message: { kind: 'say', message: said.message } });
  }
}

function resendEffects(execution: DeviceExecution, ending: DeviceEndingPhase): DeviceEffect[] {
  if (!isReported(ending) || ending.open === 'worker') return [];
  const effects: DeviceEffect[] = [];
  if (ending.report.kind === 'completed') {
    if (ending.executor !== null) {
      effects.push({ kind: 'send', message: { kind: 'claim', executor: ending.executor } });
    }
    effects.push({ kind: 'send', message: { kind: 'start' } });
  } else if (ending.report.kind === 'failed') {
    if (ending.executor !== null) {
      effects.push({ kind: 'send', message: { kind: 'claim', executor: ending.executor } });
    }
  }
  effects.push({ kind: 'send', message: settleMessage(ending) });
  sayBeforeReport(execution.said, ending.report, effects);
  return effects;
}

function askHostEffect(
  execution: DeviceExecution,
  approvals: readonly string[],
): DeviceEffect | null {
  const first = approvals[0];
  return first === undefined
    ? null
    : { kind: 'ask_host', approval: first, sealed: execution.offer.sealsOutput };
}

function endExecution(
  execution: DeviceExecution,
  report: DeviceReport,
  sealed: boolean,
  then: readonly DeviceEffect[],
): DeviceDecision {
  let executor: string | null;
  let open: DeviceOpen;
  switch (execution.phase.phase) {
    case 'received':
      executor = null;
      open = 'answer';
      break;
    case 'claiming':
      executor = execution.phase.runner.executor;
      open = 'answer';
      break;
    case 'starting':
    case 'running':
      executor = execution.phase.runner.executor;
      open = 'worker_and_answer';
      break;
    case 'ending':
    case 'ended':
      return refuse('ReportFixed', []);
  }
  const ending: DeviceEndingPhase = { phase: 'ending', executor, report, sealed, open };
  const effects: DeviceEffect[] = [];
  if (open === 'worker_and_answer') effects.push(REVOKE_TOOLS);
  if (isReported(ending)) effects.push({ kind: 'send', message: settleMessage(ending) });
  effects.push(...then);
  effects.push(cleanupEffect(ending));
  return commitPhase(execution, ending, effects);
}

function failExecution(
  execution: DeviceExecution,
  reason: string,
  retryable: boolean,
  sealed: boolean,
): DeviceDecision {
  const report: DeviceReport =
    execution.phase.phase === 'received'
      ? { kind: 'declined', reason, retryable }
      : { kind: 'failed', reason, retryable };
  return endExecution(execution, report, sealed, []);
}

function decidedApproval(
  execution: DeviceExecution,
  runner: DeviceRunner,
  approvals: readonly string[],
  position: number,
  verdict: DeviceVerdict,
  first: DeviceEffect | null,
  last: readonly DeviceEffect[],
): DeviceDecision {
  const approval = approvals[position]!;
  const rest = [...approvals.slice(0, position), ...approvals.slice(position + 1)];
  const effects: DeviceEffect[] = [];
  if (first !== null) effects.push(first);
  effects.push({ kind: 'answer', approval, verdict });
  if (position === 0) {
    const ask = askHostEffect(execution, rest);
    if (ask !== null) effects.push(ask);
  }
  effects.push(...last);
  return commitPhase(execution, { phase: 'running', runner, approvals: rest }, effects);
}

function decideUnknown(input: DeviceInput): DeviceDecision {
  switch (input.kind) {
    case 'offer':
      return commit(
        { offer: input.offer, phase: { phase: 'received' }, said: null },
        [ACKNOWLEDGE, ADMIT],
      );
    case 'cancel':
    case 'host_decided':
    case 'message_decided':
      return refuse('Unknown', [ACKNOWLEDGE]);
    case 'steer':
      return refuse('Unknown', [{ kind: 'refuse_steer', reason: 'not_active' }, ACKNOWLEDGE]);
    case 'approval_requested':
      return deny('Unknown', input.approval);
    case 'claim_accepted':
    case 'claim_refused':
    case 'report_answered':
    case 'report_too_early':
    case 'admitted':
    case 'fail':
    case 'unopenable':
    case 'unsealable':
    case 'worker_started':
    case 'say':
    case 'completed':
    case 'worker_stopped':
    case 'stop_failed':
    case 'device_decided':
    case 'recover':
      return refuse('Unknown', []);
  }
}

/**
 * Decides one input for a device execution. `null` represents an execution
 * not stored on this device.
 */
export function decideDevice(
  current: DeviceExecution | null,
  input: DeviceInput,
): DeviceDecision {
  if (current === null) return decideUnknown(input);

  switch (input.kind) {
    case 'offer':
      return keep([ACKNOWLEDGE]);

    case 'cancel':
      return executionReport(current) !== null
        ? keep([ACKNOWLEDGE])
        : endExecution(current, { kind: 'cancelled' }, false, [ACKNOWLEDGE]);

    case 'steer': {
      if (input.sealed !== current.offer.sealsInput) {
        return refuse('SteerSealing', [ACKNOWLEDGE]);
      }
      if (current.phase.phase === 'running') {
        return current.phase.runner.steer
          ? keep([STEER, ACKNOWLEDGE])
          : refuse('SteerUnsupported', [{ kind: 'refuse_steer', reason: 'unsupported' }, ACKNOWLEDGE]);
      }
      return refuse(notRunning(current), [{ kind: 'refuse_steer', reason: 'not_active' }, ACKNOWLEDGE]);
    }

    case 'host_decided': {
      if (current.phase.phase !== 'running') {
        return refuse(notRunning(current), [ACKNOWLEDGE]);
      }
      if (current.phase.approvals[0] !== input.approval) {
        return refuse('NotWaiting', [ACKNOWLEDGE]);
      }
      return decidedApproval(
        current,
        current.phase.runner,
        current.phase.approvals,
        0,
        input.verdict,
        null,
        [ACKNOWLEDGE],
      );
    }

    case 'message_decided': {
      const said = current.said;
      if (said !== null && (input.message === null || input.message === said.message)) {
        if (said.accepted === null) {
          return commitSaid(current, said.message, input.accepted, [
            { kind: 'message_decided', accepted: input.accepted },
            ACKNOWLEDGE,
          ]);
        }
        return keep([ACKNOWLEDGE]);
      }
      return refuse('NotSaid', [ACKNOWLEDGE]);
    }

    case 'claim_accepted':
      switch (current.phase.phase) {
        case 'received':
          return refuse('NotAdmitted', []);
        case 'claiming':
          return commitPhase(
            current,
            { phase: 'starting', runner: current.phase.runner },
            [START_WORKER],
          );
        case 'starting':
        case 'running':
          return keep([]);
        case 'ending':
        case 'ended':
          return refuse('ReportFixed', []);
      }

    case 'claim_refused':
      switch (current.phase.phase) {
        case 'received':
          return refuse('NotAdmitted', []);
        case 'claiming':
          return endExecution(
            current,
            { kind: 'declined', reason: input.reason, retryable: false },
            current.offer.sealsOutput,
            [],
          );
        case 'starting':
        case 'running':
          return refuse('ClaimAccepted', []);
        case 'ending':
        case 'ended':
          return refuse('ReportFixed', []);
      }

    case 'report_answered':
      switch (current.phase.phase) {
        case 'ending':
          if (!isReported(current.phase)) return refuse('NotReported', []);
          switch (current.phase.open) {
            case 'worker_and_answer':
              return commitPhase(current, { ...current.phase, open: 'worker' }, []);
            case 'worker':
              return keep([]);
            case 'answer':
              return commitPhase(current, { phase: 'ended', report: current.phase.report }, []);
          }
        case 'ended':
          return keep([]);
        case 'received':
        case 'claiming':
        case 'starting':
        case 'running':
          return refuse('NotReported', []);
      }

    case 'report_too_early':
      switch (current.phase.phase) {
        case 'ending':
          return isReported(current.phase)
            ? keep(resendEffects(current, current.phase))
            : refuse('NotReported', []);
        case 'ended':
          return keep([]);
        case 'received':
        case 'claiming':
        case 'starting':
        case 'running':
          return refuse('NotReported', []);
      }

    case 'admitted':
      switch (current.phase.phase) {
        case 'received':
          return commitPhase(
            current,
            { phase: 'claiming', runner: input.runner },
            [{ kind: 'send', message: { kind: 'claim', executor: input.runner.executor } }],
          );
        case 'claiming':
        case 'starting':
        case 'running':
          return refuse('AlreadyAdmitted', []);
        case 'ending':
          return current.phase.open === 'answer'
            ? refuse('ReportFixed', [RELEASE_WORKSPACE])
            : refuse('ReportFixed', []);
        case 'ended':
          return refuse('ReportFixed', [RELEASE_WORKSPACE]);
      }

    case 'fail':
      return failExecution(current, input.reason, input.retryable, current.offer.sealsOutput);

    case 'unopenable':
      if (!current.offer.sealsInput && !current.offer.sealsOutput) {
        return refuse('NotSealed', []);
      }
      switch (current.phase.phase) {
        case 'received':
          return failExecution(current, openFaultCode(input.fault), false, false);
        case 'claiming':
        case 'starting':
        case 'running':
          return refuse('AlreadyAdmitted', []);
        case 'ending':
        case 'ended':
          return refuse('ReportFixed', []);
      }

    case 'unsealable':
      return current.offer.sealsOutput
        ? failExecution(current, DEVICE_SEALED_KEY_UNAVAILABLE, false, false)
        : refuse('NotSealed', []);

    case 'worker_started':
      switch (current.phase.phase) {
        case 'starting':
          return commitPhase(
            current,
            { phase: 'running', runner: current.phase.runner, approvals: [] },
            [{ kind: 'send', message: { kind: 'start' } }],
          );
        case 'running':
          return keep([]);
        case 'received':
        case 'claiming':
        case 'ending':
        case 'ended':
          return refuse(notRunning(current), []);
      }

    case 'say':
      if (current.phase.phase !== 'running') return refuse(notRunning(current), []);
      if (current.said !== null) return refuse('AlreadySaid', []);
      return commitSaid(current, input.message, null, [
        { kind: 'send', message: { kind: 'say', message: input.message } },
      ]);

    case 'completed':
      if (current.phase.phase !== 'running') return refuse(notRunning(current), []);
      if (current.said !== null && current.said.accepted !== true) {
        return refuse('MessageOpen', []);
      }
      return endExecution(current, { kind: 'completed' }, current.offer.sealsOutput, []);

    case 'worker_stopped':
      switch (current.phase.phase) {
        case 'received':
        case 'claiming':
          return refuse(notRunning(current), []);
        case 'starting':
        case 'running':
          return refuse('NotStopping', []);
        case 'ending':
          switch (current.phase.open) {
            case 'worker_and_answer': {
              const nextEnding: DeviceEndingPhase = { ...current.phase, open: 'answer' };
              const effects: DeviceEffect[] = [];
              if (!isReported(current.phase)) {
                effects.push({ kind: 'send', message: settleMessage(nextEnding) });
              }
              effects.push(RELEASE_WORKSPACE);
              return commitPhase(current, nextEnding, effects);
            }
            case 'worker':
              return commitPhase(
                current,
                { phase: 'ended', report: current.phase.report },
                [RELEASE_WORKSPACE],
              );
            case 'answer':
              return keep([]);
          }
        case 'ended':
          return keep([]);
      }

    case 'stop_failed':
      switch (current.phase.phase) {
        case 'received':
        case 'claiming':
          return refuse(notRunning(current), []);
        case 'starting':
        case 'running':
          return refuse('NotStopping', []);
        case 'ending':
          return current.phase.open === 'answer' ? keep([]) : keep([STOP_WORKER]);
        case 'ended':
          return keep([]);
      }

    case 'approval_requested': {
      if (current.phase.phase !== 'running') {
        return deny(notRunning(current), input.approval);
      }
      const { runner, approvals } = current.phase;
      if (approvals.includes(input.approval)) return keep([]);
      if (approvals.length > DEVICE_MAX_WAITING_APPROVALS) {
        return deny('TooManyApprovals', input.approval);
      }
      const nextApprovals = [...approvals, input.approval];
      const ask = approvals.length === 0 ? askHostEffect(current, nextApprovals) : null;
      return commitPhase(
        current,
        { phase: 'running', runner, approvals: nextApprovals },
        ask === null ? [] : [ask],
      );
    }

    case 'device_decided': {
      if (current.phase.phase !== 'running') {
        return refuse(notRunning(current), []);
      }
      const position = current.phase.approvals.indexOf(input.approval);
      if (position === -1) return refuse('NotWaiting', []);
      const first: DeviceEffect | null =
        position === 0
          ? { kind: 'tell_host', approval: input.approval, allowed: input.verdict.kind === 'allow' }
          : null;
      return decidedApproval(
        current,
        current.phase.runner,
        current.phase.approvals,
        position,
        input.verdict,
        first,
        [],
      );
    }

    case 'recover':
      switch (current.phase.phase) {
        case 'received':
          return keep([ADMIT]);
        case 'claiming':
        case 'starting':
        case 'running': {
          const decision = endExecution(current, { kind: 'interrupted' }, false, []);
          if (decision.decision !== 'commit') return decision;
          const effects = [...decision.effects];
          sayBeforeReport(current.said, { kind: 'interrupted' }, effects);
          return { decision: 'commit', next: decision.next, effects };
        }
        case 'ending':
          return keep([...resendEffects(current, current.phase), cleanupEffect(current.phase)]);
        case 'ended':
          return keep([RELEASE_WORKSPACE]);
      }
  }
}
