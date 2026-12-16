import type { ImRobotPushChannel } from '../../bridge/domains/im-push.ts';

/**
 * Pure-data ADR-0088 D6 capability declaration for a Stage A Personal Host IM robot push channel.
 * Inspectable without invoking vendor CLIs, opening network sockets, or reading credentials.
 */
export interface ImRobotPushCapabilityDeclaration {
  readonly extensionId: string;
  readonly channel: ImRobotPushChannel;
  readonly kind: 'notification_channel';
  readonly stage: 'stage_a_push';
  readonly executionLocation: 'device_local_long_connection';
  readonly hostScope: 'personal_host_only';
  readonly deliveryMode: 'final_only';
  readonly credentialCustody: 'vendor_cli' | 'os_credential_store';
  readonly idempotency: 'delivery_id_uuid' | 'none';
  readonly readback: 'unsupported';
  readonly botToolsetExposure: 'forbidden';
  readonly requiresBrandRegistrationSource: boolean;
  readonly inboundCommandsEnabled: false;
}

export const FEISHU_ROBOT_PUSH_CAPABILITY: ImRobotPushCapabilityDeclaration = Object.freeze({
  extensionId: 'im-robot.feishu',
  channel: 'feishu',
  kind: 'notification_channel',
  stage: 'stage_a_push',
  executionLocation: 'device_local_long_connection',
  hostScope: 'personal_host_only',
  deliveryMode: 'final_only',
  credentialCustody: 'vendor_cli',
  idempotency: 'delivery_id_uuid',
  readback: 'unsupported',
  botToolsetExposure: 'forbidden',
  requiresBrandRegistrationSource: false,
  inboundCommandsEnabled: false,
});

export const DINGTALK_ROBOT_PUSH_CAPABILITY: ImRobotPushCapabilityDeclaration = Object.freeze({
  extensionId: 'im-robot.dingtalk',
  channel: 'dingtalk_robot',
  kind: 'notification_channel',
  stage: 'stage_a_push',
  executionLocation: 'device_local_long_connection',
  hostScope: 'personal_host_only',
  deliveryMode: 'final_only',
  credentialCustody: 'os_credential_store',
  idempotency: 'none',
  readback: 'unsupported',
  botToolsetExposure: 'forbidden',
  requiresBrandRegistrationSource: true,
  inboundCommandsEnabled: false,
});

export const WECOM_ROBOT_PUSH_CAPABILITY: ImRobotPushCapabilityDeclaration = Object.freeze({
  extensionId: 'im-robot.wecom',
  channel: 'wecom_robot',
  kind: 'notification_channel',
  stage: 'stage_a_push',
  executionLocation: 'device_local_long_connection',
  hostScope: 'personal_host_only',
  deliveryMode: 'final_only',
  credentialCustody: 'os_credential_store',
  idempotency: 'none',
  readback: 'unsupported',
  botToolsetExposure: 'forbidden',
  requiresBrandRegistrationSource: false,
  inboundCommandsEnabled: false,
});

export const IM_ROBOT_PUSH_CAPABILITIES: readonly ImRobotPushCapabilityDeclaration[] = Object.freeze([
  FEISHU_ROBOT_PUSH_CAPABILITY,
  DINGTALK_ROBOT_PUSH_CAPABILITY,
  WECOM_ROBOT_PUSH_CAPABILITY,
]);

export function imRobotPushCapabilities(options?: { readonly dingtalkConfigured?: boolean }): readonly ImRobotPushCapabilityDeclaration[] {
  return options?.dingtalkConfigured === false
    ? [FEISHU_ROBOT_PUSH_CAPABILITY, WECOM_ROBOT_PUSH_CAPABILITY]
    : IM_ROBOT_PUSH_CAPABILITIES;
}
