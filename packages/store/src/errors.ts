/**
 * What a call to the Host or its stores refuses. One class with a code, so that a caller asks for the code. An error of
 * the kernel goes up unchanged.
 */

export const CLOUD_ERROR_CODES = {
  maintenance_invalid_input: 'maintenance_invalid_input',
  maintenance_result_invalid: 'maintenance_result_invalid',
  /** `createPairingCode` was given a `productId` longer than `PAIRING_CODE_PRODUCT_ID_MAX_LENGTH`. Nothing was minted. */
  pairing_product_id_invalid: 'pairing_product_id_invalid',
  /** A capability declaration the host supplied that core refused. */
  capability_declaration_invalid: 'capability_declaration_invalid',
  /**
   * The declaration names a capability this composition cannot serve, so the
   * deployment would publish a surface it does not have (ADR-010).
   *
   * Construction-time and fatal. A client learns what a deployment supports by
   * READING the declaration and is entitled to act on it without probing, so a
   * declaration that over-states is not a degraded deployment — it is a
   * deployment whose one honest interface lies.
   */
  capability_over_declared: 'capability_over_declared',
  /**
   * The composition was given a port whose capability the declaration does not
   * name (#1096). Construction-time and fatal: the port would never be mounted,
   * so passing it is a wiring mistake, not a rollout switch. Declare the
   * capability or stop passing the port.
   */
  capability_port_undeclared: 'capability_port_undeclared',
  /** Host-supplied board labels or coordination input exceeded the explicit contract. */
  coordination_input_invalid: 'coordination_input_invalid',
  /** An E2EE member call on a deployment whose `CloudStores` has no `e2eeMember`. */
  e2ee_member_store_unavailable: 'e2ee_member_store_unavailable',
  /** A different member chain entry is stored at that seq, or the first new entry does not follow the head. Read the chain again. */
  e2ee_member_chain_conflict: 'e2ee_member_chain_conflict',
  /** The first package of that scope epoch fixed another `keyId`. */
  e2ee_scope_key_conflict: 'e2ee_scope_key_conflict',
  /** The member chain shredded that scope (design §11.2), so the Host stores no more key packages for it. */
  e2ee_scope_shredded: 'e2ee_scope_shredded',
  /** A package is wrapped to an older KEM epoch than its recipient's latest `rotate` on the member chain. Read the chain again and seal again. */
  e2ee_scope_key_package_stale: 'e2ee_scope_key_package_stale',
  /** The device already used this device-proof `requestId` with another request. A proof is single-use. */
  proof_request_conflict: 'proof_request_conflict',
  /** The device has not registered a member key bundle. */
  e2ee_member_not_registered: 'e2ee_member_not_registered',
  /** The device registered another member key bundle, or another device registered this member id. */
  e2ee_member_key_conflict: 'e2ee_member_key_conflict',
  /** A stored E2EE member row is not the value its schema requires. Whatever wrote it broke the store contract. */
  e2ee_member_state_unreadable: 'e2ee_member_state_unreadable',
  /** A client pairing MAC was relayed to a device that is unknown or revoked in this tenant. */
  device_not_found: 'device_not_found',
  /** Durable target-device capability is absent, revoked, or unavailable. */
  agent_capability_missing: 'agent_capability_missing',
  /** A model-bearing selection omitted its model without an advertised default. */
  invalid_request: 'invalid_request',
  /** A first-write-wins Agent control record was replayed with a different body. */
  agent_content_request_mismatch: 'agent_content_request_mismatch',
  /**
   * A task that seals its Agent message (#1045) was submitted to a cloud with
   * no `agentMessage.consumeSealed`, so no consumer could ever decide it.
   * Raised before anything is written.
   */
  agent_message_sealed_consumer_missing: 'agent_message_sealed_consumer_missing',
  /** A direct Agent-home completion did not identify a stored desired request for this exact device. */
  agent_home_projection_request_not_found: 'agent_home_projection_request_not_found',
  /** A direct Agent-home completion changed the first durable terminal outcome. */
  agent_home_projection_completion_conflict: 'agent_home_projection_completion_conflict',
  /** A task-free completion did not exactly echo its immutable desired projection binding. */
  agent_home_projection_receipt_mismatch: 'agent_home_projection_receipt_mismatch',
  /** A remote input-preparation request id already names a different immutable desired request. */
  input_preparation_request_conflict: 'input_preparation_request_conflict',
  /** A device completion did not identify a stored desired request for this exact device. */
  input_preparation_request_not_found: 'input_preparation_request_not_found',
  /** A device completion changed the first durable terminal outcome. */
  input_preparation_completion_conflict: 'input_preparation_completion_conflict',
  /** A completion did not exactly echo its immutable desired request/Agent/policy binding. */
  input_preparation_receipt_mismatch: 'input_preparation_receipt_mismatch',
} as const;

export type CloudErrorCode = (typeof CLOUD_ERROR_CODES)[keyof typeof CLOUD_ERROR_CODES];

const BYOK_CLOUD_ERROR_BRAND = Symbol.for('@byok-sdk/cloud/ByokCloudError');

export class ByokCloudError extends Error {
  public readonly code: CloudErrorCode;

  constructor(code: CloudErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ByokCloudError';
    this.code = code;
    Object.defineProperty(this, BYOK_CLOUD_ERROR_BRAND, { value: true });
  }
}

export function isCloudError(value: unknown, code?: CloudErrorCode): value is ByokCloudError {
  const branded =
    value instanceof ByokCloudError ||
    (value instanceof Error &&
      Reflect.get(value, BYOK_CLOUD_ERROR_BRAND) === true &&
      typeof (value as { code?: unknown }).code === 'string');
  if (!branded) return false;
  return code === undefined || (value as ByokCloudError).code === code;
}
