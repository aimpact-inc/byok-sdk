import {
  runDeviceRulesConformance,
  type DeviceRuleCommand,
  type DeviceRuleEffect,
  type DeviceRuleMessage,
  type DeviceRuleObserved,
  type DeviceRuleState,
  type DeviceRuleVerdict,
} from '@byok-sdk/conformance';
import {
  decideDevice,
  type DeviceEffect,
  type DeviceExecution,
  type DeviceInput,
  type DeviceMessage,
  type DeviceVerdict,
} from '../daemon/task-runner/device-machine';

function toVerdict(verdict: DeviceRuleVerdict): DeviceVerdict {
  return verdict === 'allow' ? { kind: 'allow' } : { kind: 'deny', reason: verdict.deny.reason };
}

function fromVerdict(verdict: DeviceVerdict): DeviceRuleVerdict {
  return verdict.kind === 'allow' ? 'allow' : { deny: { reason: verdict.reason } };
}

function toExecution(state: DeviceRuleState | null): DeviceExecution | null {
  if (state === null) return null;
  return {
    offer: {
      attempt: state.attempt,
      agent: state.agent,
      sealsInput: state.seals_input,
      sealsOutput: state.seals_output,
    },
    phase: state.phase,
    said: state.said ?? null,
  };
}

function fromExecution(execution: DeviceExecution): DeviceRuleState {
  return {
    attempt: execution.offer.attempt,
    agent: execution.offer.agent,
    seals_input: execution.offer.sealsInput,
    seals_output: execution.offer.sealsOutput,
    phase: execution.phase,
    ...(execution.said === null ? {} : { said: execution.said }),
  };
}

function toInput(command: DeviceRuleCommand): DeviceInput {
  if (typeof command === 'string') return { kind: command };
  if ('offer' in command) {
    return {
      kind: 'offer',
      offer: {
        attempt: command.offer.attempt,
        agent: command.offer.agent,
        sealsInput: command.offer.seals_input,
        sealsOutput: command.offer.seals_output,
      },
    };
  }
  if ('admitted' in command) return { kind: 'admitted', runner: command.admitted };
  if ('unopenable' in command) return { kind: 'unopenable', fault: command.unopenable };
  if ('claim_refused' in command) return { kind: 'claim_refused', reason: command.claim_refused.reason };
  if ('fail' in command) return { kind: 'fail', ...command.fail };
  if ('steer' in command) return { kind: 'steer', sealed: command.steer.sealed };
  if ('say' in command) return { kind: 'say', message: command.say };
  if ('message_decided' in command) return { kind: 'message_decided', ...command.message_decided };
  if ('approval_requested' in command) return { kind: 'approval_requested', approval: command.approval_requested };
  if ('host_decided' in command) {
    return {
      kind: 'host_decided',
      approval: command.host_decided.approval,
      verdict: toVerdict(command.host_decided.verdict),
    };
  }
  return {
    kind: 'device_decided',
    approval: command.device_decided.approval,
    verdict: toVerdict(command.device_decided.verdict),
  };
}

function fromMessage(message: DeviceMessage): DeviceRuleMessage {
  switch (message.kind) {
    case 'claim':
      return { claim: { executor: message.executor } };
    case 'start':
      return 'start';
    case 'say':
      return { say: message.message };
    case 'settle':
      return {
        settle: {
          executor: message.executor,
          report: message.report,
          sealed: message.sealed,
        },
      };
  }
}

function fromEffect(effect: DeviceEffect): DeviceRuleEffect {
  switch (effect.kind) {
    case 'persist':
    case 'acknowledge':
    case 'admit':
    case 'start_worker':
    case 'revoke_tools':
    case 'stop_worker':
    case 'release_workspace':
    case 'steer':
      return effect.kind;
    case 'send':
      return { send: fromMessage(effect.message) };
    case 'ask_host':
      return { ask_host: { approval: effect.approval, sealed: effect.sealed } };
    case 'tell_host':
      return { tell_host: { approval: effect.approval, allowed: effect.allowed } };
    case 'answer':
      return { answer: { approval: effect.approval, verdict: fromVerdict(effect.verdict) } };
    case 'refuse_steer':
      return { refuse_steer: effect.reason };
    case 'message_decided':
      return { message_decided: { accepted: effect.accepted } };
  }
}

function decideRule(state: DeviceRuleState | null, command: DeviceRuleCommand): DeviceRuleObserved {
  const decision = decideDevice(toExecution(state), toInput(command));
  switch (decision.decision) {
    case 'commit':
      return {
        decision: 'commit',
        next: fromExecution(decision.next),
        effects: decision.effects.map(fromEffect),
      };
    case 'keep':
      return {
        decision: 'keep',
        effects: decision.effects.map(fromEffect),
      };
    case 'refuse':
      return {
        decision: 'refuse',
        refusal: decision.cause,
        effects: decision.effects.map(fromEffect),
      };
  }
}

runDeviceRulesConformance('@byok-sdk/client decideDevice', decideRule);
