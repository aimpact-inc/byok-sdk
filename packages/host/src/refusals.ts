import type { Refusal as AttemptRefusal } from '@byok-sdk/kernel/attempt';
import type { Envelope, OutboundRefusalReason } from '@byok-sdk/wire';

/**
 * Why the Host refuses a message of a device, with what the device hears of it. A device learns only the coarse
 * reason, so it cannot find out which work exists or whose it is. Hosts see the fine one through
 * `ByokCloudObserver.onInboundRefused` and in `EmbeddedHost.stats`.
 */
export const WIRE_REFUSAL_REASONS = {
  type_not_allowed: 'unsupported',
  sealed_payload_unsupported: 'unsupported',
  sealed_output_required: 'not_permitted',
  sealed_ciphertext_invalid: 'payload_invalid',
  task_id_missing: 'payload_invalid',
  device_not_eligible: 'not_permitted',
  // conn.hello
  hello_device_mismatch: 'not_permitted',
  hello_protocol_version_unsupported: 'unsupported',
  hello_product_mismatch: 'not_permitted',
  hello_capabilities_not_recorded: 'not_permitted',
  // agent.message.draft and agent.message.publish
  agent_message_draft_invalid: 'not_permitted',
  agent_message_attempt_mismatch: 'not_permitted',
  agent_message_offer_binding_missing: 'not_permitted',
  agent_message_binding_mismatch: 'not_permitted',
  agent_message_too_large: 'limit_exceeded',
  agent_message_reservation_conflict: 'state_conflict',
  // agent.egress.reliable and agent.content.receipt
  egress_conflict: 'state_conflict',
  content_receipt_event_request_mismatch: 'payload_invalid',
  content_receipt_request_unknown: 'not_permitted',
  content_receipt_request_mismatch: 'not_permitted',
  content_receipt_conflict: 'state_conflict',
  // Whose work it is, and where it stands
  task_not_found_for_device: 'not_permitted',
  task_not_claimed: 'not_permitted',
  task_not_running: 'state_conflict',
  agent_identity_mismatch: 'not_permitted',
  terminal_executor_mismatch: 'not_permitted',
  attempt_already_claimed: 'state_conflict',
  attempt_cancelled: 'state_conflict',
  attempt_already_settled: 'state_conflict',
  approval_state_conflict: 'state_conflict',
  // task.claim
  claim_device_mismatch: 'not_permitted',
  claim_executor_mismatch: 'not_permitted',
  claim_harness_unavailable: 'not_permitted',
  claim_offer_mismatch: 'not_permitted',
  // The report of an interruption
  recovery_report_invalid: 'payload_invalid',
  recovery_offer_mismatch: 'not_permitted',
  // task.progress and task.await_approval
  activity_batch_too_large: 'limit_exceeded',
  activity_batch_invalid: 'payload_invalid',
  approval_event_invalid: 'payload_invalid',
  // task.steer_refused
  steer_refusal_id_mismatch: 'payload_invalid',
  steer_refusal_unknown_steer: 'not_permitted',
} as const satisfies Record<string, OutboundRefusalReason>;

export type InboundRefusalReason = keyof typeof WIRE_REFUSAL_REASONS;

/** The reason for what the kernel refuses about an attempt. */
export function refusalReasonFor(refusal: AttemptRefusal, type: Envelope['type']): InboundRefusalReason {
  switch (refusal) {
    case 'WrongInstallation':
      return 'task_not_found_for_device';
    case 'ExecutorMismatch':
      return type === 'task.claim' ? 'claim_executor_mismatch' : 'terminal_executor_mismatch';
    case 'NotClaimed':
      return 'task_not_claimed';
    case 'AlreadyClaimed':
      return 'attempt_already_claimed';
    case 'Cancelled':
      return 'attempt_cancelled';
    case 'AlreadySettled':
      return 'attempt_already_settled';
  }
}
