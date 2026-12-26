import { readFile } from 'node:fs/promises';
import { setTimeout as sleepWithAbort } from 'node:timers/promises';
import type { ChannelPort } from '@byok-sdk/bot-collaboration';
import type { SecretStore } from '@byok-sdk/platform';
import type { ImPushDeliveryResult } from '../../bridge/domains/im-push.ts';
import type { WecomRobotAuth, WecomRobotView } from '../../bridge/domains/wecom-robot.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import type { StreamWebSocketFactory, StreamWebSocketLike } from './dingtalk-client.ts';
import type { ImPushOutbox } from './outbox.ts';
import {
  assertValidWecomQrSource,
  createWecomRobotPushPort,
  WECOM_DEFAULT_QR_SOURCE,
  WECOM_HEARTBEAT_INTERVAL_MS,
  WECOM_MAX_MISSED_PONGS,
  WecomAuthError,
  WecomConversationRateLimiter,
  WecomDisconnectedElsewhereError,
  WecomLiveSocket,
  WecomNeedsAdminError,
  WecomQrError,
  WecomRobotClient,
  type WecomRobotCredentials,
  type WecomWsFrame,
} from './wecom-client.ts';

// `@byok-sdk/platform` forbids `.` in secret names (`SECRET_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,95}$/`).
export const WECOM_ROBOT_SECRET_NAME = 'wecom-robot';

const STATE_SCHEMA_VERSION = 1;
const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 300_000;
const REGISTRATION_TRANSIENT_WINDOW_MS = 120_000;
const MAX_SEEN_MSG_IDS = 2_048;
const MAX_AUDIT_ENTRIES = 256;

export interface WecomRobotAuditEntry {
  readonly at: number;
  readonly code: 'unverified_sender' | 'group_unsupported' | 'bot_audit' | 'not_owner';
  readonly msgId?: string;
}

interface PersistedWecomRobotState {
  readonly schemaVersion: 1;
  registered: boolean;
  verified: boolean;
  expired: boolean;
  needsAdmin: boolean;
  usedElsewhere: boolean;
  ownerUserId: string | null;
  boundAt: number | null;
  seenMsgIds: string[];
  audit: WecomRobotAuditEntry[];
}

export interface WecomRobotServiceOptions {
  /** Optional brand override for WeCom QR `source`; defaults to official `@wecom/cli` `wecom_cli_external`. */
  readonly qrSource?: string;
  readonly stateFile: string;
  readonly secrets: Pick<SecretStore<string>, 'get' | 'set' | 'delete'>;
  readonly credentialName?: string;
  readonly outbox?: ImPushOutbox;
  readonly fetch?: typeof globalThis.fetch;
  readonly qrBaseUrl?: string;
  readonly qyapiBaseUrl?: string;
  readonly wsUrl?: string;
  readonly allowedOrigins?: readonly string[];
  readonly createWebSocket?: StreamWebSocketFactory;
  readonly onAuth: (auth: WecomRobotAuth) => void;
  readonly changed: () => void;
  readonly shutdownSignal?: AbortSignal;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly randomHex?: (bytes: number) => string;
  readonly heartbeatIntervalMs?: number;
  readonly maxMissedPongs?: number;
  readonly backoffInitialMs?: number;
  readonly backoffMaxMs?: number;
  readonly circuitBreakerCooldownMs?: number;
  readonly registrationTransientWindowMs?: number;
  readonly rateLimitMaxPerMin?: number;
  readonly rateLimitWindowMs?: number;
}

function emptyState(): PersistedWecomRobotState {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    registered: false,
    verified: false,
    expired: false,
    needsAdmin: false,
    usedElsewhere: false,
    ownerUserId: null,
    boundAt: null,
    seenMsgIds: [],
    audit: [],
  };
}

function parsePersistedState(raw: string, file: string): PersistedWecomRobotState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`WeCom robot state ${file} is not valid JSON`, { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`WeCom robot state ${file} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.schemaVersion !== STATE_SCHEMA_VERSION
    || typeof obj.registered !== 'boolean'
    || typeof obj.verified !== 'boolean'
    || typeof obj.expired !== 'boolean'
    || typeof obj.needsAdmin !== 'boolean'
    || typeof obj.usedElsewhere !== 'boolean'
    || (obj.ownerUserId !== null && typeof obj.ownerUserId !== 'string')
    || (obj.boundAt !== null && typeof obj.boundAt !== 'number')
    || !Array.isArray(obj.seenMsgIds)
    || !Array.isArray(obj.audit)
  ) {
    throw new Error(`WeCom robot state ${file} has an incompatible structure`);
  }
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    registered: obj.registered,
    verified: obj.verified,
    expired: obj.expired,
    needsAdmin: obj.needsAdmin,
    usedElsewhere: obj.usedElsewhere,
    ownerUserId: obj.ownerUserId,
    boundAt: obj.boundAt,
    seenMsgIds: obj.seenMsgIds.filter((item): item is string => typeof item === 'string' && item.length > 0).slice(-MAX_SEEN_MSG_IDS),
    audit: obj.audit
      .filter((entry): entry is WecomRobotAuditEntry =>
        typeof entry === 'object' && entry !== null && !Array.isArray(entry)
        && typeof (entry as Record<string, unknown>).at === 'number'
        && ['unverified_sender', 'group_unsupported', 'bot_audit', 'not_owner'].includes(String((entry as Record<string, unknown>).code)))
      .slice(-MAX_AUDIT_ENTRIES),
  };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return sleepWithAbort(ms, undefined, signal ? { signal } : undefined);
}

function defaultWebSocketFactory(url: string): StreamWebSocketLike {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('Global WebSocket is unavailable in this runtime');
  }
  return new globalThis.WebSocket(url) as unknown as StreamWebSocketLike;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function errorKey(error: unknown): string {
  if (error instanceof Error) return `${error.name}:${error.message.slice(0, 120)}`;
  return String(error).slice(0, 120);
}

/**
 * Personal Host Stage A WeCom (企业微信) intelligent robot service (#3223).
 *
 * - QR auth only (`work.weixin.qq.com/ai/qc/{generate,query_result}`), zero manual secret entry.
 * - R7: stores `botId`/`secret` ONLY in OS credential store (`@byok-sdk/platform`), persists `unverified` first,
 *   and transitions to `waiting_hello` only after real `fetch_auth` + `aibot_subscribe` probe succeeds.
 * - Single connection per bot: maintains one WebSocket with bodyless `ping` heartbeats; on `disconnected_event`,
 *   fails closed to `used_elsewhere` with ZERO auto-reconnect (including across restarts) until explicit Owner action.
 * - Prior-DM requirement: Owner must send one 1:1 DM to the bot before `connected` and before enabling push route.
 * - Per-conversation 30 msg/min rate limit and R3 timeout -> `unknown` (never auto-resend) via `ImPushOutbox`.
 */
export class WecomRobotService {
  readonly #source: string;
  readonly #stateFile: string;
  readonly #secrets: Pick<SecretStore<string>, 'get' | 'set' | 'delete'>;
  readonly #credentialName: string;
  readonly #outbox?: ImPushOutbox;
  readonly #client: WecomRobotClient;
  readonly #createWebSocket: StreamWebSocketFactory;
  readonly #rateLimiter: WecomConversationRateLimiter;
  readonly #onAuth: (auth: WecomRobotAuth) => void;
  readonly #changed: () => void;
  readonly #shutdownSignal?: AbortSignal;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #heartbeatIntervalMs: number;
  readonly #maxMissedPongs: number;
  readonly #backoffInitialMs: number;
  readonly #backoffMaxMs: number;
  readonly #circuitBreakerCooldownMs: number;
  readonly #registrationTransientWindowMs: number;
  readonly #closingController = new AbortController();
  readonly #onShutdown: () => void;

  #state: PersistedWecomRobotState = emptyState();
  #loaded = false;
  #closing = false;
  #login: { controller: AbortController; done: Promise<void> } | undefined;
  #auth: WecomRobotAuth | undefined;
  #supervisor: { controller: AbortController; done: Promise<void> } | undefined;
  #liveSocket: WecomLiveSocket | undefined;
  #activeBotId: string | undefined;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(options: WecomRobotServiceOptions) {
    this.#source = assertValidWecomQrSource(options.qrSource ?? WECOM_DEFAULT_QR_SOURCE);
    this.#stateFile = options.stateFile;
    this.#secrets = options.secrets;
    this.#credentialName = options.credentialName ?? WECOM_ROBOT_SECRET_NAME;
    this.#outbox = options.outbox;
    this.#now = options.now ?? (() => Date.now());
    this.#client = new WecomRobotClient({
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.qrBaseUrl === undefined ? {} : { qrBaseUrl: options.qrBaseUrl }),
      ...(options.qyapiBaseUrl === undefined ? {} : { qyapiBaseUrl: options.qyapiBaseUrl }),
      ...(options.wsUrl === undefined ? {} : { wsUrl: options.wsUrl }),
      ...(options.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
      now: this.#now,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.randomHex === undefined ? {} : { randomHex: options.randomHex }),
    });
    this.#createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
    this.#rateLimiter = new WecomConversationRateLimiter({
      ...(options.rateLimitMaxPerMin === undefined ? {} : { maxPerWindow: options.rateLimitMaxPerMin }),
      ...(options.rateLimitWindowMs === undefined ? {} : { windowMs: options.rateLimitWindowMs }),
      now: this.#now,
    });
    this.#onAuth = options.onAuth;
    this.#changed = options.changed;
    this.#shutdownSignal = options.shutdownSignal;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? WECOM_HEARTBEAT_INTERVAL_MS;
    this.#maxMissedPongs = options.maxMissedPongs ?? WECOM_MAX_MISSED_PONGS;
    this.#backoffInitialMs = options.backoffInitialMs ?? BACKOFF_INITIAL_MS;
    this.#backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS;
    this.#circuitBreakerCooldownMs = options.circuitBreakerCooldownMs ?? CIRCUIT_BREAKER_COOLDOWN_MS;
    this.#registrationTransientWindowMs = options.registrationTransientWindowMs ?? REGISTRATION_TRANSIENT_WINDOW_MS;
    this.#onShutdown = () => {
      this.#closing = true;
      this.#closingController.abort();
    };
    if (options.shutdownSignal?.aborted) {
      this.#onShutdown();
    } else {
      options.shutdownSignal?.addEventListener('abort', this.#onShutdown, { once: true });
    }
  }

  async open(): Promise<void> {
    if (this.#loaded) return;
    let raw: string | undefined;
    try {
      raw = await readFile(this.#stateFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.#state = raw === undefined ? emptyState() : parsePersistedState(raw, this.#stateFile);
    this.#loaded = true;
    // Fail-closed: if `usedElsewhere` was recorded before restart, NEVER auto-connect on startup.
    if (!this.#closing && this.#shouldRunSupervisor()) {
      this.#startSupervisor();
    }
  }

  #assertOpen(): void {
    if (!this.#loaded) throw new Error('WecomRobotService must be opened before use');
  }

  #shouldRunSupervisor(): boolean {
    return this.#state.registered
      && this.#state.verified
      && !this.#state.expired
      && !this.#state.needsAdmin
      && !this.#state.usedElsewhere;
  }

  view(): WecomRobotView {
    this.#assertOpen();
    if (this.#login !== undefined) {
      return { state: 'signing_in', ...(this.#auth === undefined ? {} : { auth: this.#auth }) };
    }
    if (this.#state.needsAdmin) return { state: 'needs_admin' };
    if (!this.#state.registered) return { state: 'none' };
    if (this.#state.expired) return { state: 'expired' };
    if (!this.#state.verified) return { state: 'unverified' };
    if (this.#state.usedElsewhere) return { state: 'used_elsewhere' };
    if (this.#state.ownerUserId === null) return { state: 'waiting_hello' };
    return { state: 'connected' };
  }

  auditEntries(): readonly WecomRobotAuditEntry[] {
    this.#assertOpen();
    return [...this.#state.audit];
  }

  ownerUserId(): string | undefined {
    this.#assertOpen();
    if (
      !this.#state.registered
      || !this.#state.verified
      || this.#state.expired
      || this.#state.needsAdmin
      || this.#state.usedElsewhere
    ) {
      return undefined;
    }
    return this.#state.ownerUserId ?? undefined;
  }

  /** Verifies that WeCom robot is connected, verified, not replaced elsewhere, and has a prior Owner 1:1 DM session. */
  ensureCanEnablePushRoute(): void {
    this.#assertOpen();
    if (this.#state.usedElsewhere) {
      throw new BridgeError('wecom_robot_used_elsewhere', 'WeCom robot is connected on another device.');
    }
    if (!this.#state.registered || this.#state.expired || !this.#state.verified || this.#state.needsAdmin) {
      throw new BridgeError('wecom_robot_not_connected', 'WeCom robot is not connected.');
    }
    if (this.#state.ownerUserId === null) {
      throw new BridgeError('wecom_robot_waiting_hello', 'Send one message to the WeCom robot first.');
    }
  }

  pushPort(): ChannelPort {
    return createWecomRobotPushPort(
      {
        isUsedElsewhere: () => this.#state.usedElsewhere,
        sendFrameAndWaitAck: async (chatId, content, signal) => {
          if (this.#state.usedElsewhere) {
            return { result: 'rejected', code: 'used_elsewhere', retryable: false };
          }
          const socket = this.#liveSocket;
          if (socket === undefined) {
            return { result: 'rejected', code: 'not_connected', retryable: false };
          }
          if (!socket.isAuthenticated) {
            try {
              await socket.waitUntilReady(signal);
            } catch {
              return {
                result: 'rejected',
                code: this.#state.usedElsewhere ? 'used_elsewhere' : 'not_connected',
                retryable: false,
              };
            }
          }
          return socket.sendMessage(chatId, content, signal);
        },
      },
      this.#rateLimiter,
    );
  }

  connect(): WecomRobotView {
    this.#assertOpen();
    if (this.#closing) throw new BridgeError('invalid_params', 'wecom_robot_closing');
    if (this.#login !== undefined) return this.view();
    if (this.#state.registered && !this.#state.expired && !this.#state.needsAdmin) {
      return this.view();
    }

    const controller = new AbortController();
    const signal = this.#signal(controller.signal);
    const login = { controller, done: Promise.resolve() };
    this.#login = login;
    this.#auth = { state: 'starting' };
    this.#onAuth(this.#auth);
    login.done = this.#runQrLogin(controller, signal);
    this.#changed();
    return this.view();
  }

  /**
   * Runs a real `fetch_auth` + `aibot_subscribe` probe for stored credentials (R7).
   * Also serves as the explicit Owner action to recover from `unverified` or `used_elsewhere`.
   */
  async probe(): Promise<WecomRobotView> {
    this.#assertOpen();
    if (this.#closing) throw new BridgeError('invalid_params', 'wecom_robot_closing');
    if (this.#login !== undefined) return this.view();
    if (!this.#state.registered) return this.view();

    const creds = await this.#readCredentials();
    if (creds === undefined) {
      await this.#markExpired();
      return this.view();
    }

    await this.#stopSupervisor();
    const signal = this.#signal(AbortSignal.timeout(30_000));
    try {
      const liveSocket = await this.#probeAndOpenSocket(creds, signal, 1);
      let kicked = false;
      await this.#exclusive(async () => {
        if (!this.#state.registered) {
          liveSocket.close(1000, 'unregistered');
          return;
        }
        kicked = liveSocket.usedElsewhere;
        const next: PersistedWecomRobotState = {
          ...structuredClone(this.#state),
          verified: true,
          expired: false,
          needsAdmin: false,
          usedElsewhere: kicked,
        };
        await this.#commitState(next);
      });
      if (!this.#state.registered) return this.view();
      if (kicked) {
        liveSocket.close(1000, 'disconnected_event');
        if (!this.#closing) this.#onAuth({ state: 'used_elsewhere' });
        this.#changed();
        return this.view();
      }
      this.#startSupervisor(liveSocket);
      if (!this.#state.usedElsewhere) {
        this.#onAuth({ state: this.#state.ownerUserId === null ? 'waiting_hello' : 'succeeded' });
        this.#changed();
      }
      return this.view();
    } catch (error) {
      if (!this.#state.registered) return this.view();
      if (error instanceof WecomDisconnectedElsewhereError) {
        await this.#markUsedElsewhere();
        return this.view();
      }
      if (error instanceof WecomNeedsAdminError) {
        await this.#markNeedsAdmin();
        return this.view();
      }
      if (error instanceof WecomAuthError) {
        await this.#markExpired();
      }
      if (!this.#state.registered) return this.view();
      this.#onAuth({ state: 'failed', code: 'probe_failed' });
      this.#changed();
      return this.view();
    }
  }

  async cancel(): Promise<WecomRobotView> {
    this.#assertOpen();
    this.#login?.controller.abort();
    await this.#login?.done;
    return this.view();
  }

  async disconnect(): Promise<WecomRobotView> {
    this.#assertOpen();
    if (this.#closing) throw new BridgeError('invalid_params', 'wecom_robot_closing');
    this.#login?.controller.abort();
    await this.#login?.done;
    await this.#stopSupervisor();
    await this.#exclusive(async () => {
      this.#activeBotId = undefined;
      this.#rateLimiter.clear();
      await this.#secrets.delete(this.#credentialName);
      await this.#commitState(emptyState());
    });
    await this.#outbox?.revokeChannelRoutes('wecom_robot');
    this.#changed();
    return this.view();
  }

  async sendToSelf(input: { readonly deliveryId: string; readonly text: string }): Promise<ImPushDeliveryResult> {
    this.#assertOpen();
    if (this.#closing) throw new BridgeError('invalid_params', 'wecom_robot_closing');
    if (this.#outbox === undefined) {
      throw new BridgeError('method_failed', 'IM push outbox is not attached.');
    }
    this.ensureCanEnablePushRoute();
    return this.#outbox.deliver({
      channel: 'wecom_robot',
      deliveryId: input.deliveryId,
      text: input.text,
      contentKind: 'final',
      resolveTarget: async () => this.ownerUserId(),
      port: this.pushPort(),
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#closingController.abort();
    this.#shutdownSignal?.removeEventListener('abort', this.#onShutdown);
    this.#login?.controller.abort();
    await this.#stopSupervisor();
    await this.#login?.done;
    await this.#writes;
  }

  #signal(extra: AbortSignal): AbortSignal {
    const signals = [extra, this.#closingController.signal];
    if (this.#shutdownSignal !== undefined) signals.push(this.#shutdownSignal);
    return AbortSignal.any(signals);
  }

  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#writes.then(task, task);
    this.#writes = next.catch(() => {});
    return next;
  }

  async #commitState(next: PersistedWecomRobotState): Promise<void> {
    await writeJsonAtomically(this.#stateFile, next);
    this.#state = next;
  }

  async #readCredentials(): Promise<WecomRobotCredentials | undefined> {
    const raw = await this.#secrets.get(this.#credentialName);
    if (raw === undefined) return undefined;
    try {
      const parsed = asRecord(JSON.parse(raw));
      const botId = asTrimmed(parsed.botId);
      const secret = asTrimmed(parsed.secret);
      if (!botId || !secret) return undefined;
      this.#activeBotId = botId;
      return { botId, secret };
    } catch {
      return undefined;
    }
  }

  async #markExpired(): Promise<void> {
    let changed = false;
    await this.#exclusive(async () => {
      if (this.#state.registered && !this.#state.expired) {
        await this.#commitState({ ...structuredClone(this.#state), expired: true });
        changed = true;
      }
    });
    if (changed) {
      this.#abortSupervisor();
      this.#changed();
    }
  }

  async #markNeedsAdmin(): Promise<void> {
    await this.#exclusive(async () => {
      if (!this.#state.registered) return;
      await this.#commitState({ ...structuredClone(this.#state), needsAdmin: true });
      this.#abortSupervisor();
      if (!this.#closing) this.#onAuth({ state: 'needs_admin' });
      this.#changed();
    });
  }

  async #markUsedElsewhere(): Promise<void> {
    this.#abortSupervisor();
    await this.#exclusive(async () => {
      if (this.#state.registered && !this.#state.usedElsewhere) {
        await this.#commitState({ ...structuredClone(this.#state), usedElsewhere: true });
        if (!this.#closing) this.#onAuth({ state: 'used_elsewhere' });
        this.#changed();
      }
    });
  }

  #setAuth(controller: AbortController, auth: WecomRobotAuth): void {
    if (this.#login?.controller !== controller) return;
    this.#auth = auth;
    this.#onAuth(auth);
    this.#changed();
  }

  #openAuthenticatedSocket(creds: WecomRobotCredentials, signal: AbortSignal): Promise<WecomLiveSocket> {
    const rawSocket = this.#createWebSocket(this.#client.wsUrl);
    const liveSocket = new WecomLiveSocket({
      socket: rawSocket,
      client: this.#client,
      creds,
      heartbeatIntervalMs: this.#heartbeatIntervalMs,
      maxMissedPongs: this.#maxMissedPongs,
      onMessageCallback: frame => this.#handleMessageCallback(frame),
      onDisconnectedElsewhere: () => {
        if (this.#liveSocket === liveSocket) {
          this.#liveSocket = undefined;
        }
        this.#abortSupervisor();
        void this.#markUsedElsewhere();
      },
    });
    return liveSocket.waitUntilReady(signal).then(
      () => liveSocket,
      error => {
        liveSocket.close(1000, 'probe_failed');
        throw error;
      },
    );
  }

  async #probeAndOpenSocket(
    creds: WecomRobotCredentials,
    signal: AbortSignal,
    bindSource: 1 | 2,
  ): Promise<WecomLiveSocket> {
    this.#activeBotId = creds.botId;
    // 1. Official `@wecom/cli` signed `fetch_auth` probe.
    await this.#client.fetchAuth(creds, signal, bindSource);
    signal.throwIfAborted();
    // 2. Real `aibot_subscribe` WebSocket handshake (single connection reused directly by supervisor).
    return this.#openAuthenticatedSocket(creds, signal);
  }

  async #runQrLogin(controller: AbortController, signal: AbortSignal): Promise<void> {
    let terminal: WecomRobotAuth | undefined;
    let initialSocket: WecomLiveSocket | undefined;
    try {
      await this.#stopSupervisor();
      const session = await this.#client.createQrSession(this.#source, signal);
      signal.throwIfAborted();
      this.#setAuth(controller, {
        state: 'challenge',
        qrUrl: session.qrUrl,
        pageUrl: session.pageUrl,
      });

      const deadline = this.#now() + session.expiresInSeconds * 1_000;
      const pollIntervalMs = session.intervalSeconds * 1_000;
      let transientErrorSince: number | undefined;
      let credentials: WecomRobotCredentials | undefined;

      while (!signal.aborted && this.#now() < deadline) {
        await this.#sleep(pollIntervalMs, signal);
        signal.throwIfAborted();
        let polled;
        try {
          polled = await this.#client.pollQrSession(session.scode, signal);
          transientErrorSince = undefined;
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof WecomQrError && error.needsAdmin) throw error;
          transientErrorSince ??= this.#now();
          if (this.#now() - transientErrorSince < this.#registrationTransientWindowMs) continue;
          throw error;
        }
        if (polled.status === 'WAITING') continue;
        if (polled.status === 'EXPIRED') {
          throw new WecomQrError('WeCom QR code expired', { expired: true });
        }
        if (polled.status === 'NEEDS_ADMIN') {
          throw new WecomQrError(polled.reason, { needsAdmin: true });
        }
        if (polled.status === 'FAIL') {
          throw new WecomQrError(polled.reason);
        }
        credentials = polled.credentials;
        break;
      }

      if (signal.aborted) return;
      if (credentials === undefined) {
        throw new WecomQrError('WeCom QR authorization timed out', { expired: true });
      }

      // R7: store secrets ONLY in OS credential store and persist `unverified` BEFORE probing.
      const saved = await this.#exclusive(async () => {
        if (signal.aborted) return false;
        await this.#secrets.set(this.#credentialName, JSON.stringify(credentials));
        this.#activeBotId = credentials.botId;
        await this.#commitState({
          ...emptyState(),
          registered: true,
          verified: false,
          expired: false,
          needsAdmin: false,
          usedElsewhere: false,
        });
        return true;
      });
      if (!saved) return;

      this.#setAuth(controller, { state: 'verifying' });
      try {
        initialSocket = await this.#probeAndOpenSocket(credentials, signal, 2);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WecomDisconnectedElsewhereError) {
          await this.#exclusive(async () => {
            if (signal.aborted || !this.#state.registered) return;
            await this.#commitState({ ...structuredClone(this.#state), verified: true, usedElsewhere: true });
          });
          terminal = { state: 'used_elsewhere' };
          return;
        }
        if (error instanceof WecomNeedsAdminError) {
          await this.#exclusive(async () => {
            if (signal.aborted || !this.#state.registered) return;
            await this.#commitState({ ...structuredClone(this.#state), needsAdmin: true });
          });
          terminal = { state: 'needs_admin' };
          return;
        }
        if (error instanceof WecomAuthError) {
          await this.#exclusive(async () => {
            if (this.#state.registered) {
              await this.#commitState({ ...structuredClone(this.#state), expired: true });
            }
          });
        }
        terminal = { state: 'failed', code: 'probe_failed' };
        return;
      }

      let kicked = false;
      const verified = await this.#exclusive(async () => {
        if (signal.aborted || !this.#state.registered) return false;
        kicked = initialSocket!.usedElsewhere;
        await this.#commitState({
          ...structuredClone(this.#state),
          verified: true,
          needsAdmin: false,
          usedElsewhere: kicked,
        });
        return true;
      });
      if (!verified) {
        initialSocket.close(1000, 'cancelled');
        initialSocket = undefined;
        return;
      }
      if (kicked) {
        initialSocket.close(1000, 'disconnected_event');
        initialSocket = undefined;
        terminal = { state: 'used_elsewhere' };
        return;
      }

      terminal = { state: 'waiting_hello' };
    } catch (error) {
      if (signal.aborted) {
        terminal = { state: 'cancelled' };
      } else if ((error instanceof WecomQrError && error.needsAdmin) || error instanceof WecomNeedsAdminError) {
        await this.#exclusive(async () => {
          if (signal.aborted) return;
          await this.#commitState({ ...structuredClone(this.#state), needsAdmin: true });
        });
        terminal = { state: 'needs_admin' };
      } else {
        const expired = error instanceof WecomQrError && error.expired;
        terminal = { state: 'failed', code: expired ? 'sign_in_expired' : 'sign_in_failed' };
      }
    } finally {
      if (this.#login?.controller === controller) {
        this.#login = undefined;
        this.#auth = undefined;
      }
      if (initialSocket !== undefined) {
        if (initialSocket.usedElsewhere) {
          initialSocket.close(1000, 'disconnected_event');
          terminal = { state: 'used_elsewhere' };
          void this.#markUsedElsewhere();
        } else if (!this.#closing && this.#shouldRunSupervisor()) {
          this.#startSupervisor(initialSocket);
        } else {
          initialSocket.close(1000, 'closing');
        }
      }
      if (terminal !== undefined && !this.#closing) {
        this.#onAuth(terminal);
      }
      this.#changed();
    }
  }

  #abortSupervisor(): void {
    this.#supervisor?.controller.abort();
    const socket = this.#liveSocket;
    this.#liveSocket = undefined;
    socket?.close(1000, 'stopped');
  }

  async #stopSupervisor(): Promise<void> {
    this.#abortSupervisor();
    await this.#supervisor?.done;
  }

  #startSupervisor(initialSocket?: WecomLiveSocket): void {
    if (initialSocket?.usedElsewhere) {
      initialSocket.close(1000, 'disconnected_event');
      void this.#markUsedElsewhere();
      return;
    }
    if (this.#closing || this.#supervisor !== undefined || !this.#shouldRunSupervisor()) {
      initialSocket?.close(1000, 'not_needed');
      return;
    }
    if (initialSocket !== undefined) {
      this.#liveSocket = initialSocket;
    }
    const controller = new AbortController();
    const signal = this.#signal(controller.signal);
    const supervisor = { controller, done: Promise.resolve() };
    this.#supervisor = supervisor;
    supervisor.done = this.#runSupervisor(initialSocket, controller, signal);
  }

  async #runSupervisor(
    initialSocket: WecomLiveSocket | undefined,
    controller: AbortController,
    signal: AbortSignal,
  ): Promise<void> {
    let backoffMs = this.#backoffInitialMs;
    let consecutiveErrorKey: string | undefined;
    let consecutiveErrorCount = 0;
    let pendingSocket = initialSocket;

    try {
      while (!signal.aborted && this.#shouldRunSupervisor()) {
        let socket: WecomLiveSocket;
        let opened = false;
        try {
          if (pendingSocket !== undefined) {
            socket = pendingSocket;
            pendingSocket = undefined;
          } else {
            const creds = await this.#readCredentials();
            if (creds === undefined) {
              await this.#markExpired();
              return;
            }
            socket = await this.#openAuthenticatedSocket(creds, signal);
          }

          if (signal.aborted || !this.#shouldRunSupervisor()) {
            socket.close(1000, 'stopped');
            return;
          }

          opened = true;
          backoffMs = this.#backoffInitialMs;
          consecutiveErrorKey = undefined;
          consecutiveErrorCount = 0;
          this.#liveSocket = socket;

          await new Promise<void>(resolve => {
            const onAbort = () => {
              socket.close(1000, 'aborted');
              resolve();
            };
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            void socket.closed.finally(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            });
          });

          if (this.#liveSocket === socket) {
            this.#liveSocket = undefined;
          }

          // Single-connection invariant: NEVER auto-reconnect after `disconnected_event`.
          if (socket.usedElsewhere || this.#state.usedElsewhere || signal.aborted || !this.#shouldRunSupervisor()) {
            return;
          }
        } catch (error) {
          if (signal.aborted || !this.#shouldRunSupervisor()) return;
          if (error instanceof WecomNeedsAdminError) {
            await this.#markNeedsAdmin();
            return;
          }
          if (error instanceof WecomAuthError) {
            await this.#markExpired();
            return;
          }
          const key = errorKey(error);
          if (key === consecutiveErrorKey) consecutiveErrorCount += 1;
          else {
            consecutiveErrorKey = key;
            consecutiveErrorCount = 1;
          }
          if (consecutiveErrorCount >= CIRCUIT_BREAKER_THRESHOLD) {
            consecutiveErrorCount = 0;
            try {
              await this.#sleep(this.#circuitBreakerCooldownMs, signal);
            } catch {
              return;
            }
            continue;
          }
        }

        if (!signal.aborted && this.#shouldRunSupervisor()) {
          const delay = opened ? this.#backoffInitialMs : backoffMs;
          backoffMs = Math.min(backoffMs * 2, this.#backoffMaxMs);
          try {
            await this.#sleep(delay, signal);
          } catch {
            return;
          }
        }
      }
    } finally {
      pendingSocket?.close(1000, 'stopped');
      if (this.#supervisor?.controller === controller) {
        this.#supervisor = undefined;
      }
    }
  }

  /**
   * Stage A `aibot_msg_callback` handler (R2/R5/R6).
   * Binds Owner's 1:1 `userid` on the first verified direct human DM, audits groups/bots/unverified/non-owner messages,
   * deduplicates strictly by persisted `body.msgid`, and never starts Bot turns (Stage B is out of scope).
   */
  async #handleMessageCallback(frame: WecomWsFrame): Promise<void> {
    const body = asRecord(frame.body);
    const msgId = asTrimmed(body.msgid);
    const chatType = asTrimmed(body.chattype).toLowerCase();
    const aibotId = asTrimmed(body.aibotid);
    const from = asRecord(body.from);
    const senderUserId = asTrimmed(from.userid);
    const isBot = from.is_bot === true
      || asTrimmed(from.type).toLowerCase() === 'bot'
      || (senderUserId !== '' && (senderUserId === this.#activeBotId || (aibotId !== '' && senderUserId === aibotId)));

    await this.#exclusive(async () => {
      if (this.#closing || !this.#state.registered || !this.#state.verified || this.#state.expired || this.#state.usedElsewhere) {
        return;
      }

      if (msgId && this.#state.seenMsgIds.includes(msgId)) {
        return;
      }

      const next = structuredClone(this.#state);
      const recordMsgId = () => {
        if (!msgId) return;
        next.seenMsgIds.push(msgId);
        if (next.seenMsgIds.length > MAX_SEEN_MSG_IDS) {
          next.seenMsgIds.splice(0, next.seenMsgIds.length - MAX_SEEN_MSG_IDS);
        }
      };

      const recordAudit = (code: WecomRobotAuditEntry['code']) => {
        next.audit.push({ at: this.#now(), code, ...(msgId ? { msgId } : {}) });
        if (next.audit.length > MAX_AUDIT_ENTRIES) {
          next.audit.splice(0, next.audit.length - MAX_AUDIT_ENTRIES);
        }
      };

      // R2 / R5 / R6 classification in exact `docs/host-im-adapter.md` §3 order (fail-closed when chattype !== 'single').
      if (!msgId || !senderUserId) {
        recordMsgId();
        recordAudit('unverified_sender');
        await this.#commitState(next);
        return;
      }
      if (chatType !== 'single') {
        recordMsgId();
        recordAudit('group_unsupported');
        await this.#commitState(next);
        return;
      }
      if (isBot) {
        recordMsgId();
        recordAudit('bot_audit');
        await this.#commitState(next);
        return;
      }

      if (next.ownerUserId === null) {
        recordMsgId();
        next.ownerUserId = senderUserId;
        next.boundAt = this.#now();
        await this.#commitState(next);
        if (!this.#closing) this.#onAuth({ state: 'succeeded' });
        this.#changed();
        return;
      }

      if (senderUserId !== next.ownerUserId) {
        recordMsgId();
        recordAudit('not_owner');
        await this.#commitState(next);
        return;
      }

      // Stage A does not execute inbound commands; record msgid dedup only.
      recordMsgId();
      await this.#commitState(next);
    });
  }
}
