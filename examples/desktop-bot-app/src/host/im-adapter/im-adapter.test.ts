import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import type { DingtalkRobotAuth } from '../../bridge/domains/dingtalk-robot.ts';
import type { WecomRobotAuth } from '../../bridge/domains/wecom-robot.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { imRobotPushCapabilities } from './capability.ts';
import {
  assertValidDingtalkRegistrationSource, createDingtalkRobotPushPort, DINGTALK_TOPIC_ROBOT_MESSAGE, DingtalkRobotClient, type StreamWebSocketLike,
} from './dingtalk-client.ts';
import { DINGTALK_ROBOT_SECRET_NAME, DingtalkRobotService } from './dingtalk-service.ts';
import { createDingtalkRobotDomain, createImPushDomain, createWecomRobotDomain } from './domain.ts';
import { createFeishuPushPort } from './feishu-port.ts';
import { ImPushOutbox } from './outbox.ts';
import type { ChannelPort } from './port.ts';
import { WECOM_EVENT_DISCONNECTED, WECOM_WS_CMD, WecomConversationRateLimiter, wecomFetchAuthSignature, WecomRobotClient } from './wecom-client.ts';
import { WECOM_ROBOT_SECRET_NAME, WecomRobotService } from './wecom-service.ts';

class FakeStreamWebSocket implements StreamWebSocketLike {
  readonly sent: unknown[] = [];
  closed = false;
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(listener);
    this.#listeners.set(type, set);
  }

  removeEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  emit(type: 'open' | 'close' | 'error' | 'message', event: unknown = {}): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', {});
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'byok-im-adapter-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('ADR-0088 D6 Stage A IM robot push capability declarations', () => {
  it('exposes pure-data declarations for Personal Host notification channels without toolset exposure', () => {
    const all = imRobotPushCapabilities({ dingtalkConfigured: true });
    expect(all.map(cap => cap.channel)).toEqual(['feishu', 'dingtalk_robot', 'wecom_robot']);
    for (const cap of all) {
      expect(cap.kind).toBe('notification_channel');
      expect(cap.stage).toBe('stage_a_push');
      expect(cap.hostScope).toBe('personal_host_only');
      expect(cap.deliveryMode).toBe('final_only');
      expect(cap.botToolsetExposure).toBe('forbidden');
      expect(cap.inboundCommandsEnabled).toBe(false);
    }
    expect(all[0]).toMatchObject({ credentialCustody: 'vendor_cli', idempotency: 'delivery_id_uuid' });
    expect(all[1]).toMatchObject({ credentialCustody: 'os_credential_store', idempotency: 'none', requiresBrandRegistrationSource: true });
    expect(all[2]).toMatchObject({ credentialCustody: 'os_credential_store', idempotency: 'none', requiresBrandRegistrationSource: false });
    expect(imRobotPushCapabilities({ dingtalkConfigured: false }).map(cap => cap.channel)).toEqual(['feishu', 'wecom_robot']);
  });
});

describe('DingTalk enterprise robot Stage A service (#3223)', () => {
  it('hides and disables the channel when brand registration source is absent, and refuses borrowed sources fail-closed', async () => {
    const dir = await makeTempDir();
    const secrets = new InMemoryKeyStore<string>();
    const unconfigured = new DingtalkRobotService({
      stateFile: path.join(dir, 'dingtalk-robot.json'),
      secrets,
      onAuth: () => {},
      changed: () => {},
    });
    await unconfigured.open();
    cleanups.push(() => unconfigured.close());
    expect(unconfigured.view()).toEqual({ state: 'unavailable' });
    expect(() => unconfigured.connect()).toThrow(BridgeError);

    for (const forbidden of ['', '   ', 'openClaw', 'OPENCLAW', 'DING_DWS_CLAW', 'ding_dws_claw']) {
      expect(() => assertValidDingtalkRegistrationSource(forbidden)).toThrow();
      expect(() => new DingtalkRobotService({
        registrationSource: forbidden,
        stateFile: path.join(dir, 'bad.json'),
        secrets,
        onAuth: () => {},
        changed: () => {},
      })).toThrow();
    }
  });

  it('registers via brand source, keeps secrets in OS keychain only, enforces R7 unverified -> probed -> waiting_hello -> connected (persist-before-ACK), and revokes on disconnect', async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, 'dingtalk-robot.json');
    const outboxFile = path.join(dir, 'im-push-outbox.json');
    const secrets = new InMemoryKeyStore<string>();
    const outbox = new ImPushOutbox({ file: outboxFile, sleep: async () => {} });
    await outbox.open();
    cleanups.push(() => outbox.close());

    const authEvents: DingtalkRobotAuth[] = [];
    const sockets: FakeStreamWebSocket[] = [];
    let pollCount = 0;
    let probeFails = true;
    const sentMessages: Array<{ robotCode: string; userIds: string[]; msgParam: string }> = [];

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      if (url.pathname === '/app/registration/init') {
        expect(body.source).toBe('BRAND_CUSTOM_SOURCE');
        return new Response(JSON.stringify({ errcode: 0, nonce: 'nonce-1', expires_in: 300 }), { status: 200 });
      }
      if (url.pathname === '/app/registration/begin') {
        expect(body.nonce).toBe('nonce-1');
        return new Response(JSON.stringify({
          errcode: 0,
          device_code: 'dev-code-1',
          user_code: 'DT-9876',
          verification_uri_complete: 'https://login.dingtalk.com/app-reg?code=DT-9876',
          expires_in: 300,
          interval: 1,
        }), { status: 200 });
      }
      if (url.pathname === '/app/registration/poll') {
        pollCount += 1;
        if (pollCount === 1) return new Response(JSON.stringify({ errcode: 0, status: 'WAITING' }), { status: 200 });
        return new Response(JSON.stringify({
          errcode: 0,
          status: 'SUCCESS',
          client_id: 'ding-client-secret-id',
          client_secret: 'super-secret-value',
        }), { status: 200 });
      }
      if (url.pathname === '/v1.0/oauth2/accessToken') {
        if (probeFails) return new Response(JSON.stringify({ code: 'temporary_unavailable' }), { status: 503 });
        return new Response(JSON.stringify({ accessToken: 'dt-access-tok', expireIn: 7_200 }), { status: 200 });
      }
      if (url.pathname === '/v1.0/gateway/connections/open') {
        return new Response(JSON.stringify({ endpoint: 'wss://wss-open.dingtalk.com/connect', ticket: 'tkt-1' }), { status: 200 });
      }
      if (url.pathname === '/v1.0/robot/oToMessages/batchSend') {
        sentMessages.push(body as { robotCode: string; userIds: string[]; msgParam: string });
        return new Response(JSON.stringify({ processQueryKey: `pqk-${sentMessages.length}` }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url.toString()}`);
    };

    let persistObservedBeforeAck = false;
    const robot = new DingtalkRobotService({
      registrationSource: 'BRAND_CUSTOM_SOURCE',
      stateFile,
      secrets,
      outbox,
      fetch: fakeFetch,
      createWebSocket: url => {
        const ws = new FakeStreamWebSocket(url);
        const origSend = ws.send.bind(ws);
        ws.send = data => {
          const parsed = JSON.parse(data) as { headers?: { messageId?: string } };
          if (parsed.headers?.messageId === 'hdr-owner-1') {
            // Confirm ownerStaffId was already written to disk before ACK leaves the process (#3223).
            const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as { ownerStaffId?: string; seenMsgIds?: string[] };
            persistObservedBeforeAck = persisted.ownerStaffId === 'staff-owner-42' && persisted.seenMsgIds?.includes('msg-owner-1') === true;
          }
          origSend(data);
        };
        sockets.push(ws);
        queueMicrotask(() => ws.emit('open'));
        return ws;
      },
      onAuth: auth => authEvents.push(auth),
      changed: () => {},
      sleep: async () => {},
      backoffInitialMs: 5,
      backoffMaxMs: 20,
    });
    await robot.open();
    cleanups.push(() => robot.close());

    const domain = createDingtalkRobotDomain(robot);
    expect(domain.handlers['dingtalkRobot.view'](undefined)).toEqual({ state: 'none' });

    // 1. Connect runs device registration; initial probe fails -> remains `unverified` (R7).
    expect(domain.handlers['dingtalkRobot.connect'](undefined)).toMatchObject({ state: 'signing_in' });
    await expect.poll(() => domain.handlers['dingtalkRobot.view'](undefined), { timeout: 5_000 }).toEqual({ state: 'unverified' });
    expect(authEvents.some(e => e.state === 'challenge' && e.verificationUrl === 'https://login.dingtalk.com/app-reg?code=DT-9876')).toBe(true);
    expect(authEvents.at(-1)).toEqual({ state: 'failed', code: 'probe_failed' });

    // Secrets MUST exist only in OS credential store, NEVER on disk or in bridge views.
    expect(await secrets.read(DINGTALK_ROBOT_SECRET_NAME)).toBe(JSON.stringify({
      clientId: 'ding-client-secret-id',
      clientSecret: 'super-secret-value',
    }));
    const rawDisk = await readFile(stateFile, 'utf8');
    expect(rawDisk).not.toContain('ding-client-secret-id');
    expect(rawDisk).not.toContain('super-secret-value');
    expect(rawDisk).not.toContain('dt-access-tok');

    // Sending while `unverified` fails closed.
    await expect(domain.handlers['dingtalkRobot.sendToSelf']({ deliveryId: 'd0', text: 'hi' }))
      .rejects.toMatchObject({ code: 'dingtalk_robot_not_connected' });

    // 2. Real probe succeeds -> moves to `waiting_hello` and starts Stage A hello stream.
    probeFails = false;
    expect(await domain.handlers['dingtalkRobot.probe'](undefined)).toEqual({ state: 'waiting_hello' });
    await expect.poll(() => sockets.length, { timeout: 5_000 }).toBe(1);
    const ws = sockets[0]!;

    // SYSTEM ping frame gets echoed cleanly.
    ws.emit('message', { data: JSON.stringify({ type: 'SYSTEM', headers: { topic: 'ping', messageId: 'p1' }, data: '{}' }) });
    await expect.poll(() => ws.sent.length, { timeout: 5_000 }).toBe(1);

    // Group message (`conversationType: '2'`) is audited as `group_unsupported` and does NOT bind.
    ws.emit('message', {
      data: JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT_MESSAGE, messageId: 'hdr-grp-1' },
        data: JSON.stringify({ msgId: 'msg-grp-1', conversationType: '2', senderStaffId: 'staff-someone' }),
      }),
    });
    await expect.poll(() => ws.sent.length, { timeout: 5_000 }).toBe(2);
    expect(robot.view()).toEqual({ state: 'waiting_hello' });

    // Bot message is audited as `bot_audit` and does NOT bind.
    ws.emit('message', {
      data: JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT_MESSAGE, messageId: 'hdr-bot-1' },
        data: JSON.stringify({ msgId: 'msg-bot-1', conversationType: '1', senderId: 'bot-1', chatbotUserId: 'bot-1', isBot: true }),
      }),
    });
    await expect.poll(() => ws.sent.length, { timeout: 5_000 }).toBe(3);
    expect(robot.view()).toEqual({ state: 'waiting_hello' });

    // Redelivery of the same `data.msgId` with a NEW `headers.messageId` is deduplicated (no duplicate audit).
    ws.emit('message', {
      data: JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT_MESSAGE, messageId: 'hdr-grp-redelivered' },
        data: JSON.stringify({ msgId: 'msg-grp-1', conversationType: '2', senderStaffId: 'staff-someone' }),
      }),
    });
    await expect.poll(() => ws.sent.length, { timeout: 5_000 }).toBe(4);
    expect(robot.auditEntries().map(a => a.code)).toEqual(['group_unsupported', 'bot_audit']);

    // Verified 1:1 human message binds Owner `senderStaffId`, persists BEFORE ACK, transitions to `connected`, and closes hello stream.
    ws.emit('message', {
      data: JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT_MESSAGE, messageId: 'hdr-owner-1' },
        data: JSON.stringify({
          msgId: 'msg-owner-1',
          conversationType: '1',
          senderStaffId: 'staff-owner-42',
          chatbotUserId: 'bot-1',
        }),
      }),
    });
    await expect.poll(() => robot.view(), { timeout: 5_000 }).toEqual({ state: 'connected' });
    await expect.poll(() => ws.closed, { timeout: 5_000 }).toBe(true);
    expect(persistObservedBeforeAck).toBe(true);
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toMatchObject({ ownerStaffId: 'staff-owner-42', verified: true });

    // 3. Push route is OFF by default until Owner explicitly enables it (R1).
    expect(await domain.handlers['dingtalkRobot.sendToSelf']({ deliveryId: 'del-no-route', text: 'Wait' }))
      .toEqual({ deliveryId: 'del-no-route', state: 'rejected', attempts: 0, code: 'no_push_route' });
    expect(sentMessages).toHaveLength(0);

    // Enable push route -> delivers via `oToMessages/batchSend` to `staff-owner-42`.
    await outbox.enablePushRoute('dingtalk_robot');
    expect(await domain.handlers['dingtalkRobot.sendToSelf']({ deliveryId: 'del-1', text: 'Bot · Task: Done' })).toEqual({
      deliveryId: 'del-1',
      state: 'accepted',
      attempts: 1,
      platformMessageId: 'pqk-1',
    });
    expect(sentMessages).toEqual([{
      robotCode: 'ding-client-secret-id',
      userIds: ['staff-owner-42'],
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: 'Bot · Task: Done' }),
    }]);

    // 4. Disconnect clears OS keychain, resets state, and revokes DingTalk push route.
    expect(await domain.handlers['dingtalkRobot.disconnect'](undefined)).toEqual({ state: 'none' });
    expect(await secrets.read(DINGTALK_ROBOT_SECRET_NAME)).toBeUndefined();
    expect(outbox.view().activeRoute).toBeNull();
  });
});

describe('ImPushOutbox durable R1/R3/R4 delivery semantics', () => {
  it('recovers crash-interrupted sending rows to unknown on startup, never auto-retries unknown, and supports manual owner resend', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'im-push-outbox.json');
    let now = 10_000;
    const outbox1 = new ImPushOutbox({ file, now: () => now, sleep: async () => {} });
    await outbox1.open();
    await outbox1.enablePushRoute('feishu');

    // Simulate a crash mid-send: persist `sending`, then never resolve before reopening from disk.
    // Only `outbox1.close()` below ends this send. The send deadline also covers the disk write, so a short one fails on a slow disk.
    let startedResolve!: () => void;
    const started = new Promise<void>(resolve => { startedResolve = resolve; });
    let sendCalls = 0;
    const hangingPort: ChannelPort = {
      send: async () => {
        sendCalls += 1;
        startedResolve();
        return new Promise<never>(() => {});
      },
    };
    const pendingPromise = outbox1.deliver({
      channel: 'feishu',
      deliveryId: 'crash-1',
      text: 'Important ask',
      resolveTarget: async () => 'ou_owner',
      port: hangingPort,
    });
    await started;
    // Disk already persisted `sending` before I/O!
    const midFlight = JSON.parse(await readFile(file, 'utf8')) as { deliveries: Record<string, { state: string; attempts: number }> };
    expect(midFlight.deliveries['crash-1']).toMatchObject({ state: 'sending', attempts: 1 });

    // Reopen a fresh Host outbox from disk -> `sending` becomes `unknown` (`interrupted`).
    const outbox2 = new ImPushOutbox({ file, now: () => ++now, sleep: async () => {} });
    await outbox2.open();
    cleanups.push(() => outbox2.close());
    expect(outbox2.view().unknownDeliveries).toEqual([expect.objectContaining({
      deliveryId: 'crash-1',
      state: 'unknown',
      code: 'interrupted',
      attempts: 1,
    })]);

    // Calling deliver with the same deliveryId NEVER auto-retries `unknown`.
    let retryCalls = 0;
    const okPort: ChannelPort = {
      send: async () => {
        retryCalls += 1;
        return { result: 'accepted', platformMessageId: 'om_resent' };
      },
    };
    expect(await outbox2.deliver({
      channel: 'feishu',
      deliveryId: 'crash-1',
      text: 'Important ask',
      resolveTarget: async () => 'ou_owner',
      port: okPort,
    })).toMatchObject({ deliveryId: 'crash-1', state: 'unknown', code: 'interrupted', attempts: 1 });
    expect(retryCalls).toBe(0);

    // Owner manual resend via `imPush.resend` creates a NEW delivery id with `resendOf`, excluding old row from unknownDeliveries.
    const domain = createImPushDomain(outbox2, () => ({ resolveTarget: async () => 'ou_owner', port: okPort }));
    const resent = await domain.handlers['imPush.resend']({ deliveryId: 'crash-1' });
    expect(resent).toMatchObject({ state: 'accepted', attempts: 1, platformMessageId: 'om_resent' });
    expect(resent.deliveryId).not.toBe('crash-1');
    expect(outbox2.view().unknownDeliveries).toEqual([]);
    // Predecessor cannot be resent twice (R3).
    expect(await domain.handlers['imPush.resend']({ deliveryId: 'crash-1' })).toMatchObject({
      state: 'rejected',
      code: 'delivery_already_resent',
    });

    // R4: Non-final draft / activity frames are rejected with zero platform I/O.
    expect(await outbox2.deliver({
      channel: 'feishu',
      deliveryId: 'draft-frame-1',
      text: 'streaming partial',
      contentKind: 'draft',
      resolveTarget: async () => 'ou_owner',
      port: okPort,
    })).toEqual({ deliveryId: 'draft-frame-1', state: 'rejected', attempts: 0, code: 'non_final_content' });
    expect(retryCalls).toBe(1);

    await outbox1.close();
    await pendingPromise.catch(() => {});
    expect(sendCalls).toBe(1);
  });

  it('deduplicates concurrent deliver() calls before initial persistence and handles prototype-key deliveryIds safely', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'im-push-outbox.json');
    const outbox = new ImPushOutbox({ file, sendTimeoutMs: 5_000, sleep: async () => {} });
    await outbox.open();
    cleanups.push(() => outbox.close());
    await outbox.enablePushRoute('feishu');

    let sendCalls = 0;
    const port: ChannelPort = {
      send: async () => {
        sendCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 15));
        return { result: 'accepted', platformMessageId: `om_${sendCalls}` };
      },
    };
    const delayedTarget = async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return 'ou_owner';
    };

    const [first, second] = await Promise.all([
      outbox.deliver({ channel: 'feishu', deliveryId: 'concurrent-1', text: 'Bot · Task: Done', resolveTarget: delayedTarget, port }),
      outbox.deliver({ channel: 'feishu', deliveryId: 'concurrent-1', text: 'Bot · Task: Done', resolveTarget: delayedTarget, port }),
    ]);
    expect(sendCalls).toBe(1);
    expect(first).toEqual({ deliveryId: 'concurrent-1', state: 'accepted', attempts: 1, platformMessageId: 'om_1' });
    expect(second).toEqual(first);

    // Prototype keys like `__proto__` stay own keys in null-prototype maps and never pollute Object.prototype.
    const protoRes = await outbox.deliver({
      channel: 'feishu',
      deliveryId: '__proto__',
      text: 'Bot · Proto: Done',
      resolveTarget: async () => 'ou_owner',
      port,
    });
    expect(protoRes).toEqual({ deliveryId: '__proto__', state: 'accepted', attempts: 1, platformMessageId: 'om_2' });
    expect(({} as Record<string, unknown>).deliveryId).toBeUndefined();

    // Reload from disk to confirm `__proto__` round-trips without corrupting prototypes.
    const reloaded = new ImPushOutbox({ file, sendTimeoutMs: 5_000, sleep: async () => {} });
    await reloaded.open();
    cleanups.push(() => reloaded.close());
    expect(reloaded.deliveries().map(d => d.deliveryId)).toContain('__proto__');
    expect(({} as Record<string, unknown>).deliveryId).toBeUndefined();
  });
});

describe('DingTalk robot org-policy needs_admin classification (#3223)', () => {
  it('maps DingTalk device registration policy refusal to needs_admin instead of generic sign_in_failed', async () => {
    const dir = await makeTempDir();
    const secrets = new InMemoryKeyStore<string>();
    const authEvents: DingtalkRobotAuth[] = [];
    const fakeFetch: typeof globalThis.fetch = async input => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/app/registration/init') {
        return new Response(JSON.stringify({ errcode: 0, nonce: 'n1' }), { status: 200 });
      }
      if (url.pathname === '/app/registration/begin') {
        return new Response(JSON.stringify({
          errcode: 0,
          device_code: 'dc-1',
          verification_uri_complete: 'https://login.dingtalk.com/app-reg?code=1',
          expires_in: 300,
          interval: 1,
        }), { status: 200 });
      }
      if (url.pathname === '/app/registration/poll') {
        return new Response(JSON.stringify({
          errcode: 0,
          status: 'FAIL',
          fail_code: 'NO_PERMISSION',
          fail_reason: '需要组织管理员在 open-dev.dingtalk.com 开通权限',
        }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url.toString()}`);
    };

    const robot = new DingtalkRobotService({
      registrationSource: 'BRAND_CUSTOM_SOURCE',
      stateFile: path.join(dir, 'dingtalk-robot.json'),
      secrets,
      fetch: fakeFetch,
      onAuth: auth => authEvents.push(auth),
      changed: () => {},
      sleep: async () => {},
    });
    await robot.open();
    cleanups.push(() => robot.close());

    robot.connect();
    await expect.poll(() => robot.view(), { timeout: 5_000 }).toEqual({ state: 'needs_admin' });
    expect(authEvents.at(-1)).toEqual({ state: 'needs_admin' });
  });
});

describe('WeCom intelligent robot Stage A service (#3223)', () => {
  it('runs QR auth, stores botid/secret ONLY in OS keychain, enforces R7 unverified -> probed -> waiting_hello -> prior-DM connected, sends bodyless ping + aibot_send_msg, and fails closed on disconnected_event without auto-reconnect', async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, 'wecom-robot.json');
    const outboxFile = path.join(dir, 'im-push-outbox.json');
    const secrets = new InMemoryKeyStore<string>();
    const outbox = new ImPushOutbox({ file: outboxFile, sleep: async () => {} });
    await outbox.open();
    cleanups.push(() => outbox.close());

    const authEvents: WecomRobotAuth[] = [];
    const sockets: FakeStreamWebSocket[] = [];
    let pollCount = 0;
    let probeFails = true;
    const sentPushBodies: Array<Record<string, unknown>> = [];

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/ai/qc/generate') {
        expect(url.searchParams.get('source')).toBe('wecom_cli_external');
        return new Response(JSON.stringify({
          errcode: 0,
          data: { scode: 'scode-1', auth_url: 'https://work.weixin.qq.com/ai/qc/scan?scode=scode-1' },
        }), { status: 200 });
      }
      if (url.pathname === '/ai/qc/query_result') {
        expect(url.searchParams.get('scode')).toBe('scode-1');
        pollCount += 1;
        if (pollCount === 1) return new Response(JSON.stringify({ errcode: 0, data: { status: 'waiting' } }), { status: 200 });
        return new Response(JSON.stringify({
          errcode: 0,
          data: { status: 'success', bot_info: { botid: 'aib-wecom-1', secret: 'wecom-super-secret' } },
        }), { status: 200 });
      }
      if (url.pathname === '/cgi-bin/aibot/cli/get_cli_config') {
        const body = JSON.parse(String(init?.body)) as { bot_id: string; time: number; nonce: string; signature: string; bind_source: number };
        expect(body.bot_id).toBe('aib-wecom-1');
        expect(body.signature).toBe(wecomFetchAuthSignature('wecom-super-secret', body.bot_id, body.time, body.nonce));
        if (probeFails) {
          return new Response(JSON.stringify({ errcode: 50001, errmsg: 'temporary unavailable' }), { status: 503 });
        }
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', token: 'cli-ephemeral-token' }), { status: 200 });
      }
      throw new Error(`Unexpected WeCom HTTP URL ${url.toString()}`);
    };

    const makeSocket = (url: string): StreamWebSocketLike => {
      expect(url).toBe('wss://openws.work.weixin.qq.com/');
      const ws = new FakeStreamWebSocket(url);
      const origSend = ws.send.bind(ws);
      ws.send = data => {
        origSend(data);
        const frame = JSON.parse(data) as { cmd?: string; headers?: { req_id?: string }; body?: Record<string, unknown> };
        const reqId = frame.headers?.req_id ?? '';
        if (frame.cmd === WECOM_WS_CMD.SUBSCRIBE) {
          expect(frame.body).toEqual({ bot_id: 'aib-wecom-1', secret: 'wecom-super-secret' });
          queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }) }));
        } else if (frame.cmd === WECOM_WS_CMD.HEARTBEAT) {
          // Bodyless ping invariant: `body` must be completely absent.
          expect('body' in frame).toBe(false);
          queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }) }));
        } else if (frame.cmd === WECOM_WS_CMD.SEND_MSG) {
          sentPushBodies.push(frame.body ?? {});
          queueMicrotask(() => ws.emit('message', {
            data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok', body: { msgid: `wc-${sentPushBodies.length}` } }),
          }));
        }
      };
      sockets.push(ws);
      queueMicrotask(() => ws.emit('open'));
      return ws;
    };

    const robot = new WecomRobotService({
      stateFile,
      secrets,
      outbox,
      fetch: fakeFetch,
      createWebSocket: makeSocket,
      onAuth: auth => authEvents.push(auth),
      changed: () => {},
      sleep: async () => {},
      heartbeatIntervalMs: 20,
      backoffInitialMs: 5,
      backoffMaxMs: 20,
    });
    await robot.open();
    cleanups.push(() => robot.close());

    const domain = createWecomRobotDomain(robot);
    const pushDomain = createImPushDomain(
      outbox,
      channel => (channel === 'wecom_robot' ? { resolveTarget: async () => robot.ownerUserId(), port: robot.pushPort() } : undefined),
      channel => { if (channel === 'wecom_robot') robot.ensureCanEnablePushRoute(); },
    );

    expect(domain.handlers['wecomRobot.view'](undefined)).toEqual({ state: 'none' });

    // 1. QR connect -> initial probe fails -> persists `unverified` (R7), secrets ONLY in OS keychain.
    expect(domain.handlers['wecomRobot.connect'](undefined)).toMatchObject({ state: 'signing_in' });
    await expect.poll(() => domain.handlers['wecomRobot.view'](undefined), { timeout: 5_000 }).toEqual({ state: 'unverified' });
    expect(authEvents.some(e => e.state === 'challenge' && e.qrUrl === 'https://work.weixin.qq.com/ai/qc/scan?scode=scode-1' && e.pageUrl === 'https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=scode-1')).toBe(true);
    expect(authEvents.at(-1)).toEqual({ state: 'failed', code: 'probe_failed' });

    expect(await secrets.read(WECOM_ROBOT_SECRET_NAME)).toBe(JSON.stringify({
      botId: 'aib-wecom-1',
      secret: 'wecom-super-secret',
    }));
    const rawDisk = await readFile(stateFile, 'utf8');
    expect(rawDisk).not.toContain('aib-wecom-1');
    expect(rawDisk).not.toContain('wecom-super-secret');
    expect(rawDisk).not.toContain('cli-ephemeral-token');

    await expect(domain.handlers['wecomRobot.sendToSelf']({ deliveryId: 'w0', text: 'hi' }))
      .rejects.toMatchObject({ code: 'wecom_robot_not_connected' });

    // 2. Real probe succeeds (`fetch_auth` + WS `aibot_subscribe`) -> single WS kept alive, state `waiting_hello`.
    probeFails = false;
    expect(await domain.handlers['wecomRobot.probe'](undefined)).toEqual({ state: 'waiting_hello' });
    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0]!;

    // Wait for at least one bodyless heartbeat ping to be sent and verified.
    await expect.poll(() => ws1.sent.some(f => (f as { cmd?: string }).cmd === WECOM_WS_CMD.HEARTBEAT), { timeout: 5_000 }).toBe(true);
    const pingFrame = ws1.sent.find(f => (f as { cmd?: string }).cmd === WECOM_WS_CMD.HEARTBEAT) as Record<string, unknown>;
    expect('body' in pingFrame).toBe(false);

    // Prior-DM requirement: enabling push route before Owner sends 1:1 DM fails closed with `wecom_robot_waiting_hello`.
    await expect(pushDomain.handlers['imPush.enable']({ channel: 'wecom_robot' }))
      .rejects.toMatchObject({ code: 'wecom_robot_waiting_hello' });
    await expect(domain.handlers['wecomRobot.sendToSelf']({ deliveryId: 'w-wait', text: 'hi' }))
      .rejects.toMatchObject({ code: 'wecom_robot_waiting_hello' });

    // Group, bot, and unverified callbacks are audited and do NOT bind; duplicate msgid is deduplicated.
    ws1.emit('message', {
      data: JSON.stringify({
        cmd: WECOM_WS_CMD.MSG_CALLBACK,
        headers: { req_id: 'cb-1' },
        body: { msgid: 'm-grp', aibotid: 'aib-wecom-1', chattype: 'group', chatid: 'g-1', from: { userid: 'someone' }, msgtype: 'text' },
      }),
    });
    ws1.emit('message', {
      data: JSON.stringify({
        cmd: WECOM_WS_CMD.MSG_CALLBACK,
        headers: { req_id: 'cb-2' },
        body: { msgid: 'm-bot', aibotid: 'aib-wecom-1', chattype: 'single', from: { userid: 'aib-wecom-1' }, msgtype: 'text' },
      }),
    });
    ws1.emit('message', {
      data: JSON.stringify({
        cmd: WECOM_WS_CMD.MSG_CALLBACK,
        headers: { req_id: 'cb-dup' },
        body: { msgid: 'm-grp', aibotid: 'aib-wecom-1', chattype: 'group', chatid: 'g-1', from: { userid: 'someone' }, msgtype: 'text' },
      }),
    });
    await expect.poll(() => robot.auditEntries().length, { timeout: 5_000 }).toBe(2);
    expect(robot.auditEntries().map(a => a.code)).toEqual(['group_unsupported', 'bot_audit']);
    expect(robot.view()).toEqual({ state: 'waiting_hello' });

    // 3. Owner's first 1:1 DM binds `ownerUserId`, persists to disk, and transitions to `connected`.
    ws1.emit('message', {
      data: JSON.stringify({
        cmd: WECOM_WS_CMD.MSG_CALLBACK,
        headers: { req_id: 'cb-owner' },
        body: { msgid: 'm-owner-1', aibotid: 'aib-wecom-1', chattype: 'single', from: { userid: 'owner-userid-7' }, msgtype: 'text', text: { content: 'hi' } },
      }),
    });
    await expect.poll(() => robot.view(), { timeout: 5_000 }).toEqual({ state: 'connected' });
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toMatchObject({ ownerUserId: 'owner-userid-7', verified: true });

    // Push route starts OFF (R1), then enabling `wecom_robot` succeeds and delivers via `aibot_send_msg`.
    expect(await domain.handlers['wecomRobot.sendToSelf']({ deliveryId: 'w-no-route', text: 'Wait' }))
      .toEqual({ deliveryId: 'w-no-route', state: 'rejected', attempts: 0, code: 'no_push_route' });
    await pushDomain.handlers['imPush.enable']({ channel: 'wecom_robot' });
    expect(await domain.handlers['wecomRobot.sendToSelf']({ deliveryId: 'w-1', text: 'Bot · Task: Done' })).toEqual({
      deliveryId: 'w-1',
      state: 'accepted',
      attempts: 1,
      platformMessageId: 'wc-1',
    });
    expect(sentPushBodies).toEqual([{
      chatid: 'owner-userid-7',
      chat_type: 1,
      msgtype: 'markdown',
      markdown: { content: 'Bot · Task: Done' },
    }]);

    // 4. Single-connection `disconnected_event`: fails closed to `used_elsewhere` with ZERO auto-reconnect.
    ws1.emit('message', {
      data: JSON.stringify({
        cmd: WECOM_WS_CMD.EVENT_CALLBACK,
        headers: { req_id: 'ev-kick' },
        body: { msgid: 'ev-1', aibotid: 'aib-wecom-1', msgtype: 'event', event: { eventtype: WECOM_EVENT_DISCONNECTED } },
      }),
    });
    await expect.poll(() => robot.view(), { timeout: 5_000 }).toEqual({ state: 'used_elsewhere' });
    expect(ws1.closed).toBe(true);
    expect(authEvents.at(-1)).toEqual({ state: 'used_elsewhere' });
    // Wait briefly and confirm ZERO reconnect socket was spawned.
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(sockets).toHaveLength(1);
    await expect(domain.handlers['wecomRobot.sendToSelf']({ deliveryId: 'w-kicked', text: 'nope' }))
      .rejects.toMatchObject({ code: 'wecom_robot_used_elsewhere' });

    // Reopening from disk while `used_elsewhere` ALSO stays fail-closed (no auto-connect on startup).
    await robot.close();
    const reopened = new WecomRobotService({
      stateFile,
      secrets,
      outbox,
      fetch: fakeFetch,
      createWebSocket: makeSocket,
      onAuth: () => {},
      changed: () => {},
      sleep: async () => {},
      heartbeatIntervalMs: 0,
    });
    await reopened.open();
    cleanups.push(() => reopened.close());
    expect(reopened.view()).toEqual({ state: 'used_elsewhere' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(sockets).toHaveLength(1);

    // Explicit Owner reconnect (`probe`) re-verifies and returns straight to `connected` (keeps bound owner).
    expect(await reopened.probe()).toEqual({ state: 'connected' });
    expect(sockets).toHaveLength(2);

    // 5. Disconnect clears OS keychain, resets state, and revokes WeCom push route.
    expect(await reopened.disconnect()).toEqual({ state: 'none' });
    expect(await secrets.read(WECOM_ROBOT_SECRET_NAME)).toBeUndefined();
    expect(outbox.view().activeRoute).toBeNull();
  });

  it('maps WeCom org-policy refusal during QR auth or probe to needs_admin instead of sign_in_failed', async () => {
    const dir = await makeTempDir();
    const secrets = new InMemoryKeyStore<string>();
    const authEvents: WecomRobotAuth[] = [];
    const fakeFetch: typeof globalThis.fetch = async input => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/ai/qc/generate') {
        return new Response(JSON.stringify({
          errcode: 0,
          data: { scode: 's-admin', auth_url: 'https://work.weixin.qq.com/ai/qc/scan?scode=s-admin' },
        }), { status: 200 });
      }
      if (url.pathname === '/ai/qc/query_result') {
        return new Response(JSON.stringify({
          errcode: 60011,
          errmsg: '成员不在智能机器人权限管理白名单中，请联系管理员开通',
        }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url.toString()}`);
    };

    const robot = new WecomRobotService({
      stateFile: path.join(dir, 'wecom-admin.json'),
      secrets,
      fetch: fakeFetch,
      onAuth: auth => authEvents.push(auth),
      changed: () => {},
      sleep: async () => {},
    });
    await robot.open();
    cleanups.push(() => robot.close());

    robot.connect();
    await expect.poll(() => robot.view(), { timeout: 5_000 }).toEqual({ state: 'needs_admin' });
    expect(authEvents.at(-1)).toEqual({ state: 'needs_admin' });
  });

  it('preserves used_elsewhere without auto-reconnect when disconnected_event arrives right after aibot_subscribe during connect() or probe()', async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, 'wecom-early-kick.json');
    const secrets = new InMemoryKeyStore<string>();
    const authEvents: WecomRobotAuth[] = [];
    const sockets: FakeStreamWebSocket[] = [];

    const fakeFetch: typeof globalThis.fetch = async input => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/ai/qc/generate') {
        return new Response(JSON.stringify({
          errcode: 0,
          data: { scode: 's-kick', auth_url: 'https://work.weixin.qq.com/ai/qc/scan?scode=s-kick' },
        }), { status: 200 });
      }
      if (url.pathname === '/ai/qc/query_result') {
        return new Response(JSON.stringify({
          errcode: 0,
          data: { status: 'success', bot_info: { botid: 'aib-kick', secret: 'sec-kick' } },
        }), { status: 200 });
      }
      if (url.pathname === '/cgi-bin/aibot/cli/get_cli_config') {
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', token: 'tok-kick' }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url.toString()}`);
    };

    const makeEarlyKickSocket = (url: string): StreamWebSocketLike => {
      const ws = new FakeStreamWebSocket(url);
      const origSend = ws.send.bind(ws);
      ws.send = data => {
        origSend(data);
        const frame = JSON.parse(data) as { cmd?: string; headers?: { req_id?: string } };
        if (frame.cmd === WECOM_WS_CMD.SUBSCRIBE) {
          const reqId = frame.headers?.req_id ?? '';
          // Emit subscribe ack AND disconnected_event back-to-back in the same turn,
          // racing between `#probeAndOpenSocket` resolution and `#exclusive` commit.
          queueMicrotask(() => {
            ws.emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }) });
            ws.emit('message', {
              data: JSON.stringify({
                cmd: WECOM_WS_CMD.EVENT_CALLBACK,
                headers: { req_id: 'ev-early' },
                body: { msgid: 'ev-early-1', aibotid: 'aib-kick', msgtype: 'event', event: { eventtype: WECOM_EVENT_DISCONNECTED } },
              }),
            });
          });
        }
      };
      sockets.push(ws);
      queueMicrotask(() => ws.emit('open'));
      return ws;
    };

    const robot = new WecomRobotService({
      stateFile,
      secrets,
      fetch: fakeFetch,
      createWebSocket: makeEarlyKickSocket,
      onAuth: auth => authEvents.push(auth),
      changed: () => {},
      sleep: async () => {},
      heartbeatIntervalMs: 0,
      backoffInitialMs: 5,
      backoffMaxMs: 20,
    });
    await robot.open();
    cleanups.push(() => robot.close());

    // 1. Race during connect()
    robot.connect();
    await expect.poll(() => robot.view(), { timeout: 5_000 }).toEqual({ state: 'used_elsewhere' });
    expect(authEvents.at(-1)).toEqual({ state: 'used_elsewhere' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(sockets).toHaveLength(1);
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toMatchObject({ verified: true, usedElsewhere: true });

    // 2. Race during explicit probe() reconnect
    expect(await robot.probe()).toEqual({ state: 'used_elsewhere' });
    expect(authEvents.at(-1)).toEqual({ state: 'used_elsewhere' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(sockets).toHaveLength(2);
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toMatchObject({ verified: true, usedElsewhere: true });

    // 3. Persisted across reopen with zero auto-reconnects
    await robot.close();
    const reopened = new WecomRobotService({
      stateFile,
      secrets,
      fetch: fakeFetch,
      createWebSocket: makeEarlyKickSocket,
      onAuth: () => {},
      changed: () => {},
      sleep: async () => {},
      heartbeatIntervalMs: 0,
    });
    await reopened.open();
    cleanups.push(() => reopened.close());
    expect(reopened.view()).toEqual({ state: 'used_elsewhere' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(sockets).toHaveLength(2);
  });

  it('does not flip a disconnected WeCom or DingTalk robot to needs_admin when an in-flight probe rejects after disconnect()', async () => {
    const dir = await makeTempDir();

    // WeCom: start probe(), disconnect() while fetch_auth is in flight, then reject fetch_auth with needs_admin.
    const wecomSecrets = new InMemoryKeyStore<string>();
    await wecomSecrets.write(WECOM_ROBOT_SECRET_NAME, JSON.stringify({ botId: 'aib-race', secret: 'sec-race' }));
    const wecomStateFile = path.join(dir, 'wecom-race.json');
    await writeFile(wecomStateFile, JSON.stringify({
      schemaVersion: 1,
      registered: true,
      verified: false,
      expired: false,
      needsAdmin: false,
      usedElsewhere: false,
      ownerUserId: null,
      boundAt: null,
      seenMsgIds: [],
      audit: [],
    }), 'utf8');

    let releaseWecomProbe!: () => void;
    const wecomFetchStarted = new Promise<void>(resolve => {
      releaseWecomProbe = resolve;
    });
    let resolveWecomGate!: () => void;
    const wecomGate = new Promise<void>(resolve => { resolveWecomGate = resolve; });

    const wecom = new WecomRobotService({
      stateFile: wecomStateFile,
      secrets: wecomSecrets,
      fetch: async () => {
        releaseWecomProbe();
        await wecomGate;
        return new Response(JSON.stringify({ errcode: 60011, errmsg: '无权限，请联系管理员' }), { status: 200 });
      },
      onAuth: () => {},
      changed: () => {},
      sleep: async () => {},
    });
    await wecom.open();
    cleanups.push(() => wecom.close());

    const wecomProbePromise = wecom.probe();
    await wecomFetchStarted;
    expect(await wecom.disconnect()).toEqual({ state: 'none' });
    resolveWecomGate();
    expect(await wecomProbePromise).toEqual({ state: 'none' });
    expect(wecom.view()).toEqual({ state: 'none' });

    // DingTalk: same concurrent probe() vs disconnect() race.
    const dtSecrets = new InMemoryKeyStore<string>();
    await dtSecrets.write(DINGTALK_ROBOT_SECRET_NAME, JSON.stringify({ clientId: 'dt-race', clientSecret: 'dt-sec' }));
    const dtStateFile = path.join(dir, 'dt-race.json');
    await writeFile(dtStateFile, JSON.stringify({
      schemaVersion: 1,
      registered: true,
      verified: false,
      expired: false,
      needsAdmin: false,
      ownerStaffId: null,
      chatbotUserId: null,
      boundAt: null,
      seenMsgIds: [],
      audit: [],
    }), 'utf8');

    let releaseDtProbe!: () => void;
    const dtFetchStarted = new Promise<void>(resolve => { releaseDtProbe = resolve; });
    let resolveDtGate!: () => void;
    const dtGate = new Promise<void>(resolve => { resolveDtGate = resolve; });

    const dt = new DingtalkRobotService({
      registrationSource: 'BRAND_RACE_SOURCE',
      stateFile: dtStateFile,
      secrets: dtSecrets,
      fetch: async () => {
        releaseDtProbe();
        await dtGate;
        return new Response(JSON.stringify({ code: 'NO_PERMISSION', message: '需要管理员开通权限' }), { status: 403 });
      },
      onAuth: () => {},
      changed: () => {},
      sleep: async () => {},
    });
    await dt.open();
    cleanups.push(() => dt.close());

    const dtProbePromise = dt.probe();
    await dtFetchStarted;
    expect(await dt.disconnect()).toEqual({ state: 'none' });
    resolveDtGate();
    expect(await dtProbePromise).toEqual({ state: 'none' });
    expect(dt.view()).toEqual({ state: 'none' });
  });
});

describe('What a platform says about a message', () => {
  async function outboxTo(channel: 'feishu' | 'dingtalk_robot', target: string, port: ChannelPort) {
    const waits: number[] = [];
    const outbox = new ImPushOutbox({
      file: path.join(await makeTempDir(), 'im-push-outbox.json'),
      now: () => 10_000,
      sleep: async ms => { waits.push(ms); },
    });
    await outbox.open();
    cleanups.push(() => outbox.close());
    await outbox.enablePushRoute(channel);
    const deliver = (deliveryId: string, text: string) => outbox.deliver({ channel, deliveryId, text, resolveTarget: async () => target, port });
    return { deliver, waits };
  }

  it('Feishu: sends the same key again after a clear "later", another key for another message, and never again after an internal error', async () => {
    const keys: string[] = [];
    const answers = [
      { ok: false, stdout: '', stderr: JSON.stringify({ ok: false, error: { code: '99991400', http_status: 429, retry_after: 1 } }) },
      { ok: true, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_2' } }), stderr: '' },
      { ok: true, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_3' } }), stderr: '' },
      { ok: false, stdout: '', stderr: JSON.stringify({ ok: false, error: { code: 2200, message: 'internal error' } }) },
    ];
    const { deliver, waits } = await outboxTo('feishu', 'ou_owner', createFeishuPushPort(async input => {
      keys.push(input.idempotencyKey);
      return answers[keys.length - 1]!;
    }));

    expect(await deliver('one', 'Identical body')).toMatchObject({ state: 'accepted', attempts: 2, platformMessageId: 'om_2' });
    expect(waits).toEqual([1_000]);
    expect(await deliver('two', 'Identical body')).toMatchObject({ state: 'accepted', attempts: 1 });
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[0]!.length).toBeLessThanOrEqual(50);

    expect(await deliver('three', 'Third body')).toMatchObject({ state: 'unknown', attempts: 1 });
    expect(await deliver('three', 'Third body')).toMatchObject({ state: 'unknown', attempts: 1 });
    expect(keys).toHaveLength(4);
  });

  it('DingTalk: waits when it is told to, stops at an unknown person, and never sends again after a server error', async () => {
    const answers = [
      () => Response.json({ processQueryKey: 'pqk-fc', flowControlledStaffIdList: ['staff-1'] }),
      () => Response.json({ processQueryKey: 'pqk-ok' }),
      () => Response.json({ invalidStaffIdList: ['staff-1'] }),
      () => Response.json({ message: 'upstream error' }, { status: 500 }),
    ];
    let calls = 0;
    const client = new DingtalkRobotClient({
      fetch: async url => new URL(String(url)).pathname === '/v1.0/oauth2/accessToken'
        ? Response.json({ accessToken: 'tok-1', expireIn: 7_200 })
        : answers[calls++]!(),
    });
    const { deliver } = await outboxTo('dingtalk_robot', 'staff-1',
      createDingtalkRobotPushPort(client, async () => ({ clientId: 'ding-app-1', clientSecret: 'ding-secret-1' })));

    expect(await deliver('one', 'First')).toMatchObject({ state: 'accepted', attempts: 2, platformMessageId: 'pqk-ok' });
    expect(await deliver('two', 'Second')).toMatchObject({ state: 'rejected', attempts: 1, code: 'invalid_staff_id' });
    expect(await deliver('three', 'Third')).toMatchObject({ state: 'unknown', attempts: 1 });
    expect(await deliver('three', 'Third')).toMatchObject({ state: 'unknown', attempts: 1 });
    expect(calls).toBe(4);
  });

  it('WeCom: takes 30 messages a minute for each conversation, and its ping has no body', () => {
    let now = 1_700_000_000_000;
    const limiter = new WecomConversationRateLimiter({ now: () => now });
    for (let i = 0; i < 30; i += 1) expect(limiter.tryConsume('owner')).toEqual({ allowed: true });
    expect(limiter.tryConsume('owner')).toEqual({ allowed: false, retryAfterMs: 60_000 });
    expect(limiter.tryConsume('other')).toEqual({ allowed: true });
    now += 60_001;
    expect(limiter.tryConsume('owner')).toEqual({ allowed: true });
    const ping = new WecomRobotClient().buildPingFrame().frame;
    expect(ping).toMatchObject({ cmd: 'ping' });
    expect('body' in ping).toBe(false);
  });
});
