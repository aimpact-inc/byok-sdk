/**
 * The one error taxonomy for `@byok-sdk/cloud`.
 *
 * Same idiom as `@byok-sdk/core`'s `errors.ts`: one class, code-based branching,
 * so a composition maps failures onto HTTP with a code table instead of an
 * `instanceof` chain. Cloud does not re-export core's codes — a cloud error is
 * about the hosted surface (a store contract the composition broke, a
 * declaration the host mis-configured), and core errors travel up unchanged.
 * The one translation is a closed mailbox stream: at the hosted surface it
 * means a retired device, so it surfaces as `device_retired`.
 */

import { isCoreError, type MailboxStreamCloseCause } from '@byok-sdk/core';

export const CLOUD_ERROR_CODES = {
  activity_history_gap: 'activity_history_gap',
  activity_cursor_invalid: 'activity_cursor_invalid',
  activity_task_settled: 'activity_task_settled',
  /** The task's output closed: its approval timeline admits no further observation (#1113 A3). */
  approval_timeline_settled: 'approval_timeline_settled',
  activity_store_unavailable: 'activity_store_unavailable',
  maintenance_invalid_input: 'maintenance_invalid_input',
  maintenance_result_invalid: 'maintenance_result_invalid',
  /** A pairing code that is unknown, expired, or already redeemed (§6.1). */
  pairing_code_invalid: 'pairing_code_invalid',
  /** `createPairingCode` was given a `productId` longer than `PAIRING_CODE_PRODUCT_ID_MAX_LENGTH`. Nothing was minted. */
  pairing_product_id_invalid: 'pairing_product_id_invalid',
  /** The composition handed a device row whose tenant is not a mintable `TenantId`. */
  device_tenant_invalid: 'device_tenant_invalid',
  /**
   * The mailbox committed a row `seq` that disagrees with the delivery `seq`
   * its body factory baked into the envelope. Loud rather than silent: those
   * two numbers ARE the daemon's redelivery cursor.
   */
  mailbox_seq_mismatch: 'mailbox_seq_mismatch',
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
  /**
   * A terminal receipt whose stored body is not a terminal envelope — either
   * undecodable or a non-terminal type. Whatever wrote that row broke the
   * receipt-store contract, so the typed read model fails closed instead of
   * projecting a best-effort shape.
   */
  terminal_receipt_unreadable: 'terminal_receipt_unreadable',
  /** A progress/activity batch exceeded the configured event or byte ceiling. */
  activity_batch_too_large: 'activity_batch_too_large',
  /** Host control-plane task lookup is tenant-closed and found no task. */
  task_not_found: 'task_not_found',
  /** Host cancellation targeted an attempt that already settled without a Host cancellation. */
  task_already_settled: 'task_already_settled',
  /** A Host read named a task whose content `redactTasks` replaced with a tombstone. */
  task_content_redacted: 'task_content_redacted',
  /** `redactTasks` was called on a deployment that has no `taskRedactionStore`. */
  task_redaction_unavailable: 'task_redaction_unavailable',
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
  /**
   * The device was retired (revoked or superseded), and its mailbox stream
   * refused the append. Raised as {@link DeviceRetiredError}, which names the
   * device and the retirement's cause; nothing was written for that device.
   */
  device_retired: 'device_retired',
  /**
   * A host `approveTask`/`rejectTask` names a task with no approval to
   * resolve: the durable timeline holds no unresolved `approval_requested`
   * (including a tail that has expired or was never written), the attempt has
   * already reached a terminal status, or no device ever claimed it so there
   * is nothing to notify. Fail-closed by construction — cloud never invents a
   * pending approval to make the call succeed.
   */
  task_not_awaiting_approval: 'task_not_awaiting_approval',
  /** Durable target-device capability is absent, revoked, or unavailable. */
  agent_capability_missing: 'agent_capability_missing',
  /** A model-bearing selection omitted its model without an advertised default. */
  invalid_request: 'invalid_request',
  /** Inbound Agent identity did not exactly match the offered identity. */
  agent_ref_mismatch: 'agent_ref_mismatch',
  /** A strict Agent task id already names a durable attempt and cannot be re-enqueued. */
  agent_task_already_exists: 'agent_task_already_exists',
  /**
   * An offer acceptance failed in the store. Raised as
   * {@link TaskOfferAppendRefusedError}, which names the `taskId` and keeps the
   * store failure in `cause`. Deterministic admission refusals (such as
   * `storage_quota_exceeded`, `storage_entitlement_missing`,
   * `storage_write_suspended`, or `storage_object_too_large`) rolled back before
   * commit with no attempt or mailbox row; transport or lost-response failures
   * leave commit state indeterminate, so callers must check `readTaskOffer`
   * before retrying.
   */
  task_offer_append_refused: 'task_offer_append_refused',
  /**
   * A stored `task-offer:` receipt lacks single-commit atomic delivery
   * provenance (`delivery: 'atomic'`), meaning it was written before
   * single-commit offer acceptance. Because a pre-upgrade receipt does not prove
   * a mailbox row committed, `readTaskOffer` fails closed instead of reporting
   * `delivered: true`. Drain or reset legacy pre-single-commit offers before
   * upgrading.
   */
  task_offer_receipt_legacy_unsupported: 'task_offer_receipt_legacy_unsupported',
  /** A first-write-wins Agent control record was replayed with a different body. */
  agent_content_request_mismatch: 'agent_content_request_mismatch',
  /**
   * A plaintext task with `messageEgress` was submitted to a cloud with no
   * `agentMessage.consume`, so no consumer could ever decide its message.
   * Raised before any attempt, receipt or mailbox write.
   */
  agent_message_consumer_missing: 'agent_message_consumer_missing',
  /**
   * A task that seals its Agent message (#1045) was submitted to a cloud with
   * no `agentMessage.consumeSealed`, so no consumer could ever decide it.
   * Raised before any attempt, receipt or mailbox write.
   */
  agent_message_sealed_consumer_missing: 'agent_message_sealed_consumer_missing',
  /** A durable mailbox receipt id resolved to an envelope other than its exact acknowledgement. */
  mailbox_receipt_mismatch: 'mailbox_receipt_mismatch',
  /** A task-free Agent-home request id already names a different immutable desired projection. */
  agent_home_projection_request_conflict: 'agent_home_projection_request_conflict',
  /** A direct Agent-home completion did not identify a stored desired request for this exact device. */
  agent_home_projection_request_not_found: 'agent_home_projection_request_not_found',
  /** A direct Agent-home completion changed the first durable terminal outcome. */
  agent_home_projection_completion_conflict: 'agent_home_projection_completion_conflict',
  /** A task-free completion did not exactly echo its immutable desired projection binding. */
  agent_home_projection_receipt_mismatch: 'agent_home_projection_receipt_mismatch',
  /** A receipt-store row at the projection namespace violated the frozen projection schema. */
  agent_home_projection_receipt_invalid: 'agent_home_projection_receipt_invalid',
  /** A remote input-preparation request id already names a different immutable desired request. */
  input_preparation_request_conflict: 'input_preparation_request_conflict',
  /** A device completion did not identify a stored desired request for this exact device. */
  input_preparation_request_not_found: 'input_preparation_request_not_found',
  /** A device completion changed the first durable terminal outcome. */
  input_preparation_completion_conflict: 'input_preparation_completion_conflict',
  /** A completion did not exactly echo its immutable desired request/Agent/policy binding. */
  input_preparation_receipt_mismatch: 'input_preparation_receipt_mismatch',
  /** A receipt-store row at the preparation namespace violated the frozen schema. */
  input_preparation_receipt_invalid: 'input_preparation_receipt_invalid',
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

function isDeterministicOfferAdmissionRefusal(cause: unknown): boolean {
  return (
    isCoreError(cause, 'storage_entitlement_missing') ||
    isCoreError(cause, 'storage_quota_exceeded') ||
    isCoreError(cause, 'storage_write_suspended') ||
    isCoreError(cause, 'storage_object_too_large')
  );
}

/**
 * An offer acceptance failure from the store. Carries the `taskId` so a Host
 * that let cloud allocate the id knows which id was attempted.
 *
 * Deterministic pre-commit admission refusals (`storage_entitlement_missing`,
 * `storage_quota_exceeded`, `storage_write_suspended`,
 * `storage_object_too_large`) guarantee the single offer transaction rolled
 * back with zero attempt or mailbox row committed. Transport or lost-response
 * failures leave commit state indeterminate — check `readTaskOffer` before
 * retrying.
 */
export class TaskOfferAppendRefusedError extends ByokCloudError {
  public readonly taskId: string;

  constructor(taskId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const message = isDeterministicOfferAdmissionRefusal(cause)
      ? `Task ${taskId} offer append was refused (${detail}); no attempt or mailbox row was committed.`
      : `Task ${taskId} offer append failed (${detail}); commit outcome is indeterminate — check readTaskOffer before retrying.`;
    super('task_offer_append_refused', message, { cause });
    this.name = 'TaskOfferAppendRefusedError';
    this.taskId = taskId;
  }
}

/**
 * An append for a device whose retirement closed its mailbox stream. Because
 * offer acceptance commits in one transaction, a retired device rolls back the
 * offer cleanly without leaving an attempt or mailbox row behind.
 */
export class DeviceRetiredError extends ByokCloudError {
  public readonly deviceId: string;
  public readonly retirementCause: MailboxStreamCloseCause;
  public readonly taskId: string | undefined;

  constructor(deviceId: string, retirementCause: MailboxStreamCloseCause, options?: ErrorOptions & { readonly taskId?: string }) {
    super(
      'device_retired',
      `Device ${deviceId} is retired (${retirementCause}); its mailbox accepts no new rows` +
        (options?.taskId === undefined ? '.' : `, so task ${options.taskId} was not committed.`),
      options,
    );
    this.name = 'DeviceRetiredError';
    this.deviceId = deviceId;
    this.retirementCause = retirementCause;
    this.taskId = options?.taskId;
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
