import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { botLedgerOptions } from '@byok-sdk/bot-collaboration';
import { BotCollaboration, type BotOptions } from '@byok-sdk/bot-collaboration/node';
import type { ChannelPort, InboundMessage } from '@byok-sdk/bot-collaboration';
import { template } from '@byok-sdk/bot-collaboration/testing';
import { openLTestHost, ResultStubAdapter, type LTestHost, type ResultStubSession } from '@byok-sdk/bot-collaboration/testing/host';
import { freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { HostLedger } from '@byok-sdk/host/node';
import { type ChannelContractHarness, channelContract } from '../../../../../packages/bot-collaboration/src/channel-contract.ts';
import type { CliResult } from '../cli-connectors/cli.ts';
import { createDingtalkRobotPushPort, DingtalkRobotClient, type StreamWebSocketLike } from './dingtalk-client.ts';
import { createFeishuPushPort, feishuIdempotencyKey } from './feishu-port.ts';
import {
  createWecomRobotPushPort,
  WECOM_WS_CMD,
  WecomConversationRateLimiter,
  WecomLiveSocket,
  WecomRobotClient,
} from './wecom-client.ts';

class DraftCapableStubAdapter extends ResultStubAdapter {
  override readonly descriptor = freezeRuntimeAdapterDescriptor({
    ...new ResultStubAdapter().descriptor,
    capabilities: { ...new ResultStubAdapter().descriptor.capabilities, messageDraft: true },
  });
  readonly #waiters = new Map<string, Set<(session: ResultStubSession) => void>>();

  waitForSession(taskId: string): Promise<ResultStubSession> {
    const existing = this.sessions.get(taskId);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise(resolve => {
      const set = this.#waiters.get(taskId) ?? new Set();
      set.add(resolve);
      this.#waiters.set(taskId, set);
    });
  }

  override async prepare(input: Parameters<ResultStubAdapter['prepare']>[0]): ReturnType<ResultStubAdapter['prepare']> {
    const prepared = await super.prepare(input);
    if (prepared.kind !== 'prepared') return prepared;
    const operation = prepared.operation;
    return {
      ...prepared,
      operation: {
        ...operation,
        start: async start => {
          const session = await operation.start(start);
          const taskId = start.manifest.taskId;
          for (const resolve of this.#waiters.get(taskId) ?? []) resolve(session as ResultStubSession);
          this.#waiters.delete(taskId);
          return session;
        },
      },
    };
  }
}

const DIRECT = { kind: 'direct', id: 'main' } as const;
const OWNER = { id: 'owner', kind: 'human' } as const;
const OUTSIDER = { id: 'outsider', kind: 'human' } as const;

interface RealPushFixture extends ChannelContractHarness {
  readonly bot: BotCollaboration;
  readonly host: LTestHost;
  readonly pushRouteId: string;
  receiveAndFinish(message: InboundMessage, body?: string): Promise<string>;
  emitDraftAndFinish(body: string, draftText: string): Promise<void>;
  enablePush(target: string, principal?: { id: string; kind: 'human' | 'bot' }): Promise<string>;
  revokePush(routeId?: string, principal?: { id: string; kind: 'human' | 'bot' }): Promise<void>;
  reopen(): Promise<void>;
  now(): number;
}

async function openRealBotFixture(
  channel: 'feishu' | 'dingtalk_robot' | 'wecom_robot',
  ownerTarget: string,
  port: ChannelPort,
  options?: { readonly enablePushOnStart?: boolean; readonly sendTimeoutMs?: number },
): Promise<RealPushFixture> {
  let now = 1_700_000_000_000;
  let bot!: BotCollaboration;
  let reopened: HostLedger | undefined;
  const adapter = new DraftCapableStubAdapter();
  const host = await openLTestHost({
    deviceCredentials: new InMemoryDeviceCredentialBackend(),
    ledgerOptions: botLedgerOptions,
    consume: (wake, signal) => bot.consume(wake, signal),
    agentMessage: { consume: input => bot.consumeMessage(input) },
    adapter,
  });
  const base = template(host.deviceId);
  const baseExecution = {
    ...base,
    agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'delivery' },
    payload: {
      ...base.payload,
      messageEgress: { mode: 'required' as const, contract: 'conversation-turn/v1', contentType: 'text/markdown' as const, maxBytes: 65_536 },
    },
  };
  const botOptions: BotOptions = {
    botId: 'main',
    execution: baseExecution,
    connector: { start: () => {} },
    now: () => now,
    dreaming: false,
    channel: {
      port,
      self: { [channel]: [`own-bot-${channel}`] },
      sendTimeoutMs: options?.sendTimeoutMs ?? 25,
    },
  };
  bot = new BotCollaboration(host.server, host.ledger, botOptions);
  let pushRouteId = '';
  if (options?.enablePushOnStart !== false) {
    pushRouteId = await bot.enablePushRoute(DIRECT, channel, ownerTarget, OWNER);
  }

  let seq = 0;
  const rows = () => Object.values(bot.snapshot().channel?.deliveries ?? {});

  async function waitTaskComplete(turnId: string, body: string, emitDraft?: string): Promise<void> {
    await bot.drain();
    const intent = bot.core.intent(turnId)!;
    expect(intent).toBeDefined();
    const taskId = intent.taskId;
    const session = await adapter.waitForSession(taskId);
    const events = host.server.events.subscribe()[Symbol.asyncIterator]();
    try {
      if (emitDraft !== undefined) {
        session.emit({ type: 'progress', text: emitDraft });
        await new Promise(resolve => setTimeout(resolve, 40));
        await bot.drain();
        // R4: draft frames must NEVER trigger an IM delivery before final message acceptance.
        expect(rows().filter(row => row.state === 'accepted' || row.state === 'sending')).toHaveLength(0);
      }
      void session.finish({}, true, body);
      for (;;) {
        const next = await events.next();
        if (next.done) throw new Error('Server event stream ended before task terminal');
        const event = next.value;
        if (event.kind === 'task.state' && event.taskId === taskId && event.state === 'Complete') break;
      }
    } finally {
      await events.return?.();
    }
    await bot.drain();
  }

  async function receiveAndFinish(message: InboundMessage, body = 'Final notification'): Promise<string> {
    const received = await bot.receive(message);
    if (!received.id) throw new Error(`Expected admitted inbound, got ${received.kind}`);
    await waitTaskComplete(received.id, body);
    return received.id;
  }

  return {
    get bot() { return bot; },
    host,
    get pushRouteId() { return pushRouteId; },
    now: () => now,
    async publish() {
      const id = `msg-${++seq}`;
      // Push-route delivery: inbound carries no reply route, so the Host uses the owner's push route.
      await receiveAndFinish({
        channel,
        platformMessageId: id,
        conversation: DIRECT,
        sender: OWNER,
        text: `Trigger ${id}`,
      }, `Final answer ${id}`);
    },
    async emitDraftAndFinish(body: string, draftText: string) {
      const id = `draft-${++seq}`;
      const received = await bot.receive({
        channel,
        platformMessageId: id,
        conversation: DIRECT,
        sender: OWNER,
        text: `Draft trigger ${id}`,
      });
      await waitTaskComplete(received.id!, body, draftText);
    },
    receiveAndFinish,
    async enablePush(target: string, principal = OWNER) {
      pushRouteId = await bot.enablePushRoute(DIRECT, channel, target, principal);
      return pushRouteId;
    },
    async revokePush(routeId = pushRouteId, principal = OWNER) {
      await bot.revokePushRoute(routeId, principal);
    },
    async drain() { await bot.drain(); },
    async advance(ms: number) { now += ms; await bot.drain(); },
    deliveries: rows,
    async reopen() {
      await bot.close();
      reopened?.close();
      reopened = new HostLedger(join(host.root, 'host.sqlite'), host.ledger.tenant, botLedgerOptions);
      bot = new BotCollaboration(host.server, reopened, botOptions);
      await bot.recover();
    },
    async close() {
      await bot.close();
      reopened?.close();
      await host.close();
    },
  };
}

/** Wraps a `channelContract` scripted transport behind the real Feishu Stage A `lark-cli` push adapter. */
function feishuAdapterOverTransport(transport: ChannelPort, recordedKeys: string[]): ChannelPort {
  return createFeishuPushPort(async (input, signal): Promise<CliResult> => {
    expect(input.userId).toBe('ou_owner');
    expect(input.idempotencyKey.length).toBeLessThanOrEqual(50);
    recordedKeys.push(input.idempotencyKey);
    const outcome = await transport.send({
      deliveryId: input.idempotencyKey,
      route: {
        kind: 'push',
        id: 'feishu-push',
        conversation: DIRECT,
        channel: 'feishu',
        target: input.userId,
        optedInBy: 'owner',
        optedInAt: 0,
      },
      body: input.text,
    }, signal);
    if (outcome.result === 'accepted') {
      return { ok: true, stdout: JSON.stringify({ ok: true, data: { message_id: outcome.platformMessageId } }), stderr: '' };
    }
    return {
      ok: false,
      stdout: '',
      stderr: JSON.stringify({
        ok: false,
        error: {
          code: outcome.code,
          http_status: outcome.retryable ? 429 : 403,
          ...(outcome.retryAfterMs === undefined ? {} : { retry_after: outcome.retryAfterMs / 1_000 }),
        },
      }),
    };
  }, transport.readback === undefined ? undefined : {
    readback: deliveryId => transport.readback!(deliveryId),
  });
}

/** Wraps a `channelContract` scripted transport behind the real DingTalk Stage A `oToMessages/batchSend` HTTP adapter. */
function dingtalkAdapterOverTransport(
  transport: ChannelPort,
  recordedPayloads: Array<{ readonly robotCode: string; readonly userIds: string[]; readonly msgKey: string; readonly msgParam: string }>,
): ChannelPort {
  const fakeFetch: typeof globalThis.fetch = async (url, init) => {
    const pathname = new URL(typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url).pathname;
    if (pathname === '/v1.0/oauth2/accessToken') {
      return new Response(JSON.stringify({ accessToken: 'dt-token-1', expireIn: 7_200 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (pathname === '/v1.0/robot/oToMessages/batchSend') {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-acs-dingtalk-access-token')).toBe('dt-token-1');
      const body = JSON.parse(String(init?.body)) as {
        robotCode: string;
        userIds: string[];
        msgKey: string;
        msgParam: string;
      };
      recordedPayloads.push(body);
      const parsedParam = JSON.parse(body.msgParam) as { content: string };
      const outcome = await transport.send({
        deliveryId: `${body.robotCode}:${body.userIds[0]}:${parsedParam.content}`,
        route: {
          kind: 'push',
          id: 'dingtalk-push',
          conversation: DIRECT,
          channel: 'dingtalk_robot',
          target: body.userIds[0]!,
          optedInBy: 'owner',
          optedInAt: 0,
        },
        body: parsedParam.content,
      }, init?.signal ?? new AbortController().signal);
      if (outcome.result === 'accepted') {
        return new Response(JSON.stringify({ processQueryKey: outcome.platformMessageId }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: outcome.code, message: outcome.code }), {
        status: outcome.retryable ? 429 : 403,
        headers: {
          'Content-Type': 'application/json',
          ...(outcome.retryAfterMs === undefined ? {} : { 'Retry-After': String(outcome.retryAfterMs / 1_000) }),
        },
      });
    }
    throw new Error(`Unexpected DingTalk HTTP path ${pathname}`);
  };

  const client = new DingtalkRobotClient({ fetch: fakeFetch });
  return createDingtalkRobotPushPort(
    client,
    async () => ({ clientId: 'ding-app-1', clientSecret: 'ding-secret-1' }),
    transport.readback === undefined ? undefined : {
      readback: deliveryId => transport.readback!(deliveryId),
    },
  );
}

/** Minimal scripted WebSocket matching `StreamWebSocketLike` for the real `WecomLiveSocket` adapter. */
class ScriptedWecomSocket implements StreamWebSocketLike {
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
  closed = false;
  constructor(private readonly onSend: (frame: Record<string, unknown>, socket: ScriptedWecomSocket) => void) {}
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
    this.onSend(JSON.parse(data) as Record<string, unknown>, this);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', {});
  }
}

/** Wraps a `channelContract` scripted transport behind the real WeCom Stage A `aibot_send_msg` WebSocket adapter. */
function wecomAdapterOverTransport(
  transport: ChannelPort,
  recordedPayloads: Array<{ readonly chatid: string; readonly chat_type: number; readonly msgtype: string; readonly markdown: { readonly content: string } }>,
  options?: { readonly now?: () => number; readonly maxPerMin?: number },
): ChannelPort {
  const client = new WecomRobotClient();
  const rateLimiter = new WecomConversationRateLimiter({
    ...(options?.now === undefined ? {} : { now: options.now }),
    ...(options?.maxPerMin === undefined ? {} : { maxPerWindow: options.maxPerMin }),
  });

  return createWecomRobotPushPort(
    {
      isUsedElsewhere: () => false,
      sendFrameAndWaitAck: async (chatId, content, signal) => {
        const ws = new ScriptedWecomSocket((frame, socket) => {
          const reqId = (frame.headers as { req_id?: string } | undefined)?.req_id ?? '';
          if (frame.cmd === WECOM_WS_CMD.SUBSCRIBE) {
            queueMicrotask(() => socket.emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }) }));
            return;
          }
          if (frame.cmd === WECOM_WS_CMD.SEND_MSG) {
            const body = frame.body as {
              chatid: string;
              chat_type: number;
              msgtype: string;
              markdown: { content: string };
            };
            recordedPayloads.push(body);
            void transport.send({
              deliveryId: reqId,
              route: {
                kind: 'push',
                id: 'wecom-push',
                conversation: DIRECT,
                channel: 'wecom_robot',
                target: body.chatid,
                optedInBy: 'owner',
                optedInAt: 0,
              },
              body: body.markdown.content,
            }, signal).then(
              outcome => {
                if (outcome.result === 'accepted') {
                  socket.emit('message', {
                    data: JSON.stringify({
                      headers: { req_id: reqId },
                      errcode: 0,
                      errmsg: 'ok',
                      body: { msgid: outcome.platformMessageId },
                    }),
                  });
                } else {
                  socket.emit('message', {
                    data: JSON.stringify({
                      headers: { req_id: reqId },
                      errcode: outcome.retryable ? (Number(outcome.code) || 429) : outcome.code,
                      errmsg: outcome.code,
                      ...(outcome.retryAfterMs === undefined ? {} : { retry_after_ms: outcome.retryAfterMs }),
                    }),
                  });
                }
              },
              () => {
                socket.close();
              },
            );
          }
        });
        const live = new WecomLiveSocket({
          socket: ws,
          client,
          creds: { botId: 'aib-1', secret: 'wecom-secret-1' },
          heartbeatIntervalMs: 0,
        });
        queueMicrotask(() => ws.emit('open'));
        try {
          await live.waitUntilReady(signal);
          return await live.sendMessage(chatId, content, signal);
        } finally {
          live.close();
        }
      },
    },
    rateLimiter,
    transport.readback === undefined ? undefined : {
      readback: deliveryId => transport.readback!(deliveryId),
    },
  );
}

// 1. Standard reusable `channelContract` suite for ALL THREE Stage A adapters (Feishu, DingTalk, WeCom).
channelContract('Feishu Stage A push adapter (lark-cli --idempotency-key)', async port => {
  const keys: string[] = [];
  const wrappedPort: ChannelPort = {
    send: async (input, signal) => {
      const result = await feishuAdapterOverTransport({
        send: async (_translated, innerSignal) => port.send(input, innerSignal),
        ...(port.readback === undefined ? {} : { readback: port.readback }),
      }, keys).send(input, signal);
      expect(keys.at(-1)).toBe(feishuIdempotencyKey(input.deliveryId));
      return result;
    },
    ...(port.readback === undefined ? {} : { readback: port.readback }),
  };
  return openRealBotFixture('feishu', 'ou_owner', wrappedPort);
});

channelContract('DingTalk Stage A enterprise robot push adapter (oToMessages/batchSend)', async port => {
  const payloads: Array<{ readonly robotCode: string; readonly userIds: string[]; readonly msgKey: string; readonly msgParam: string }> = [];
  const wrappedPort: ChannelPort = {
    send: async (input, signal) => {
      const result = await dingtalkAdapterOverTransport({
        send: async (_translated, innerSignal) => port.send(input, innerSignal),
        ...(port.readback === undefined ? {} : { readback: port.readback }),
      }, payloads).send(input, signal);
      expect(payloads.at(-1)).toMatchObject({
        robotCode: 'ding-app-1',
        userIds: ['staff-owner-1'],
        msgKey: 'sampleText',
      });
      return result;
    },
    ...(port.readback === undefined ? {} : { readback: port.readback }),
  };
  return openRealBotFixture('dingtalk_robot', 'staff-owner-1', wrappedPort);
});

channelContract('WeCom Stage A intelligent robot push adapter (aibot_send_msg)', async port => {
  const payloads: Array<{ readonly chatid: string; readonly chat_type: number; readonly msgtype: string; readonly markdown: { readonly content: string } }> = [];
  const wrappedPort: ChannelPort = {
    send: async (input, signal) => {
      const result = await wecomAdapterOverTransport({
        send: async (_translated, innerSignal) => port.send(input, innerSignal),
        ...(port.readback === undefined ? {} : { readback: port.readback }),
      }, payloads).send(input, signal);
      expect(payloads.at(-1)).toMatchObject({
        chatid: 'wecom-owner-1',
        chat_type: 1,
        msgtype: 'markdown',
      });
      return result;
    },
    ...(port.readback === undefined ? {} : { readback: port.readback }),
  };
  return openRealBotFixture('wecom_robot', 'wecom-owner-1', wrappedPort);
});

// 2. Platform-specific R1–R7 contract suites for Feishu, DingTalk, and WeCom.
describe('Stage A IM robot platform contract verification (R1–R7, #3223)', () => {
  let fixture: RealPushFixture | undefined;
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('Feishu: reuses one deterministic <=50-char --idempotency-key across retries, distinguishes equal bodies, and treats code 2200 as unknown', async () => {
    const keys: string[] = [];
    let attempt = 0;
    const port = createFeishuPushPort(async input => {
      keys.push(input.idempotencyKey);
      attempt += 1;
      if (attempt === 1) {
        return { ok: false, stdout: '', stderr: JSON.stringify({ ok: false, error: { code: '99991400', http_status: 429, retry_after: 1 } }) };
      }
      if (attempt === 2 || attempt === 3) {
        return { ok: true, stdout: JSON.stringify({ ok: true, data: { message_id: `om_${attempt}` } }), stderr: '' };
      }
      // Fourth call: Feishu code 2200 (internal error) must settle as `unknown` and never auto-retry.
      return { ok: false, stdout: '', stderr: JSON.stringify({ ok: false, error: { code: 2200, message: 'internal error' } }) };
    });
    fixture = await openRealBotFixture('feishu', 'ou_owner', port);

    // Logical delivery #1 retries once on 429 and reuses the EXACT same idempotency key.
    await fixture.receiveAndFinish({ channel: 'feishu', platformMessageId: 'f1', conversation: DIRECT, sender: OWNER, text: 'one' }, 'Identical body');
    expect(fixture.deliveries()[0]).toMatchObject({ state: 'pending', attempts: 1 });
    await fixture.advance(1_000);
    expect(fixture.deliveries()[0]).toMatchObject({ state: 'accepted', attempts: 2, platformMessageId: 'om_2' });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]!.length).toBeLessThanOrEqual(50);

    // Logical delivery #2 has identical text body but must get a DISTINCT idempotency key (lesson from Hermes afd6af7).
    await fixture.receiveAndFinish({ channel: 'feishu', platformMessageId: 'f2', conversation: DIRECT, sender: OWNER, text: 'two' }, 'Identical body');
    expect(keys).toHaveLength(3);
    expect(keys[2]).not.toBe(keys[0]);

    // Logical delivery #3 hits Feishu code 2200 -> settles `unknown` and NEVER auto-retries.
    await fixture.receiveAndFinish({ channel: 'feishu', platformMessageId: 'f3', conversation: DIRECT, sender: OWNER, text: 'three' }, 'Third body');
    expect(fixture.deliveries()[2]).toMatchObject({ state: 'unknown', attempts: 1, code: 'send_failed' });
    await fixture.advance(120_000);
    expect(keys).toHaveLength(4);
  });

  it('DingTalk: maps batchSend invalidStaffIdList, flowControlledStaffIdList, and HTTP 500/missing processQueryKey per R3', async () => {
    let call = 0;
    const fakeFetch: typeof globalThis.fetch = async url => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/v1.0/oauth2/accessToken') {
        return new Response(JSON.stringify({ accessToken: 'tok-1', expireIn: 7_200 }), { status: 200 });
      }
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({ processQueryKey: 'pqk-fc', flowControlledStaffIdList: ['staff-owner-1'] }), { status: 200 });
      }
      if (call === 2) {
        return new Response(JSON.stringify({ processQueryKey: 'pqk-ok' }), { status: 200 });
      }
      if (call === 3) {
        return new Response(JSON.stringify({ invalidStaffIdList: ['staff-owner-1'] }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'upstream error' }), { status: 500 });
    };
    const port = createDingtalkRobotPushPort(
      new DingtalkRobotClient({ fetch: fakeFetch }),
      async () => ({ clientId: 'ding-app-1', clientSecret: 'ding-secret-1' }),
    );
    fixture = await openRealBotFixture('dingtalk_robot', 'staff-owner-1', port);

    // 1. Flow-controlled staffId retries once and succeeds.
    await fixture.receiveAndFinish({ channel: 'dingtalk_robot', platformMessageId: 'd1', conversation: DIRECT, sender: OWNER, text: '1' }, 'First');
    expect(fixture.deliveries()[0]).toMatchObject({ state: 'pending', attempts: 1, code: 'flow_controlled' });
    await fixture.advance(1_000);
    expect(fixture.deliveries()[0]).toMatchObject({ state: 'accepted', attempts: 2, platformMessageId: 'pqk-ok' });

    // 2. Invalid staffId is a non-retryable rejection.
    await fixture.receiveAndFinish({ channel: 'dingtalk_robot', platformMessageId: 'd2', conversation: DIRECT, sender: OWNER, text: '2' }, 'Second');
    expect(fixture.deliveries()[1]).toMatchObject({ state: 'rejected', attempts: 1, code: 'invalid_staff_id' });

    // 3. HTTP 500 (no idempotency key) leaves `unknown` and NEVER auto-retries.
    await fixture.receiveAndFinish({ channel: 'dingtalk_robot', platformMessageId: 'd3', conversation: DIRECT, sender: OWNER, text: '3' }, 'Third');
    expect(fixture.deliveries()[2]).toMatchObject({ state: 'unknown', attempts: 1, code: 'send_failed' });
    await fixture.advance(120_000);
    expect(call).toBe(4);
  });

  it('WeCom: enforces 30 msg/min per-conversation rate limit, bodyless ping, and timeout/5xx -> unknown without auto-resend', async () => {
    let now = 1_700_000_000_000;
    const rateLimiter = new WecomConversationRateLimiter({ now: () => now });
    // 30 sends inside 1 minute succeed; the 31st returns retryable rate_limited with exact retryAfterMs.
    for (let i = 0; i < 30; i += 1) {
      expect(rateLimiter.tryConsume('wecom-owner-1')).toEqual({ allowed: true });
    }
    const capped = rateLimiter.tryConsume('wecom-owner-1');
    expect(capped).toEqual({ allowed: false, retryAfterMs: 60_000 });
    // A separate conversation has its own independent 30/min bucket.
    expect(rateLimiter.tryConsume('wecom-other')).toEqual({ allowed: true });
    // After 60s window expires, original conversation opens again.
    now += 60_001;
    expect(rateLimiter.tryConsume('wecom-owner-1')).toEqual({ allowed: true });

    // Verify bodyless ping frame has strictly NO `body` key.
    const ping = new WecomRobotClient().buildPingFrame().frame;
    expect(ping).toMatchObject({ cmd: 'ping', headers: { req_id: expect.stringMatching(/^ping_/) } });
    expect('body' in ping).toBe(false);

    // End-to-end BotCollaboration check: rate-limited send retries after Retry-After; server 500 settles `unknown` and never auto-resends.
    let wireCalls = 0;
    const payloads: Array<{ readonly chatid: string; readonly chat_type: number; readonly msgtype: string; readonly markdown: { readonly content: string } }> = [];
    const basePort = wecomAdapterOverTransport({
      send: async () => {
        wireCalls += 1;
        if (wireCalls === 1) return { result: 'rejected', code: '45009', retryable: true, retryAfterMs: 5_000 };
        if (wireCalls === 2) return { result: 'accepted', platformMessageId: 'wc-msg-1' };
        throw new Error('WeCom gateway 500');
      },
    }, payloads);
    fixture = await openRealBotFixture('wecom_robot', 'wecom-owner-1', basePort);

    await fixture.receiveAndFinish({ channel: 'wecom_robot', platformMessageId: 'w1', conversation: DIRECT, sender: OWNER, text: '1' }, 'First WeCom');
    expect(fixture.deliveries()[0]).toMatchObject({ state: 'pending', attempts: 1, code: '45009' });
    await fixture.advance(5_000);
    expect(fixture.deliveries()[0]).toMatchObject({ state: 'accepted', attempts: 2, platformMessageId: 'wc-msg-1' });
    expect(payloads[0]).toEqual({
      chatid: 'wecom-owner-1',
      chat_type: 1,
      msgtype: 'markdown',
      markdown: { content: 'First WeCom' },
    });

    await fixture.receiveAndFinish({ channel: 'wecom_robot', platformMessageId: 'w2', conversation: DIRECT, sender: OWNER, text: '2' }, 'Second WeCom');
    expect(fixture.deliveries()[1]).toMatchObject({ state: 'unknown', attempts: 1, code: 'send_failed' });
    await fixture.advance(120_000);
    expect(wireCalls).toBe(3);
  });

  it.each([
    { channel: 'feishu' as const, target: 'ou_owner' },
    { channel: 'dingtalk_robot' as const, target: 'staff-owner-1' },
    { channel: 'wecom_robot' as const, target: 'wecom-owner-1' },
  ])('$channel: enforces R1–R6 (push opt-in/revoke, final-only, owner checks, echo reconciliation, group & bot audit-only)', async ({ channel, target }) => {
    const sentBodies: string[] = [];
    let failNext = false;
    const baseTransport: ChannelPort = {
      send: async input => {
        sentBodies.push(input.body);
        if (failNext) {
          failNext = false;
          throw new Error('dropped receipt');
        }
        return { result: 'accepted', platformMessageId: `pm-${sentBodies.length}` };
      },
    };
    const port = channel === 'feishu'
      ? feishuAdapterOverTransport(baseTransport, [])
      : channel === 'dingtalk_robot'
        ? dingtalkAdapterOverTransport(baseTransport, [])
        : wecomAdapterOverTransport(baseTransport, []);
    fixture = await openRealBotFixture(channel, target, port, { enablePushOnStart: false });

    // R1: Push is OFF by default — final output produces `no_push_route` audit and ZERO platform sends.
    await fixture.receiveAndFinish({ channel, platformMessageId: 'no-route-1', conversation: DIRECT, sender: OWNER, text: 'hello' }, 'No route answer');
    expect(sentBodies).toEqual([]);
    expect(fixture.bot.snapshot().audit).toContainEqual(expect.stringContaining('Delivery no_push_route:'));

    // R2: Non-owner human cannot enable push route or start 1:1 work; unverified sender rejected.
    await expect(fixture.enablePush(target, OUTSIDER)).rejects.toThrow();
    expect(await fixture.bot.receive({ channel, platformMessageId: 'outsider-1', conversation: DIRECT, sender: OUTSIDER, text: 'hi' }))
      .toEqual({ kind: 'not_owner' });
    expect(await fixture.bot.receive({ channel, platformMessageId: 'unverified-1', conversation: DIRECT, sender: undefined, text: 'hi' }))
      .toEqual({ kind: 'unverified_sender' });

    // R5 & R6: Group messages and bot messages are audit-only (zero Turn, zero sends).
    expect(await fixture.bot.receive({ channel, platformMessageId: 'grp-1', conversation: { kind: 'group', id: 'g1' }, sender: OWNER, text: 'group' }))
      .toEqual({ kind: 'group_unsupported' });
    expect(await fixture.bot.receive({ channel, platformMessageId: 'bot-1', conversation: DIRECT, sender: { id: 'other-bot', kind: 'bot' }, text: 'ping' }))
      .toEqual({ kind: 'bot_audit' });

    // R1 + R4: Owner enables push route -> drafts NEVER sent while streaming; ONLY the single final accepted message is delivered.
    const routeId = await fixture.enablePush(target, OWNER);
    await fixture.emitDraftAndFinish('Final content only', 'Draft prefix: ');
    expect(sentBodies).toEqual(['Draft prefix: Final content only']);
    expect(fixture.deliveries()).toHaveLength(1);
    expect(fixture.deliveries()[0]).toMatchObject({ state: 'accepted', body: 'Draft prefix: Final content only' });

    // R5: Exact self-bot echo reconciles an `unknown` delivery; spoofed echoes are ignored.
    failNext = true;
    await fixture.receiveAndFinish({ channel, platformMessageId: 'echo-src', conversation: DIRECT, sender: OWNER, text: 'echo' }, 'May arrive');
    const unknownRow = fixture.deliveries()[1]!;
    expect(unknownRow.state).toBe('unknown');
    expect(await fixture.bot.receive({
      channel, platformMessageId: 'spoof-echo', conversation: DIRECT, sender: { id: 'other-bot', kind: 'bot' }, text: 'May arrive', deliveryId: unknownRow.id,
    })).toEqual({ kind: 'bot_audit' });
    expect(fixture.deliveries()[1]!.state).toBe('unknown');
    expect(await fixture.bot.receive({
      channel, platformMessageId: 'real-echo', conversation: DIRECT, sender: { id: `own-bot-${channel}`, kind: 'bot' }, text: '', deliveryId: unknownRow.id,
    })).toMatchObject({ kind: 'echo' });
    expect(fixture.deliveries()[1]).toMatchObject({ state: 'accepted', platformMessageId: 'real-echo' });

    // R1: Revoking push route stops all subsequent sends completely.
    await fixture.revokePush(routeId, OWNER);
    const sendsBefore = sentBodies.length;
    await fixture.receiveAndFinish({ channel, platformMessageId: 'after-revoke', conversation: DIRECT, sender: OWNER, text: 'again' }, 'After revoke');
    expect(sentBodies).toHaveLength(sendsBefore);
  });
});
