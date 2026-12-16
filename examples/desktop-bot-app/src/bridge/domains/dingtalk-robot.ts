import type { BridgeDomain } from '../domain.ts';
import type { ImPushDeliveryResult } from './im-push.ts';

/** HTTPS origins DingTalk enterprise robot device registration may direct the owner to open. */
export const DINGTALK_ROBOT_LINK_ORIGINS = [
  'https://login.dingtalk.com',
  'https://open.dingtalk.com',
  'https://open-dev.dingtalk.com',
  'https://www.dingtalk.com',
  'https://oapi.dingtalk.com',
] as const;

export type DingtalkRobotConnectionState =
  | 'unavailable'
  | 'none'
  | 'signing_in'
  | 'needs_admin'
  | 'unverified'
  | 'waiting_hello'
  | 'connected'
  | 'expired';

export type DingtalkRobotAuth =
  | { readonly state: 'starting' }
  | { readonly state: 'challenge'; readonly verificationUrl: string; readonly userCode?: string }
  | { readonly state: 'verifying' }
  | { readonly state: 'waiting_hello' }
  | { readonly state: 'needs_admin' }
  | { readonly state: 'succeeded' }
  | { readonly state: 'cancelled' }
  | { readonly state: 'failed'; readonly code: 'sign_in_expired' | 'sign_in_failed' | 'probe_failed' };

export interface DingtalkRobotView {
  readonly state: DingtalkRobotConnectionState;
  readonly auth?: DingtalkRobotAuth;
}

export interface DingtalkRobotAuthEvent {
  readonly event: 'dingtalkRobot.auth';
  readonly auth: DingtalkRobotAuth;
}

export interface DingtalkRobotMethods {
  'dingtalkRobot.view': { params: undefined; result: DingtalkRobotView };
  'dingtalkRobot.connect': { params: undefined; result: DingtalkRobotView };
  'dingtalkRobot.probe': { params: undefined; result: DingtalkRobotView };
  'dingtalkRobot.cancel': { params: undefined; result: DingtalkRobotView };
  'dingtalkRobot.disconnect': { params: undefined; result: DingtalkRobotView };
  'dingtalkRobot.sendToSelf': { params: { readonly deliveryId: string; readonly text: string }; result: ImPushDeliveryResult };
}

export const DINGTALK_ROBOT_DOMAIN = {
  renderer: [
    'dingtalkRobot.view',
    'dingtalkRobot.connect',
    'dingtalkRobot.probe',
    'dingtalkRobot.cancel',
    'dingtalkRobot.disconnect',
    'dingtalkRobot.sendToSelf',
  ],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<DingtalkRobotMethods>;
