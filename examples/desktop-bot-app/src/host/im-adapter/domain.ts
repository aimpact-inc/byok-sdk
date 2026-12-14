import { z } from 'zod';
import type { DingtalkRobotMethods } from '../../bridge/domains/dingtalk-robot.ts';
import { IM_ROBOT_PUSH_CHANNELS, type ImPushMethods, type ImRobotPushChannel } from '../../bridge/domains/im-push.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostDomain } from '../domains.ts';
import type { DingtalkRobotService } from './dingtalk-service.ts';
import type { ImPushDeliveryChannel, ImPushOutbox } from './outbox.ts';

const empty = z.never().nullish();
const sendParams = z.strictObject({
  deliveryId: z.string().trim().min(1).max(256),
  text: z.string().min(1).max(4096).refine(text => text.trim() !== '' && !text.includes('\0')),
});
const enableParams = z.strictObject({
  channel: z.enum(IM_ROBOT_PUSH_CHANNELS),
});
const revokeParams = z.strictObject({
  routeId: z.string().trim().min(1).max(128).optional(),
}).optional();
const resendParams = z.strictObject({
  deliveryId: z.string().trim().min(1).max(256),
});

function parse<T>(schema: z.ZodType<T>, params: unknown, method: string): T {
  const result = schema.safeParse(params);
  if (!result.success) throw new BridgeError('invalid_params', `Invalid parameters for ${method}`);
  return result.data;
}

export function createDingtalkRobotDomain(robot: DingtalkRobotService): HostDomain<DingtalkRobotMethods> {
  return {
    close: () => robot.close(),
    handlers: {
      'dingtalkRobot.view': params => { parse(empty, params, 'dingtalkRobot.view'); return robot.view(); },
      'dingtalkRobot.connect': params => { parse(empty, params, 'dingtalkRobot.connect'); return robot.connect(); },
      'dingtalkRobot.probe': params => { parse(empty, params, 'dingtalkRobot.probe'); return robot.probe(); },
      'dingtalkRobot.cancel': params => { parse(empty, params, 'dingtalkRobot.cancel'); return robot.cancel(); },
      'dingtalkRobot.disconnect': params => { parse(empty, params, 'dingtalkRobot.disconnect'); return robot.disconnect(); },
      'dingtalkRobot.sendToSelf': params => robot.sendToSelf(parse(sendParams, params, 'dingtalkRobot.sendToSelf')),
    },
  };
}

export function createImPushDomain(
  outbox: ImPushOutbox,
  resolveChannel: (channel: ImRobotPushChannel) => ImPushDeliveryChannel | undefined,
): HostDomain<ImPushMethods> {
  return {
    close: () => outbox.close(),
    handlers: {
      'imPush.view': params => { parse(empty, params, 'imPush.view'); return outbox.view(); },
      'imPush.enable': params => outbox.enablePushRoute(parse(enableParams, params, 'imPush.enable').channel),
      'imPush.revoke': params => outbox.revokePushRoute(parse(revokeParams, params ?? undefined, 'imPush.revoke')?.routeId),
      'imPush.resend': params => outbox.resendUnknown(parse(resendParams, params, 'imPush.resend').deliveryId, resolveChannel),
    },
  };
}
