import type { BridgeDomain } from '../domain.ts';
import type { ImPushDeliveryResult } from './im-push.ts';

/** HTTPS origins WeCom intelligent robot QR authorization may direct the owner to open. */
export const WECOM_ROBOT_LINK_ORIGINS = [
  'https://work.weixin.qq.com',
  'https://open.work.weixin.qq.com',
] as const;

export type WecomRobotConnectionState =
  | 'none'
  | 'signing_in'
  | 'needs_admin'
  | 'unverified'
  | 'waiting_hello'
  | 'connected'
  | 'used_elsewhere'
  | 'expired';

export type WecomRobotAuth =
  | { readonly state: 'starting' }
  | { readonly state: 'challenge'; readonly qrUrl: string; readonly pageUrl: string }
  | { readonly state: 'verifying' }
  | { readonly state: 'waiting_hello' }
  | { readonly state: 'needs_admin' }
  | { readonly state: 'used_elsewhere' }
  | { readonly state: 'succeeded' }
  | { readonly state: 'cancelled' }
  | { readonly state: 'failed'; readonly code: 'sign_in_expired' | 'sign_in_failed' | 'probe_failed' };

export interface WecomRobotView {
  readonly state: WecomRobotConnectionState;
  readonly auth?: WecomRobotAuth;
}

export interface WecomRobotAuthEvent {
  readonly event: 'wecomRobot.auth';
  readonly auth: WecomRobotAuth;
}

export interface WecomRobotMethods {
  'wecomRobot.view': { params: undefined; result: WecomRobotView };
  'wecomRobot.connect': { params: undefined; result: WecomRobotView };
  'wecomRobot.probe': { params: undefined; result: WecomRobotView };
  'wecomRobot.cancel': { params: undefined; result: WecomRobotView };
  'wecomRobot.disconnect': { params: undefined; result: WecomRobotView };
  'wecomRobot.sendToSelf': { params: { readonly deliveryId: string; readonly text: string }; result: ImPushDeliveryResult };
}

export const WECOM_ROBOT_DOMAIN = {
  renderer: [
    'wecomRobot.view',
    'wecomRobot.connect',
    'wecomRobot.probe',
    'wecomRobot.cancel',
    'wecomRobot.disconnect',
    'wecomRobot.sendToSelf',
  ],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<WecomRobotMethods>;
