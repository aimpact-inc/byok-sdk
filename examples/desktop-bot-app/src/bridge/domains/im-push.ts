import type { BridgeDomain } from '../domain.ts';

export const IM_ROBOT_PUSH_CHANNELS = ['feishu', 'dingtalk_robot', 'wecom_robot'] as const;
export type ImRobotPushChannel = (typeof IM_ROBOT_PUSH_CHANNELS)[number];

export type ImPushDeliveryState = 'pending' | 'sending' | 'accepted' | 'rejected' | 'unknown';

export interface ImPushDeliveryResult {
  readonly deliveryId: string;
  readonly state: 'accepted' | 'rejected' | 'unknown';
  readonly attempts: number;
  readonly platformMessageId?: string;
  readonly code?: string;
}

export interface ImPushDeliverySummary {
  readonly deliveryId: string;
  readonly channel: ImRobotPushChannel;
  readonly routeId: string;
  readonly state: ImPushDeliveryState;
  readonly attempts: number;
  readonly platformMessageId?: string;
  readonly code?: string;
  readonly resendOf?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ImPushRouteView {
  readonly id: string;
  readonly channel: ImRobotPushChannel;
  readonly optedInAt: number;
  readonly revokedAt?: number;
}

export interface ImPushView {
  readonly activeRoute: ImPushRouteView | null;
  readonly unknownDeliveries: readonly ImPushDeliverySummary[];
}

export interface ImPushMethods {
  'imPush.view': { params: undefined; result: ImPushView };
  'imPush.enable': { params: { readonly channel: ImRobotPushChannel }; result: ImPushView };
  'imPush.revoke': { params: { readonly routeId?: string } | undefined; result: ImPushView };
  'imPush.resend': { params: { readonly deliveryId: string }; result: ImPushDeliveryResult };
}

export const IM_PUSH_DOMAIN = {
  renderer: ['imPush.view', 'imPush.enable', 'imPush.revoke', 'imPush.resend'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<ImPushMethods>;
