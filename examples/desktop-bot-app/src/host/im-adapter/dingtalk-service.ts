import { readFile } from 'node:fs/promises';
import { setTimeout as sleepWithAbort } from 'node:timers/promises';
import type { ChannelPort } from '@byok-sdk/bot-collaboration';
import type { SecretStore } from '@byok-sdk/platform';
import type {
  DingtalkRobotAuth,
  DingtalkRobotView,
} from '../../bridge/domains/dingtalk-robot.ts';
import type { ImPushDeliveryResult } from '../../bridge/domains/im-push.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import {
  assertValidDingtalkRegistrationSource,
  createDingtalkRobotPushPort,
  DINGTALK_TOPIC_ROBOT_MESSAGE,
  DingtalkAuthError,
  DingtalkNeedsAdminError,
  DingtalkRegistrationError,
  DingtalkRobotClient,
  type DingtalkRobotCredentials,
  type StreamWebSocketFactory,
  type StreamWebSocketLike,
} from './dingtalk-client.ts';
import type { ImPushOutbox } from './outbox.ts';

// `@byok-sdk/platform` forbids `.` in secret names (`SECRET_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,95}$/`).
export const DINGTALK_ROBOT_SECRET_NAME = 'dingtalk-robot';

const STATE_SCHEMA_VERSION = 1;
const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 300_000;
const REGISTRATION_TRANSIENT_WINDOW_MS = 120_000;
const MAX_SEEN_MSG_IDS = 2_048;
const MAX_AUDIT_ENTRIES = 256;

export interface DingtalkRobotAuditEntry {
  readonly at: number;
  readonly code: 'unverified_sender' | 'group_unsupported' | 'bot_audit';
  readonly msgId?: string;
}

interface PersistedDingtalkRobotState {
  readonly schemaVersion: 1;
  registered: boolean;
  verified: boolean;
  expired: boolean;
  needsAdmin: boolean;
  ownerStaffId: string | null;
  chatbotUserId: string | null;
  boundAt: number | null;
  seenMsgIds: string[];
  audit: DingtalkRobotAuditEntry[];
}

export interface DingtalkRobotServiceOptions {
  /** Brand-owned DingTalk device registration `source` (`brand.dingtalkRobot?.source`). Absent hides and disables the channel. */
  readonly registrationSource?: string;
  readonly stateFile: string;
  readonly secrets: Pick<SecretStore<string>, 'get' | 'set' | 'delete'>;
  readonly credentialName?: string;
  readonly outbox?: ImPushOutbox;
  readonly fetch?: typeof globalThis.fetch;
  readonly oapiBaseUrl?: string;
  readonly apiBaseUrl?: string;
  readonly allowedOrigins?: readonly string[];
  readonly createWebSocket?: StreamWebSocketFactory;
  readonly onAuth: (auth: DingtalkRobotAuth) => void;
  readonly changed: () => void;
  readonly shutdownSignal?: AbortSignal;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly backoffInitialMs?: number;
  readonly backoffMaxMs?: number;
  readonly circuitBreakerCooldownMs?: number;
  readonly registrationTransientWindowMs?: number;
}

function emptyState(): PersistedDingtalkRobotState {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    registered: false,
    verified: false,
    expired: false,
    needsAdmin: false,
    ownerStaffId: null,
    chatbotUserId: null,
    boundAt: null,
    seenMsgIds: [],
    audit: [],
  };
}

function parsePersistedState(raw: string, file: string): PersistedDingtalkRobotState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`DingTalk robot state ${file} is not valid JSON`, { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`DingTalk robot state ${file} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.schemaVersion !== STATE_SCHEMA_VERSION
    || typeof obj.registered !== 'boolean'
    || typeof obj.verified !== 'boolean'
    || typeof obj.expired !== 'boolean'
    || (obj.needsAdmin !== undefined && typeof obj.needsAdmin !== 'boolean')
    || (obj.ownerStaffId !== null && typeof obj.ownerStaffId !== 'string')
    || (obj.chatbotUserId !== null && typeof obj.chatbotUserId !== 'string')
    || (obj.boundAt !== null && typeof obj.boundAt !== 'number')
    || !Array.isArray(obj.seenMsgIds)
    || !Array.isArray(obj.audit)
  ) {
    throw new Error(`DingTalk robot state ${file} has an incompatible structure`);
  }
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    registered: obj.registered,
    verified: obj.verified,
    expired: obj.expired,
    needsAdmin: obj.needsAdmin === true,
    ownerStaffId: obj.ownerStaffId,
    chatbotUserId: obj.chatbotUserId,
    boundAt: obj.boundAt,
    seenMsgIds: obj.seenMsgIds.filter((item): item is string => typeof item === 'string' && item.length > 0).slice(-MAX_SEEN_MSG_IDS),
    audit: obj.audit
      .filter((entry): entry is DingtalkRobotAuditEntry =>
        typeof entry === 'object' && entry !== null && !Array.isArray(entry)
        && typeof (entry as Record<string, unknown>).at === 'number'
        && ['unverified_sender', 'group_unsupported', 'bot_audit'].includes(String((entry as Record<string, unknown>).code)))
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

function messageDataText(event: unknown): string | undefined {
  const data = asRecord(event).data;
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return undefined;
}

function errorKey(error: unknown): string {
  if (error instanceof Error) return `${error.name}:${error.message.slice(0, 120)}`;
  return String(error).slice(0, 120);
}

/**
 * Personal Host Stage A DingTalk enterprise internal app robot service (#3223).
 *
 * - Brand-config gated: hidden/unavailable when `registrationSource` is absent; refuses borrowed `openClaw`/`DING_DWS_CLAW`.
 * - R7: stores `clientId`/`clientSecret` ONLY in OS credential store (`@byok-sdk/platform`), persists `unverified` first,
 *   and transitions to `waiting_hello` only after a real platform probe succeeds.
 * - Stage A Owner `staffId` binding: opens a temporary Stream WebSocket strictly while `waiting_hello`, persists verified
 *   1:1 `senderStaffId` + `data.msgId` dedup BEFORE sending ACK, audits group/bot/unverified messages without admitting
 *   commands, and closes the stream immediately once bound (`connected`).
 */
export class DingtalkRobotService {
  readonly #source: string | undefined;
  readonly #stateFile: string;
  readonly #secrets: Pick<SecretStore<string>, 'get' | 'set' | 'delete'>;
  readonly #credentialName: string;
  readonly #outbox?: ImPushOutbox;
  readonly #client: DingtalkRobotClient;
  readonly #createWebSocket: StreamWebSocketFactory;
  readonly #onAuth: (auth: DingtalkRobotAuth) => void;
  readonly #changed: () => void;
  readonly #shutdownSignal?: AbortSignal;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #backoffInitialMs: number;
  readonly #backoffMaxMs: number;
  readonly #circuitBreakerCooldownMs: number;
  readonly #registrationTransientWindowMs: number;
  readonly #closingController = new AbortController();
  readonly #onShutdown: () => void;

  #state: PersistedDingtalkRobotState = emptyState();
  #loaded = false;
  #closing = false;
  #login: { controller: AbortController; done: Promise<void> } | undefined;
  #auth: DingtalkRobotAuth | undefined;
  #helloStream: { controller: AbortController; done: Promise<void> } | undefined;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(options: DingtalkRobotServiceOptions) {
    this.#source = options.registrationSource === undefined
      ? undefined
      : assertValidDingtalkRegistrationSource(options.registrationSource);
    this.#stateFile = options.stateFile;
    this.#secrets = options.secrets;
    this.#credentialName = options.credentialName ?? DINGTALK_ROBOT_SECRET_NAME;
    this.#outbox = options.outbox;
    this.#client = new DingtalkRobotClient({
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.oapiBaseUrl === undefined ? {} : { oapiBaseUrl: options.oapiBaseUrl }),
      ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
      ...(options.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.#createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
    this.#onAuth = options.onAuth;
    this.#changed = options.changed;
    this.#shutdownSignal = options.shutdownSignal;
    this.#now = options.now ?? (() => Date.now());
    this.#sleep = options.sleep ?? defaultSleep;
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
    if (this.#source !== undefined) {
      let raw: string | undefined;
      try {
        raw = await readFile(this.#stateFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      this.#state = raw === undefined ? emptyState() : parsePersistedState(raw, this.#stateFile);
    }
    this.#loaded = true;
    if (!this.#closing && this.#source !== undefined && this.#needsHelloStream()) {
      this.#startHelloStream();
    }
  }

  #assertOpen(): void {
    if (!this.#loaded) throw new Error('DingtalkRobotService must be opened before use');
  }

  #assertConfigured(): string {
    if (this.#source === undefined) {
      throw new BridgeError('invalid_params', 'DingTalk robot is not configured for this build.');
    }
    return this.#source;
  }

  #needsHelloStream(): boolean {
    return this.#state.registered && this.#state.verified && !this.#state.expired && !this.#state.needsAdmin && this.#state.ownerStaffId === null;
  }

  view(): DingtalkRobotView {
    if (this.#source === undefined) return { state: 'unavailable' };
    this.#assertOpen();
    if (this.#login !== undefined) {
      return { state: 'signing_in', ...(this.#auth === undefined ? {} : { auth: this.#auth }) };
    }
    if (this.#state.needsAdmin) return { state: 'needs_admin' };
    if (!this.#state.registered) return { state: 'none' };
    if (this.#state.expired) return { state: 'expired' };
    if (!this.#state.verified) return { state: 'unverified' };
    if (this.#state.ownerStaffId === null) return { state: 'waiting_hello' };
    return { state: 'connected' };
  }

  auditEntries(): readonly DingtalkRobotAuditEntry[] {
    this.#assertOpen();
    return [...this.#state.audit];
  }

  ownerStaffId(): string | undefined {
    this.#assertOpen();
    if (this.#source === undefined || !this.#state.registered || !this.#state.verified || this.#state.expired || this.#state.needsAdmin) {
      return undefined;
    }
    return this.#state.ownerStaffId ?? undefined;
  }

  pushPort(): ChannelPort {
    return createDingtalkRobotPushPort(
      this.#client,
      () => this.#readCredentials(),
      { onAuthExpired: () => { void this.#markExpired(); } },
    );
  }

  connect(): DingtalkRobotView {
    this.#assertOpen();
    const source = this.#assertConfigured();
    if (this.#closing) throw new BridgeError('invalid_params', 'dingtalk_robot_closing');
    if (this.#login !== undefined) return this.view();
    if (this.#state.registered && !this.#state.expired && !this.#state.needsAdmin) return this.view();

    const controller = new AbortController();
    const signal = this.#signal(controller.signal);
    const login = { controller, done: Promise.resolve() };
    this.#login = login;
    this.#auth = { state: 'starting' };
    this.#onAuth(this.#auth);
    login.done = this.#runRegistration(source, controller, signal);
    this.#changed();
    return this.view();
  }

  async probe(): Promise<DingtalkRobotView> {
    this.#assertOpen();
    this.#assertConfigured();
    if (this.#closing) throw new BridgeError('invalid_params', 'dingtalk_robot_closing');
    if (this.#login !== undefined) return this.view();
    if (!this.#state.registered) return this.view();

    const creds = await this.#readCredentials();
    if (creds === undefined) {
      await this.#markExpired();
      return this.view();
    }
    const signal = this.#signal(AbortSignal.timeout(30_000));
    try {
      await this.#client.probe(creds, signal);
      await this.#exclusive(async () => {
        if (!this.#state.registered) return;
        this.#state.verified = true;
        this.#state.expired = false;
        this.#state.needsAdmin = false;
        await this.#persistState();
      });
      if (this.#state.ownerStaffId === null) {
        this.#onAuth({ state: 'waiting_hello' });
        this.#startHelloStream();
      } else {
        this.#onAuth({ state: 'succeeded' });
      }
      this.#changed();
      return this.view();
    } catch (error) {
      if (!this.#state.registered) return this.view();
      if (error instanceof DingtalkNeedsAdminError) {
        await this.#markNeedsAdmin();
        return this.view();
      }
      if (error instanceof DingtalkAuthError) {
        await this.#markExpired();
      }
      if (!this.#state.registered) return this.view();
      this.#onAuth({ state: 'failed', code: 'probe_failed' });
      this.#changed();
      return this.view();
    }
  }

  async cancel(): Promise<DingtalkRobotView> {
    this.#assertOpen();
    this.#login?.controller.abort();
    await this.#login?.done;
    return this.view();
  }

  async disconnect(): Promise<DingtalkRobotView> {
    this.#assertOpen();
    if (this.#source === undefined) return { state: 'unavailable' };
    if (this.#closing) throw new BridgeError('invalid_params', 'dingtalk_robot_closing');
    this.#login?.controller.abort();
    await this.#login?.done;
    this.#stopHelloStream();
    await this.#helloStream?.done;
    await this.#exclusive(async () => {
      this.#client.clearTokenCache();
      await this.#secrets.delete(this.#credentialName);
      this.#state = emptyState();
      await this.#persistState();
    });
    await this.#outbox?.revokeChannelRoutes('dingtalk_robot');
    this.#changed();
    return this.view();
  }

  async sendToSelf(input: { readonly deliveryId: string; readonly text: string }): Promise<ImPushDeliveryResult> {
    this.#assertOpen();
    this.#assertConfigured();
    if (this.#closing) throw new BridgeError('invalid_params', 'dingtalk_robot_closing');
    if (this.#outbox === undefined) {
      throw new BridgeError('method_failed', 'IM push outbox is not attached.');
    }
    if (!this.#state.registered || this.#state.expired || !this.#state.verified || this.#state.needsAdmin) {
      throw new BridgeError('dingtalk_robot_not_connected', 'DingTalk robot is not connected.');
    }
    if (this.#state.ownerStaffId === null) {
      throw new BridgeError('dingtalk_robot_waiting_hello', 'Send one message to the DingTalk robot first.');
    }
    return this.#outbox.deliver({
      channel: 'dingtalk_robot',
      deliveryId: input.deliveryId,
      text: input.text,
      contentKind: 'final',
      resolveTarget: async () => this.ownerStaffId(),
      port: this.pushPort(),
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#closingController.abort();
    this.#shutdownSignal?.removeEventListener('abort', this.#onShutdown);
    this.#login?.controller.abort();
    this.#stopHelloStream();
    await this.#login?.done;
    await this.#helloStream?.done;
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

  #persistState(): Promise<void> {
    return writeJsonAtomically(this.#stateFile, structuredClone(this.#state));
  }

  async #readCredentials(): Promise<DingtalkRobotCredentials | undefined> {
    const raw = await this.#secrets.get(this.#credentialName);
    if (raw === undefined) return undefined;
    try {
      const parsed = asRecord(JSON.parse(raw));
      const clientId = asTrimmed(parsed.clientId);
      const clientSecret = asTrimmed(parsed.clientSecret);
      return clientId && clientSecret ? { clientId, clientSecret } : undefined;
    } catch {
      return undefined;
    }
  }

  async #markExpired(): Promise<void> {
    let changed = false;
    await this.#exclusive(async () => {
      if (this.#state.registered && !this.#state.expired) {
        this.#state.expired = true;
        await this.#persistState();
        changed = true;
      }
    });
    if (changed) {
      this.#stopHelloStream();
      this.#changed();
    }
  }

  async #markNeedsAdmin(): Promise<void> {
    let changed = false;
    await this.#exclusive(async () => {
      if (!this.#state.registered) return;
      this.#state.needsAdmin = true;
      await this.#persistState();
      changed = true;
    });
    if (!changed) return;
    this.#stopHelloStream();
    if (!this.#closing) this.#onAuth({ state: 'needs_admin' });
    this.#changed();
  }

  #setAuth(controller: AbortController, auth: DingtalkRobotAuth): void {
    if (this.#login?.controller !== controller) return;
    this.#auth = auth;
    this.#onAuth(auth);
    this.#changed();
  }

  async #runRegistration(source: string, controller: AbortController, signal: AbortSignal): Promise<void> {
    let terminal: DingtalkRobotAuth | undefined;
    let startHello = false;
    try {
      const begin = await this.#client.beginRegistration(source, signal);
      signal.throwIfAborted();
      this.#setAuth(controller, {
        state: 'challenge',
        verificationUrl: begin.verificationUrl,
        ...(begin.userCode === undefined ? {} : { userCode: begin.userCode }),
      });

      const deadline = this.#now() + begin.expiresInSeconds * 1_000;
      const pollIntervalMs = begin.intervalSeconds * 1_000;
      let transientErrorSince: number | undefined;
      let credentials: DingtalkRobotCredentials | undefined;

      while (!signal.aborted && this.#now() < deadline) {
        await this.#sleep(pollIntervalMs, signal);
        signal.throwIfAborted();
        let polled;
        try {
          polled = await this.#client.pollRegistration(begin.deviceCode, signal);
          transientErrorSince = undefined;
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof DingtalkRegistrationError && error.needsAdmin) throw error;
          transientErrorSince ??= this.#now();
          if (this.#now() - transientErrorSince < this.#registrationTransientWindowMs) continue;
          throw error;
        }
        if (polled.status === 'WAITING') continue;
        if (polled.status === 'EXPIRED') {
          throw new DingtalkRegistrationError('DingTalk registration expired', { expired: true });
        }
        if (polled.status === 'NEEDS_ADMIN') {
          throw new DingtalkRegistrationError(polled.reason, { needsAdmin: true });
        }
        if (polled.status === 'FAIL') {
          throw new DingtalkRegistrationError(polled.reason);
        }
        credentials = polled.credentials;
        break;
      }

      if (signal.aborted) return;
      if (credentials === undefined) {
        throw new DingtalkRegistrationError('DingTalk registration timed out', { expired: true });
      }

      // R7: store secrets ONLY in OS credential store and persist `unverified` BEFORE probing.
      const saved = await this.#exclusive(async () => {
        if (signal.aborted) return false;
        await this.#secrets.set(this.#credentialName, JSON.stringify(credentials));
        this.#state = {
          ...emptyState(),
          registered: true,
          verified: false,
          expired: false,
          needsAdmin: false,
        };
        await this.#persistState();
        return true;
      });
      if (!saved) return;

      this.#setAuth(controller, { state: 'verifying' });
      try {
        await this.#client.probe(credentials, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof DingtalkNeedsAdminError) {
          await this.#exclusive(async () => {
            if (signal.aborted || !this.#state.registered) return;
            this.#state.needsAdmin = true;
            await this.#persistState();
          });
          terminal = { state: 'needs_admin' };
          return;
        }
        terminal = { state: 'failed', code: 'probe_failed' };
        return;
      }

      const verified = await this.#exclusive(async () => {
        if (signal.aborted || !this.#state.registered) return false;
        this.#state.verified = true;
        this.#state.needsAdmin = false;
        await this.#persistState();
        return true;
      });
      if (!verified) return;

      terminal = { state: 'waiting_hello' };
      startHello = true;
    } catch (error) {
      if (signal.aborted) {
        terminal = { state: 'cancelled' };
      } else if ((error instanceof DingtalkRegistrationError && error.needsAdmin) || error instanceof DingtalkNeedsAdminError) {
        await this.#exclusive(async () => {
          this.#state.needsAdmin = true;
          await this.#persistState();
        });
        terminal = { state: 'needs_admin' };
      } else {
        const expired = error instanceof DingtalkRegistrationError && error.expired;
        terminal = { state: 'failed', code: expired ? 'sign_in_expired' : 'sign_in_failed' };
      }
    } finally {
      if (this.#login?.controller === controller) {
        this.#login = undefined;
        this.#auth = undefined;
      }
      if (terminal !== undefined && !this.#closing) {
        this.#onAuth(terminal);
      }
      if (startHello && !this.#closing && this.#needsHelloStream()) {
        this.#startHelloStream();
      }
      this.#changed();
    }
  }

  #stopHelloStream(): void {
    this.#helloStream?.controller.abort();
  }

  #startHelloStream(): void {
    if (this.#closing || this.#helloStream !== undefined || !this.#needsHelloStream()) return;
    const controller = new AbortController();
    const signal = this.#signal(controller.signal);
    const stream = { controller, done: Promise.resolve() };
    this.#helloStream = stream;
    stream.done = this.#runHelloStream(controller, signal);
  }

  async #runHelloStream(controller: AbortController, signal: AbortSignal): Promise<void> {
    let backoffMs = this.#backoffInitialMs;
    let consecutiveErrorKey: string | undefined;
    let consecutiveErrorCount = 0;

    try {
      while (!signal.aborted && this.#needsHelloStream()) {
        const creds = await this.#readCredentials();
        if (creds === undefined) {
          await this.#markExpired();
          return;
        }

        let opened = false;
        try {
          const gateway = await this.#client.openStreamGateway(creds, signal);
          signal.throwIfAborted();
          const wsUrl = `${gateway.endpoint}?ticket=${encodeURIComponent(gateway.ticket)}`;
          await this.#consumeHelloSocket(wsUrl, signal, () => {
            opened = true;
            backoffMs = this.#backoffInitialMs;
            consecutiveErrorKey = undefined;
            consecutiveErrorCount = 0;
          });
          if (!this.#needsHelloStream() || signal.aborted) return;
        } catch (error) {
          if (signal.aborted || !this.#needsHelloStream()) return;
          if (error instanceof DingtalkNeedsAdminError) {
            await this.#markNeedsAdmin();
            return;
          }
          if (error instanceof DingtalkAuthError) {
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

        if (!signal.aborted && this.#needsHelloStream()) {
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
      if (this.#helloStream?.controller === controller) {
        this.#helloStream = undefined;
      }
    }
  }

  async #consumeHelloSocket(url: string, signal: AbortSignal, onOpen: () => void): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let socket: StreamWebSocketLike;
      try {
        socket = this.#createWebSocket(url);
      } catch (error) {
        reject(error);
        return;
      }

      const cleanup = () => {
        signal.removeEventListener('abort', handleAbort);
        socket.removeEventListener('open', handleOpen);
        socket.removeEventListener('message', handleMessage);
        socket.removeEventListener('error', handleError);
        socket.removeEventListener('close', handleClose);
      };

      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error !== undefined) reject(error);
        else resolve();
      };

      const handleAbort = () => {
        try { socket.close(1000, 'closing'); } catch { /* ignore */ }
        finish();
      };

      const handleOpen = () => {
        if (signal.aborted) {
          handleAbort();
          return;
        }
        onOpen();
      };

      const handleError = () => {
        try { socket.close(); } catch { /* ignore */ }
        finish(new Error('DingTalk Stream WebSocket error'));
      };

      const handleClose = () => {
        finish();
      };

      const handleMessage = (event: unknown) => {
        const raw = messageDataText(event);
        if (raw === undefined) return;
        void this.#handleStreamFrame(socket, raw, signal).then(bound => {
          if (bound) {
            try { socket.close(1000, 'owner_bound'); } catch { /* ignore */ }
            finish();
          }
        }).catch(() => {
          // Do not ACK a frame whose persistence failed; close so DingTalk redelivers cleanly.
          try { socket.close(1011, 'persist_failed'); } catch { /* ignore */ }
          finish(new Error('DingTalk Stream frame persistence failed'));
        });
      };

      signal.addEventListener('abort', handleAbort, { once: true });
      socket.addEventListener('open', handleOpen);
      socket.addEventListener('message', handleMessage);
      socket.addEventListener('error', handleError);
      socket.addEventListener('close', handleClose);
    });
  }

  /** Returns `true` when the owner's `senderStaffId` was persisted and ACKed so the Stage A hello stream should close. */
  async #handleStreamFrame(socket: StreamWebSocketLike, raw: string, signal: AbortSignal): Promise<boolean> {
    let frame: Record<string, unknown>;
    try {
      frame = asRecord(JSON.parse(raw));
    } catch {
      return false;
    }
    const type = asTrimmed(frame.type);
    const headers = asRecord(frame.headers);
    const topic = asTrimmed(headers.topic);

    if (type === 'SYSTEM') {
      if (topic === 'ping') {
        socket.send(JSON.stringify({ code: 200, headers, message: 'OK', data: frame.data }));
      } else if (topic === 'disconnect') {
        socket.send(JSON.stringify({ code: 200, headers, message: 'OK', data: frame.data }));
        socket.close(1000, 'server_disconnect');
      }
      return false;
    }

    if (type !== 'CALLBACK' || topic !== DINGTALK_TOPIC_ROBOT_MESSAGE) {
      return false;
    }

    const headerMessageId = asTrimmed(headers.messageId);
    let payload: Record<string, unknown>;
    if (typeof frame.data === 'string') {
      try {
        payload = asRecord(JSON.parse(frame.data));
      } catch {
        return false;
      }
    } else {
      payload = asRecord(frame.data);
    }

    const msgId = asTrimmed(payload.msgId);
    const conversationType = asTrimmed(payload.conversationType);
    const senderStaffId = asTrimmed(payload.senderStaffId);
    const senderId = asTrimmed(payload.senderId);
    const chatbotUserId = asTrimmed(payload.chatbotUserId);
    const isBot = payload.isBot === true || asTrimmed(payload.senderType).toLowerCase() === 'bot'
      || (chatbotUserId !== '' && (senderId === chatbotUserId || senderStaffId === chatbotUserId));

    const outcome = await this.#exclusive(async () => {
      if (signal.aborted || !this.#needsHelloStream()) return 'ignore' as const;

      // Deduplicate strictly by business `data.msgId` (persisted), NEVER protocol `headers.messageId` (#3223).
      if (msgId && this.#state.seenMsgIds.includes(msgId)) {
        return 'duplicate' as const;
      }

      const recordMsgId = () => {
        if (!msgId) return;
        this.#state.seenMsgIds.push(msgId);
        if (this.#state.seenMsgIds.length > MAX_SEEN_MSG_IDS) {
          this.#state.seenMsgIds.splice(0, this.#state.seenMsgIds.length - MAX_SEEN_MSG_IDS);
        }
      };

      const recordAudit = (code: DingtalkRobotAuditEntry['code']) => {
        this.#state.audit.push({ at: this.#now(), code, ...(msgId ? { msgId } : {}) });
        if (this.#state.audit.length > MAX_AUDIT_ENTRIES) {
          this.#state.audit.splice(0, this.#state.audit.length - MAX_AUDIT_ENTRIES);
        }
      };

      // R2 / R5 / R6 classification in exact §3 order (fail-closed when conversationType is unknown).
      const verifiedPrincipalId = isBot ? (senderId || senderStaffId) : senderStaffId;
      if (!verifiedPrincipalId || !msgId) {
        recordMsgId();
        recordAudit('unverified_sender');
        await this.#persistState();
        return 'audited' as const;
      }
      if (conversationType !== '1') {
        recordMsgId();
        recordAudit('group_unsupported');
        await this.#persistState();
        return 'audited' as const;
      }
      if (isBot) {
        recordMsgId();
        recordAudit('bot_audit');
        await this.#persistState();
        return 'audited' as const;
      }

      // Persist Owner binding + msgId dedup BEFORE acknowledging the Stream callback (#3223).
      recordMsgId();
      this.#state.ownerStaffId = senderStaffId;
      this.#state.chatbotUserId = chatbotUserId || null;
      this.#state.boundAt = this.#now();
      await this.#persistState();
      return 'bound' as const;
    });

    if (outcome === 'ignore') return false;

    if (headerMessageId) {
      socket.send(JSON.stringify({
        code: 200,
        headers: { contentType: 'application/json', messageId: headerMessageId },
        message: 'OK',
        data: JSON.stringify({ response: {} }),
      }));
    }

    if (outcome === 'bound') {
      if (!this.#closing) this.#onAuth({ state: 'succeeded' });
      this.#changed();
      return true;
    }
    return false;
  }
}
