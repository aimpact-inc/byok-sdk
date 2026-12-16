import { z } from 'zod';
import type { DingtalkRobotMethods } from '../../bridge/domains/dingtalk-robot.ts';
import { IM_ROBOT_PUSH_CHANNELS, type ImPushMethods, type ImRobotPushChannel } from '../../bridge/domains/im-push.ts';
import type { WecomRobotMethods } from '../../bridge/domains/wecom-robot.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostDomain } from '../domains.ts';
import type { DingtalkRobotService } from './dingtalk-service.ts';
import type { ImPushDeliveryChannel, ImPushOutbox } from './outbox.ts';
import type { WecomRobotService } from './wecom-service.ts';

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

export function createWecomRobotDomain(robot: WecomRobotService): HostDomain<WecomRobotMethods> {
  return {
    close: () => robot.close(),
    handlers: {
      'wecomRobot.view': params => { parse(empty, params, 'wecomRobot.view'); return robot.view(); },
      'wecomRobot.connect': params => { parse(empty, params, 'wecomRobot.connect'); return robot.connect(); },
      'wecomRobot.probe': params => { parse(empty, params, 'wecomRobot.probe'); return robot.probe(); },
      'wecomRobot.cancel': params => { parse(empty, params, 'wecomRobot.cancel'); return robot.cancel(); },
      'wecomRobot.disconnect': params => { parse(empty, params, 'wecomRobot.disconnect'); return robot.disconnect(); },
      'wecomRobot.sendToSelf': params => robot.sendToSelf(parse(sendParams, params, 'wecomRobot.sendToSelf')),
    },
  };
}

export function createImPushDomain(
  outbox: ImPushOutbox,
  resolveChannel: (channel: ImRobotPushChannel) => ImPushDeliveryChannel | undefined,
  beforeEnable?: (channel: ImRobotPushChannel) => Promise<void> | void,
): HostDomain<ImPushMethods> {
  return {
    close: () => outbox.close(),
    handlers: {
      'imPush.view': params => { parse(empty, params, 'imPush.view'); return outbox.view(); },
      'imPush.enable': async params => {
        const { channel } = parse(enableParams, params, 'imPush.enable');
        await beforeEnable?.(channel);
        return outbox.enablePushRoute(channel);
      },
      'imPush.revoke': params => outbox.revokePushRoute(parse(revokeParams, params ?? undefined, 'imPush.revoke')?.routeId),
      'imPush.resend': params => outbox.resendUnknown(parse(resendParams, params, 'imPush.resend').deliveryId, resolveChannel),
    },
  };
}
