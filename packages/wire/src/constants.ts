/** Schema-free protocol values. Import this entry when runtime schemas are unnecessary. */
export {
  AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
  AGENT_EGRESS_POLICY_CAPABILITY,
  AGENT_EGRESS_RELIABLE_ACK_CAPABILITY,
  AGENT_INPUT_PREPARATION_CAPABILITY,
  AGENT_MESSAGE_EGRESS_CAPABILITY,
  collidingMcpToolsetServerName,
  DEVICE_PROOF_KEY,
  INPUT_PREPARATION_WIRE_VERSION,
  MAX_AHEAD,
  redactSecrets,
  SKILL_SELECTION_CAPABILITY,
  VERSION,
} from './protocol-values.js';
export type { AgentMemoryStartRefusal, CapabilityFlag, RuntimeUnavailableCause, UnrecognizedToken } from './protocol-values.js';
