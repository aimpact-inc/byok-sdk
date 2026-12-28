import { setTimeout as sleep } from 'node:timers/promises';
import type { KeyStore } from '@byok-sdk/platform';
import type { WechatAuth, WechatView } from '../../bridge/domains/wechat.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostStore } from '../store/store.ts';
import { IlinkClient, IlinkTokenInvalidError } from './ilink.ts';

// `@byok-sdk/platform` forbids `.` in secret names (`SECRET_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,95}$/`).
export const WECHAT_SECRET_NAME = 'wechat-ilink';

const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const SEND_TIMEOUT_MS = 30_000;

interface WechatCredential {
  readonly botToken: string;
  readonly ilinkUserId: string;
  readonly ilinkBotId: string;
}

type WechatStore = Pick<
  HostStore,
  'wechatAccount' | 'setWechatAccount' | 'updateWechatPoll' | 'expireWechatAccount' | 'clearWechatAccount'
>;

export interface WechatServiceOptions {
  readonly store: WechatStore;
  readonly secrets: Pick<KeyStore<string>, 'read' | 'write' | 'delete'>;
  readonly credentialName?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly onAuth: (auth: WechatAuth) => void;
  readonly changed: () => void;
  readonly shutdownSignal?: AbortSignal;
  readonly backoffInitialMs?: number;
  readonly backoffMaxMs?: number;
}

export class WechatService {
  readonly #ilink: IlinkClient;
  readonly #credentialName: string;
  readonly #backoffInitialMs: number;
  readonly #backoffMaxMs: number;
  readonly #closingController = new AbortController();
  readonly #onShutdown: () => void;
  #login: { controller: AbortController; done: Promise<void> } | undefined;
  #auth: WechatAuth | undefined;
  #poll: { controller: AbortController; done: Promise<void> } | undefined;
  #writes: Promise<unknown> = Promise.resolve();
  #closing = false;

  constructor(private readonly options: WechatServiceOptions) {
    this.#ilink = new IlinkClient(options.fetch === undefined ? {} : { fetch: options.fetch });
    this.#credentialName = options.credentialName ?? WECHAT_SECRET_NAME;
    this.#backoffInitialMs = options.backoffInitialMs ?? BACKOFF_INITIAL_MS;
    this.#backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS;
    this.#onShutdown = () => {
      this.#closing = true;
      this.#closingController.abort();
    };
    if (options.shutdownSignal?.aborted) {
      this.#onShutdown();
    } else {
      options.shutdownSignal?.addEventListener('abort', this.#onShutdown, { once: true });
      this.#startPolling();
    }
  }

  view(): WechatView {
    if (this.#login) {
      return { state: 'signing_in', ...(this.#auth === undefined ? {} : { auth: this.#auth }) };
    }
    const account = this.options.store.wechatAccount();
    if (account === undefined) return { state: 'none' };
    if (account.expired) return { state: 'expired' };
    return { state: account.contextToken === null ? 'waiting_hello' : 'connected' };
  }

  connect(): WechatView {
    if (this.#closing) throw new BridgeError('invalid_params', 'wechat_closing');
    if (this.#login) return this.view();
    const account = this.options.store.wechatAccount();
    if (account !== undefined && !account.expired) return this.view();
    const controller = new AbortController();
    const signal = this.#signal(controller.signal);
    const login = { controller, done: Promise.resolve() };
    this.#login = login;
    this.#auth = undefined;
    login.done = this.#runLogin(controller, signal);
    this.#notifyChanged();
    return this.view();
  }

  async cancel(): Promise<WechatView> {
    this.#login?.controller.abort();
    await this.#login?.done;
    return this.view();
  }

  async disconnect(): Promise<WechatView> {
    if (this.#closing) throw new BridgeError('invalid_params', 'wechat_closing');
    this.#login?.controller.abort();
    await this.#login?.done;
    this.#poll?.controller.abort();
    await this.#poll?.done;
    return this.#exclusive(async () => {
      await this.options.secrets.delete(this.#credentialName);
      this.options.store.clearWechatAccount();
      this.#notifyChanged();
      return this.view();
    });
  }

  sendToSelf(text: string): Promise<null> {
    if (this.#closing) return Promise.reject(new BridgeError('invalid_params', 'wechat_closing'));
    return this.#exclusive(() => this.#sendToSelf(text));
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#closingController.abort();
    this.options.shutdownSignal?.removeEventListener('abort', this.#onShutdown);
    this.#login?.controller.abort();
    this.#poll?.controller.abort();
    await this.#login?.done;
    await this.#poll?.done;
    await this.#writes;
  }

  async #sendToSelf(text: string): Promise<null> {
    const account = this.options.store.wechatAccount();
    if (account === undefined || account.expired) {
      throw new BridgeError('wechat_not_connected', 'WeChat is not connected.');
    }
    if (account.contextToken === null) {
      throw new BridgeError('wechat_waiting_hello', 'Send one message to the WeChat bot first.');
    }
    const credential = await this.#readCredential();
    if (credential === undefined) {
      this.#expire();
      throw new BridgeError('wechat_not_connected', 'WeChat connection expired.');
    }
    const signal = this.#signal(AbortSignal.timeout(SEND_TIMEOUT_MS));
    try {
      await this.#ilink.sendMessage({
        botToken: credential.botToken,
        toUserId: credential.ilinkUserId,
        contextToken: account.contextToken,
        text,
      }, signal);
    } catch (error) {
      if (error instanceof IlinkTokenInvalidError) {
        this.#expire();
        throw new BridgeError('wechat_not_connected', 'WeChat connection expired.');
      }
      throw error;
    }
    return null;
  }

  async #runLogin(controller: AbortController, signal: AbortSignal): Promise<void> {
    let terminal: WechatAuth | undefined;
    let startPolling = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted();
        const qr = await this.#ilink.getBotQrcode(signal);
        signal.throwIfAborted();
        this.#setAuth(controller, { state: 'challenge', qrUrl: qr.qrUrl });
        let scanned = false;
        while (!signal.aborted) {
          const status = await this.#ilink.getQrcodeStatus(qr.qrcode, signal);
          signal.throwIfAborted();
          if (status.status === 'wait') continue;
          if (status.status === 'scaned') {
            if (!scanned) {
              scanned = true;
              this.#setAuth(controller, { state: 'scanned' });
            }
            continue;
          }
          if (status.status === 'expired') break;
          const credential: WechatCredential = {
            botToken: status.botToken,
            ilinkUserId: status.ilinkUserId,
            ilinkBotId: status.ilinkBotId,
          };
          const committed = await this.#exclusive(async () => {
            if (signal.aborted) return false;
            await this.options.secrets.write(this.#credentialName, JSON.stringify(credential));
            this.options.store.setWechatAccount();
            return true;
          });
          if (!committed) return;
          terminal = { state: 'succeeded' };
          startPolling = true;
          return;
        }
      }
      if (!signal.aborted) terminal = { state: 'failed', code: 'sign_in_expired' };
    } catch {
      if (!signal.aborted) terminal = { state: 'failed', code: 'sign_in_failed' };
    } finally {
      if (this.#login?.controller === controller) {
        this.#login = undefined;
        this.#auth = undefined;
      }
      if (startPolling) this.#startPolling();
      if (terminal !== undefined && !this.#closing) this.options.onAuth(terminal);
      this.#notifyChanged();
    }
  }

  #startPolling(): void {
    if (this.#poll || this.#closing) return;
    const account = this.options.store.wechatAccount();
    if (account === undefined || account.expired) return;
    const controller = new AbortController();
    const signal = this.#signal(controller.signal);
    const poll = { controller, done: Promise.resolve() };
    this.#poll = poll;
    poll.done = this.#pollLoop(controller, signal);
  }

  async #pollLoop(controller: AbortController, signal: AbortSignal): Promise<void> {
    let credential: WechatCredential | undefined;
    let backoffMs = this.#backoffInitialMs;
    try {
      while (!signal.aborted) {
        const account = this.options.store.wechatAccount();
        if (account === undefined || account.expired) break;
        try {
          credential ??= await this.#readCredential();
          if (signal.aborted) break;
          if (credential === undefined) {
            this.#expire();
            break;
          }
          const update = await this.#ilink.getUpdates(credential.botToken, account.cursor ?? '', signal);
          if (signal.aborted) break;
          backoffMs = this.#backoffInitialMs;
          const ownerId = credential.ilinkUserId;
          const latestContextToken = update.msgs
            .findLast(msg => msg.fromUserId === ownerId && msg.contextToken !== undefined)?.contextToken;
          const nextCursor = update.cursor !== account.cursor ? update.cursor : undefined;
          if (latestContextToken !== undefined) {
            const updated = this.options.store.updateWechatPoll({
              contextToken: latestContextToken,
              ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
            });
            if (updated && account.contextToken === null) this.#notifyChanged();
          } else if (nextCursor !== undefined) {
            this.options.store.updateWechatPoll({ cursor: nextCursor });
          }
        } catch (error) {
          if (signal.aborted) break;
          if (error instanceof IlinkTokenInvalidError) {
            this.#expire();
            break;
          }
          await sleep(backoffMs, undefined, { signal }).catch(() => {});
          backoffMs = Math.min(backoffMs * 2, this.#backoffMaxMs);
        }
      }
    } finally {
      if (this.#poll?.controller === controller) this.#poll = undefined;
    }
  }

  #expire(): void {
    const account = this.options.store.wechatAccount();
    if (account === undefined || account.expired) return;
    this.options.store.expireWechatAccount();
    this.#poll?.controller.abort();
    this.#notifyChanged();
  }

  async #readCredential(): Promise<WechatCredential | undefined> {
    const raw = await this.options.secrets.read(this.#credentialName);
    return raw === undefined ? undefined : JSON.parse(raw) as WechatCredential;
  }

  #setAuth(controller: AbortController, auth: WechatAuth): void {
    if (this.#login?.controller !== controller || this.#closing) return;
    this.#auth = auth;
    this.options.onAuth(auth);
    this.#notifyChanged();
  }

  #notifyChanged(): void {
    if (!this.#closing) this.options.changed();
  }

  #signal(extra: AbortSignal): AbortSignal {
    const signals = [extra, this.#closingController.signal];
    if (this.options.shutdownSignal !== undefined) signals.push(this.options.shutdownSignal);
    return AbortSignal.any(signals);
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#writes.then(operation);
    this.#writes = pending.catch(() => {});
    return pending;
  }
}
