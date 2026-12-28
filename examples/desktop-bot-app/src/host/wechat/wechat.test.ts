import { InMemorySecretStore } from '@byok-sdk/platform';
import { afterEach, describe, expect, it } from 'vitest';
import type { WechatAuth } from '../../bridge/domains/wechat.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { HostStore } from '../store/store.ts';
import { createWechatDomain } from './domain.ts';
import { WECHAT_SECRET_NAME, WechatService } from './service.ts';

interface RecordedRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly signal: AbortSignal | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function abortPromise(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeFetch(
  handler: (request: RecordedRequest) => Promise<Response> | Response,
): { readonly fetch: typeof globalThis.fetch; readonly requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const record: RecordedRequest = { url, method, headers, body, signal: init?.signal ?? undefined };
    requests.push(record);
    return handler(record);
  };
  return { fetch: fakeFetch, requests };
}

function assertWechatUinHeader(headers: Headers): void {
  const encoded = headers.get('X-WECHAT-UIN');
  expect(encoded).toBeTruthy();
  const decoded = Buffer.from(encoded!, 'base64').toString('utf8');
  expect(decoded).toMatch(/^\d+$/);
  const value = Number(decoded);
  expect(Number.isInteger(value) && value >= 0 && value <= 0xffffffff).toBe(true);
}

describe('WeChat iLink connector', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('runs QR → scanned → confirmed, waiting_hello → connected on owner hello, sends with stored context_token, and clears on disconnect', async () => {
    const store = HostStore.open(':memory:', () => 1_700_000_000_000);
    const secrets = new InMemorySecretStore<string>();
    const authEvents: WechatAuth[] = [];
    let changes = 0;

    const qrStatuses = [
      { status: 'wait' },
      { status: 'scaned' },
      { status: 'scaned' },
      { status: 'confirmed', bot_token: 'bot-tok-1', ilink_bot_id: 'bot-id-1', ilink_user_id: 'owner-u-1' },
    ];
    let pollStep = 0;
    const releaseFirstUpdate = deferred<void>();
    const firstPollStarted = deferred<void>();
    const releaseOwnerUpdate = deferred<void>();
    const ownerPollDone = deferred<void>();
    const idlePollStarted = deferred<void>();

    const { fetch: fakeFetch, requests } = createFakeFetch(async req => {
      switch (req.url.pathname) {
        case '/ilink/bot/get_bot_qrcode':
          expect(req.method).toBe('GET');
          expect(req.url.searchParams.get('bot_type')).toBe('3');
          return jsonResponse({ qrcode: 'qr-key-1', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/qr-1' });
        case '/ilink/bot/get_qrcode_status':
          expect(req.method).toBe('GET');
          expect(req.url.searchParams.get('qrcode')).toBe('qr-key-1');
          expect(req.headers.get('iLink-App-ClientVersion')).toBe('1');
          return jsonResponse(qrStatuses.shift() ?? { status: 'wait' });
        case '/ilink/bot/getupdates': {
          expect(req.method).toBe('POST');
          expect(req.headers.get('Content-Type')).toBe('application/json');
          expect(req.headers.get('AuthorizationType')).toBe('ilink_bot_token');
          expect(req.headers.get('Authorization')).toBe('Bearer bot-tok-1');
          assertWechatUinHeader(req.headers);
          pollStep += 1;
          if (pollStep === 1) {
            firstPollStarted.resolve();
            await releaseFirstUpdate.promise;
            return jsonResponse({
              get_updates_buf: 'cursor-1',
              msgs: [{ from_user_id: 'someone-else', context_token: 'wrong-ctx', item_list: [{ type: 1 }] }],
            });
          }
          if (pollStep === 2) {
            await releaseOwnerUpdate.promise;
            ownerPollDone.resolve();
            return jsonResponse({
              get_updates_buf: 'cursor-2',
              msgs: [
                { from_user_id: 'owner-u-1', context_token: 'ctx-older', item_list: [{ type: 1 }] },
                { from_user_id: 'owner-u-1', context_token: 'ctx-newest', item_list: [{ type: 1 }] },
              ],
            });
          }
          idlePollStarted.resolve();
          return abortPromise(req.signal);
        }
        case '/ilink/bot/sendmessage':
          expect(req.method).toBe('POST');
          expect(req.headers.get('Content-Type')).toBe('application/json');
          expect(req.headers.get('AuthorizationType')).toBe('ilink_bot_token');
          expect(req.headers.get('Authorization')).toBe('Bearer bot-tok-1');
          assertWechatUinHeader(req.headers);
          return jsonResponse({ ret: 0 });
        default:
          throw new Error(`Unexpected path ${req.url.pathname}`);
      }
    });

    const succeeded = deferred<void>();
    const service = new WechatService({
      store,
      secrets,
      fetch: fakeFetch,
      onAuth: event => {
        authEvents.push(event);
        if (event.state === 'succeeded') succeeded.resolve();
      },
      changed: () => { changes += 1; },
      backoffInitialMs: 5,
      backoffMaxMs: 20,
    });
    const domain = createWechatDomain(service);
    cleanups.push(async () => {
      await domain.close?.();
      store.close();
    });

    expect(await domain.handlers['wechat.view'](undefined)).toEqual({ state: 'none' });
    await expect(domain.handlers['wechat.sendToSelf']({ text: 'ping' })).rejects.toMatchObject({
      code: 'wechat_not_connected',
    });
    expect(() => domain.handlers['wechat.sendToSelf']({ text: '   ' })).toThrow(BridgeError);

    expect(await domain.handlers['wechat.connect'](undefined)).toEqual({ state: 'signing_in' });
    await succeeded.promise;

    expect(authEvents).toEqual([
      { state: 'challenge', qrUrl: 'https://liteapp.weixin.qq.com/q/qr-1' },
      { state: 'scanned' },
      { state: 'succeeded' },
    ]);
    expect(await domain.handlers['wechat.view'](undefined)).toEqual({ state: 'waiting_hello' });
    expect(await secrets.get(WECHAT_SECRET_NAME)).toBe(JSON.stringify({
      botToken: 'bot-tok-1',
      ilinkUserId: 'owner-u-1',
      ilinkBotId: 'bot-id-1',
    }));
    expect(store.wechatAccount()).toEqual({ contextToken: null, cursor: null, helloAt: null, expired: false });

    // Sending before the owner messages the bot fails with wechat_waiting_hello.
    await expect(domain.handlers['wechat.sendToSelf']({ text: 'Needs approval' })).rejects.toMatchObject({
      code: 'wechat_waiting_hello',
    });

    // Non-owner messages advance cursor only, never context_token.
    await firstPollStarted.promise;
    releaseFirstUpdate.resolve();
    await viWaitFor(() => expect(store.wechatAccount()?.cursor).toBe('cursor-1'));
    expect(await domain.handlers['wechat.view'](undefined)).toEqual({ state: 'waiting_hello' });

    // Owner message transitions waiting_hello -> connected with the newest context_token.
    const changesBeforeHello = changes;
    releaseOwnerUpdate.resolve();
    await ownerPollDone.promise;
    await idlePollStarted.promise;

    expect(await domain.handlers['wechat.view'](undefined)).toEqual({ state: 'connected' });
    expect(changes).toBeGreaterThan(changesBeforeHello);
    expect(store.wechatAccount()).toEqual({
      contextToken: 'ctx-newest',
      cursor: 'cursor-2',
      helloAt: 1_700_000_000_000,
      expired: false,
    });
    const updateBodies = requests.filter(r => r.url.pathname === '/ilink/bot/getupdates').map(r => r.body);
    expect(updateBodies[0]).toEqual({ get_updates_buf: '', base_info: { channel_version: '1.0.3' } });
    expect(updateBodies[1]).toEqual({ get_updates_buf: 'cursor-1', base_info: { channel_version: '1.0.3' } });
    expect(updateBodies[2]).toEqual({ get_updates_buf: 'cursor-2', base_info: { channel_version: '1.0.3' } });

    // Send carries stored context_token, to_user_id, message_type 2, message_state 2, and text item.
    expect(await domain.handlers['wechat.sendToSelf']({ text: 'Bot needs your input' })).toBeNull();
    const sendReq = requests.find(r => r.url.pathname === '/ilink/bot/sendmessage');
    expect(sendReq?.body).toMatchObject({
      msg: {
        from_user_id: '',
        to_user_id: 'owner-u-1',
        message_type: 2,
        message_state: 2,
        context_token: 'ctx-newest',
        item_list: [{ type: 1, text_item: { text: 'Bot needs your input' } }],
      },
      base_info: { channel_version: '1.0.3' },
    });
    const clientId = ((sendReq?.body as { msg: { client_id: unknown } }).msg).client_id;
    expect(typeof clientId).toBe('string');
    expect((clientId as string).length).toBeGreaterThan(0);

    // Disconnect clears both store and secret and stops the poll loop.
    const pollsBeforeDisconnect = requests.filter(r => r.url.pathname === '/ilink/bot/getupdates').length;
    expect(await domain.handlers['wechat.disconnect'](undefined)).toEqual({ state: 'none' });
    expect(store.wechatAccount()).toBeUndefined();
    expect(await secrets.get(WECHAT_SECRET_NAME)).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requests.filter(r => r.url.pathname === '/ilink/bot/getupdates').length).toBe(pollsBeforeDisconnect);
  });

  it('refreshes QR once on expiry then fails with sign_in_expired, and cancel stops login without emitting failed', async () => {
    const store = HostStore.open(':memory:');
    const secrets = new InMemorySecretStore<string>();
    const authEvents: WechatAuth[] = [];
    let qrCount = 0;
    const failed = deferred<void>();

    const { fetch: fakeFetch } = createFakeFetch(async req => {
      if (req.url.pathname === '/ilink/bot/get_bot_qrcode') {
        qrCount += 1;
        return jsonResponse({ qrcode: `qr-${qrCount}`, qrcode_img_content: `https://liteapp.weixin.qq.com/q/${qrCount}` });
      }
      if (req.url.pathname === '/ilink/bot/get_qrcode_status') {
        if (qrCount <= 2) return jsonResponse({ status: 'expired' });
        return abortPromise(req.signal);
      }
      throw new Error(`Unexpected path ${req.url.pathname}`);
    });

    const service = new WechatService({
      store,
      secrets,
      fetch: fakeFetch,
      onAuth: event => {
        authEvents.push(event);
        if (event.state === 'failed') failed.resolve();
      },
      changed: () => {},
    });
    cleanups.push(async () => {
      await service.close();
      store.close();
    });

    expect(service.connect()).toEqual({ state: 'signing_in' });
    await failed.promise;
    expect(authEvents).toEqual([
      { state: 'challenge', qrUrl: 'https://liteapp.weixin.qq.com/q/1' },
      { state: 'challenge', qrUrl: 'https://liteapp.weixin.qq.com/q/2' },
      { state: 'failed', code: 'sign_in_expired' },
    ]);
    expect(service.view()).toEqual({ state: 'none' });

    // Starting again and cancelling aborts cleanly without pushing a failed auth event.
    authEvents.length = 0;
    const challengeSeen = deferred<void>();
    const service2 = new WechatService({
      store,
      secrets,
      fetch: fakeFetch,
      onAuth: event => {
        authEvents.push(event);
        if (event.state === 'challenge') challengeSeen.resolve();
      },
      changed: () => {},
    });
    cleanups.push(() => service2.close());

    expect(service2.connect()).toEqual({ state: 'signing_in' });
    await challengeSeen.promise;
    expect(service2.view()).toEqual({
      state: 'signing_in',
      auth: { state: 'challenge', qrUrl: 'https://liteapp.weixin.qq.com/q/3' },
    });
    expect(await service2.cancel()).toEqual({ state: 'none' });
    expect(authEvents).toEqual([{ state: 'challenge', qrUrl: 'https://liteapp.weixin.qq.com/q/3' }]);
  });

  it('transitions to expired and stops polling on HTTP 401 after transient backoff', async () => {
    const store = HostStore.open(':memory:');
    const secrets = new InMemorySecretStore<string>();
    await secrets.set(WECHAT_SECRET_NAME, JSON.stringify({
      botToken: 'tok-expiring',
      ilinkUserId: 'owner-2',
      ilinkBotId: 'bot-2',
    }));
    store.setWechatAccount();
    store.updateWechatPoll({ contextToken: 'ctx-1', cursor: 'buf-1' });

    let pollCount = 0;
    const expiredChanged = deferred<void>();
    const { fetch: fakeFetch } = createFakeFetch(async req => {
      expect(req.url.pathname).toBe('/ilink/bot/getupdates');
      pollCount += 1;
      if (pollCount === 1) return new Response('server error', { status: 500 });
      return new Response('unauthorized', { status: 401 });
    });

    const service = new WechatService({
      store,
      secrets,
      fetch: fakeFetch,
      onAuth: () => {},
      changed: () => {
        if (service.view().state === 'expired') expiredChanged.resolve();
      },
      backoffInitialMs: 5,
      backoffMaxMs: 20,
    });
    cleanups.push(async () => {
      await service.close();
      store.close();
    });

    await expiredChanged.promise;
    expect(service.view()).toEqual({ state: 'expired' });
    expect(store.wechatAccount()?.expired).toBe(true);
    await expect(service.sendToSelf('hello')).rejects.toMatchObject({ code: 'wechat_not_connected' });

    // Polling does not continue after transitioning to expired.
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(pollCount).toBe(2);
  });

  it('marks expired on token-invalid errcode during sendToSelf and never leaks secrets in errors', async () => {
    const store = HostStore.open(':memory:');
    const secrets = new InMemorySecretStore<string>();
    const secretToken = 'secret-bot-token-xyz';
    const userId = 'secret-owner-user-id';
    const messageText = 'sensitive one-line notification';
    await secrets.set(WECHAT_SECRET_NAME, JSON.stringify({
      botToken: secretToken,
      ilinkUserId: userId,
      ilinkBotId: 'bot-3',
    }));
    store.setWechatAccount();
    store.updateWechatPoll({ contextToken: 'ctx-3' });

    let sendAttempt = 0;
    const { fetch: fakeFetch } = createFakeFetch(async req => {
      if (req.url.pathname === '/ilink/bot/getupdates') return abortPromise(req.signal);
      if (req.url.pathname === '/ilink/bot/sendmessage') {
        sendAttempt += 1;
        if (sendAttempt === 1) return new Response(`${secretToken} ${userId} ${messageText}`, { status: 502 });
        return jsonResponse({ errcode: -14, errmsg: 'session expired' });
      }
      throw new Error(`Unexpected path ${req.url.pathname}`);
    });

    const service = new WechatService({
      store,
      secrets,
      fetch: fakeFetch,
      onAuth: () => {},
      changed: () => {},
    });
    cleanups.push(async () => {
      await service.close();
      store.close();
    });

    // Non-auth HTTP failure must never leak token, user id, or message text.
    let serverError: unknown;
    try {
      await service.sendToSelf(messageText);
    } catch (error) {
      serverError = error;
    }
    expect(serverError).toBeInstanceOf(Error);
    const message = (serverError as Error).message;
    expect(message).not.toContain(secretToken);
    expect(message).not.toContain(userId);
    expect(message).not.toContain(messageText);
    expect(service.view()).toEqual({ state: 'connected' });

    // Token-invalid errcode (-14) expires the connection and stops polling.
    await expect(service.sendToSelf(messageText)).rejects.toMatchObject({ code: 'wechat_not_connected' });
    expect(service.view()).toEqual({ state: 'expired' });
  });

  it('stops the active getupdates long-poll loop when close() is called', async () => {
    const store = HostStore.open(':memory:');
    const secrets = new InMemorySecretStore<string>();
    await secrets.set(WECHAT_SECRET_NAME, JSON.stringify({
      botToken: 'tok-close',
      ilinkUserId: 'owner-close',
      ilinkBotId: 'bot-close',
    }));
    store.setWechatAccount();
    store.updateWechatPoll({ cursor: 'saved-cursor' });

    const pollEntered = deferred<AbortSignal | undefined>();
    let pollCalls = 0;
    const { fetch: fakeFetch } = createFakeFetch(async req => {
      expect(req.url.pathname).toBe('/ilink/bot/getupdates');
      expect(req.body).toEqual({ get_updates_buf: 'saved-cursor', base_info: { channel_version: '1.0.3' } });
      pollCalls += 1;
      pollEntered.resolve(req.signal);
      return abortPromise(req.signal);
    });

    const service = new WechatService({
      store,
      secrets,
      fetch: fakeFetch,
      onAuth: () => {},
      changed: () => {},
    });
    cleanups.push(() => store.close());

    const signal = await pollEntered.promise;
    expect(signal?.aborted).toBe(false);
    await service.close();
    expect(signal?.aborted).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(pollCalls).toBe(1);
  });
});

async function viWaitFor(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}
