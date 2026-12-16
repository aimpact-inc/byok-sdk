import type { ChannelPort } from '@byok-sdk/bot-collaboration/host-kit';
import { DINGTALK_ROBOT_LINK_ORIGINS } from '../../bridge/domains/dingtalk-robot.ts';

export const DINGTALK_OAPI_BASE_URL = 'https://oapi.dingtalk.com';
export const DINGTALK_API_BASE_URL = 'https://api.dingtalk.com';
export const DINGTALK_TOPIC_ROBOT_MESSAGE = '/v1.0/im/bot/messages/get';

/**
 * Borrowed third-party registration sources that this Host refuses fail-closed (#3223, #3062).
 * Brands must supply their own DingTalk-issued `source` value in `brand.config.ts`.
 */
const FORBIDDEN_REGISTRATION_SOURCES = new Set(['openclaw', 'ding_dws_claw']);

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const GATEWAY_OPEN_TIMEOUT_MS = 15_000;

export function assertValidDingtalkRegistrationSource(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new Error('DingTalk registration source must not be empty');
  }
  if (FORBIDDEN_REGISTRATION_SOURCES.has(trimmed.toLowerCase())) {
    throw new Error(`DingTalk registration source "${trimmed}" is forbidden; supply a brand-owned source`);
  }
  return trimmed;
}

export class DingtalkAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DingtalkAuthError';
  }
}

export class DingtalkNeedsAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DingtalkNeedsAdminError';
  }
}

export class DingtalkRegistrationError extends Error {
  readonly expired: boolean;
  readonly needsAdmin: boolean;
  constructor(message: string, options?: { readonly expired?: boolean; readonly needsAdmin?: boolean }) {
    super(message);
    this.name = 'DingtalkRegistrationError';
    this.expired = options?.expired === true;
    this.needsAdmin = options?.needsAdmin === true;
  }
}

export class DingtalkSendUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DingtalkSendUncertainError';
  }
}

export interface DingtalkRobotCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface DingtalkRegistrationBegin {
  readonly deviceCode: string;
  readonly verificationUrl: string;
  readonly userCode?: string;
  readonly expiresInSeconds: number;
  readonly intervalSeconds: number;
}

export type DingtalkRegistrationPollResult =
  | { readonly status: 'WAITING' }
  | { readonly status: 'EXPIRED' }
  | { readonly status: 'NEEDS_ADMIN'; readonly reason: string }
  | { readonly status: 'FAIL'; readonly reason: string }
  | { readonly status: 'SUCCESS'; readonly credentials: DingtalkRobotCredentials };

export interface DingtalkStreamGatewayEndpoint {
  readonly endpoint: string;
  readonly ticket: string;
}

/** Minimal WebSocket contract compatible with Node 24's built-in `globalThis.WebSocket` and offline fakes. */
export interface StreamWebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void;
  removeEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void;
}

export type StreamWebSocketFactory = (url: string) => StreamWebSocketLike;

export interface DingtalkRobotClientOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly oapiBaseUrl?: string;
  readonly apiBaseUrl?: string;
  readonly allowedOrigins?: readonly string[];
  readonly now?: () => number;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseRetryAfterHeader(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - nowMs);
  return undefined;
}

function validateVerificationUrl(raw: string, allowedOrigins: readonly string[]): string {
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new DingtalkRegistrationError('DingTalk returned an invalid verification URL');
  }
  if (!allowedOrigins.includes(parsed.origin)) {
    throw new DingtalkRegistrationError('DingTalk verification URL origin is not allowed');
  }
  return parsed.toString();
}

function validateStreamEndpoint(endpoint: string, allowInsecureLocal: boolean): string {
  const parsed = URL.parse(endpoint);
  if (!parsed || parsed.username || parsed.password) {
    throw new Error('DingTalk returned an invalid Stream WebSocket endpoint');
  }
  if (parsed.protocol === 'wss:') return parsed.toString();
  if (allowInsecureLocal && parsed.protocol === 'ws:') return parsed.toString();
  throw new Error('DingTalk Stream endpoint must use wss://');
}

const INVALID_AUTH_CODES = new Set([
  'InvalidAuthentication',
  'invalidAppKey',
  'invalidAppSecret',
  'InvalidClient',
  'appKey.invalid',
  'appSecret.invalid',
]);

const DINGTALK_NEEDS_ADMIN_CODES = new Set([
  'needs_admin',
  'no_permission',
  'access_denied',
  'admin_approval_required',
  'org_admin_required',
  'forbidden.accessdenied.accesspolicy',
]);
const DINGTALK_NEEDS_ADMIN_PATTERNS = /needs_admin|no permission|permission denied|admin.*(?:approv|enable|permission)|not.*admin|cli.*access|无权限|没有权限|管理员|未开通|未开启|未获得.*授权|审批/i;

export function isDingtalkNeedsAdminError(code: unknown, message: unknown): boolean {
  const codeStr = code === undefined || code === null ? '' : String(code).trim();
  if (INVALID_AUTH_CODES.has(codeStr)) return false;
  const lower = codeStr.toLowerCase();
  const msg = asTrimmedString(message);
  return (lower !== '' && DINGTALK_NEEDS_ADMIN_CODES.has(lower)) || DINGTALK_NEEDS_ADMIN_PATTERNS.test(msg);
}

async function readJsonBody(response: Response): Promise<JsonRecord> {
  try {
    return asRecord(await response.json());
  } catch {
    return {};
  }
}

export class DingtalkRobotClient {
  readonly #fetch: typeof globalThis.fetch;
  readonly #oapiBaseUrl: string;
  readonly #apiBaseUrl: string;
  readonly #allowedOrigins: readonly string[];
  readonly #allowInsecureLocalWs: boolean;
  readonly #now: () => number;
  readonly #tokenCache = new Map<string, { readonly token: string; readonly expiresAt: number }>();

  constructor(options: DingtalkRobotClientOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#oapiBaseUrl = (options.oapiBaseUrl ?? DINGTALK_OAPI_BASE_URL).replace(/\/+$/, '');
    this.#apiBaseUrl = (options.apiBaseUrl ?? DINGTALK_API_BASE_URL).replace(/\/+$/, '');
    this.#allowedOrigins = options.allowedOrigins ?? DINGTALK_ROBOT_LINK_ORIGINS;
    this.#allowInsecureLocalWs = options.apiBaseUrl !== undefined && options.apiBaseUrl.startsWith('http://');
    this.#now = options.now ?? (() => Date.now());
  }

  clearTokenCache(clientId?: string): void {
    if (clientId === undefined) this.#tokenCache.clear();
    else this.#tokenCache.delete(clientId);
  }

  async beginRegistration(source: string, signal: AbortSignal): Promise<DingtalkRegistrationBegin> {
    const validSource = assertValidDingtalkRegistrationSource(source);
    const initData = await this.#postRegistration('/app/registration/init', { source: validSource }, signal);
    const nonce = asTrimmedString(initData.nonce);
    if (!nonce) throw new DingtalkRegistrationError('DingTalk registration init did not return a nonce');

    const beginData = await this.#postRegistration('/app/registration/begin', { nonce }, signal);
    const deviceCode = asTrimmedString(beginData.device_code);
    const rawUrl = asTrimmedString(beginData.verification_uri_complete);
    if (!deviceCode || !rawUrl) {
      throw new DingtalkRegistrationError('DingTalk registration begin response is incomplete');
    }
    const verificationUrl = validateVerificationUrl(rawUrl, this.#allowedOrigins);
    const userCode = asTrimmedString(beginData.user_code) || undefined;
    const rawExpires = Number(beginData.expires_in ?? 600);
    const rawInterval = Number(beginData.interval ?? 3);
    return {
      deviceCode,
      verificationUrl,
      ...(userCode === undefined ? {} : { userCode }),
      expiresInSeconds: Number.isFinite(rawExpires) && rawExpires > 0 ? Math.min(Math.round(rawExpires), 7_200) : 600,
      intervalSeconds: Number.isFinite(rawInterval) && rawInterval > 0 ? Math.max(Math.round(rawInterval), 1) : 3,
    };
  }

  async pollRegistration(deviceCode: string, signal: AbortSignal): Promise<DingtalkRegistrationPollResult> {
    const data = await this.#postRegistration('/app/registration/poll', { device_code: deviceCode }, signal);
    const status = asTrimmedString(data.status).toUpperCase();
    if (status === 'WAITING' || status === 'CREATING') return { status: 'WAITING' };
    if (status === 'EXPIRED') return { status: 'EXPIRED' };
    if (status === 'SUCCESS') {
      const clientId = asTrimmedString(data.client_id);
      const clientSecret = asTrimmedString(data.client_secret);
      if (!clientId || !clientSecret) {
        throw new DingtalkRegistrationError('DingTalk registration succeeded without credentials');
      }
      return { status: 'SUCCESS', credentials: { clientId, clientSecret } };
    }
    const reason = asTrimmedString(data.fail_reason) || asTrimmedString(data.errmsg) || status || 'UNKNOWN';
    if (status === 'NEEDS_ADMIN' || status === 'NO_PERMISSION' || isDingtalkNeedsAdminError(data.fail_code ?? data.errcode ?? status, reason)) {
      return { status: 'NEEDS_ADMIN', reason };
    }
    return {
      status: 'FAIL',
      reason,
    };
  }

  async getAccessToken(creds: DingtalkRobotCredentials, signal: AbortSignal, forceRefresh = false): Promise<string> {
    const now = this.#now();
    if (!forceRefresh) {
      const cached = this.#tokenCache.get(creds.clientId);
      if (cached !== undefined && cached.expiresAt > now + TOKEN_REFRESH_MARGIN_MS) {
        return cached.token;
      }
    }
    const response = await this.#fetch(`${this.#apiBaseUrl}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ appKey: creds.clientId, appSecret: creds.clientSecret }),
      signal,
      redirect: 'error',
    });
    const data = await readJsonBody(response);
    if (!response.ok) {
      const code = asTrimmedString(data.code);
      const message = asTrimmedString(data.message);
      if (isDingtalkNeedsAdminError(code, message)) {
        throw new DingtalkNeedsAdminError(message || `DingTalk organization policy blocked robot access (${code || `HTTP ${response.status}`})`);
      }
      if (response.status === 401 || response.status === 403 || INVALID_AUTH_CODES.has(code)) {
        this.#tokenCache.delete(creds.clientId);
        throw new DingtalkAuthError(`DingTalk rejected robot credentials (HTTP ${response.status}${code ? ` ${code}` : ''})`);
      }
      throw new Error(`DingTalk accessToken failed with HTTP ${response.status}`);
    }
    const token = asTrimmedString(data.accessToken);
    if (!token) throw new Error('DingTalk accessToken response missing accessToken');
    const expireInSec = Number(data.expireIn ?? 7_200);
    const ttlMs = Number.isFinite(expireInSec) && expireInSec > 0 ? expireInSec * 1_000 : 7_200_000;
    this.#tokenCache.set(creds.clientId, { token, expiresAt: now + ttlMs });
    return token;
  }

  async openStreamGateway(creds: DingtalkRobotCredentials, signal: AbortSignal): Promise<DingtalkStreamGatewayEndpoint> {
    const openSignal = AbortSignal.any([signal, AbortSignal.timeout(GATEWAY_OPEN_TIMEOUT_MS)]);
    const response = await this.#fetch(`${this.#apiBaseUrl}/v1.0/gateway/connections/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        ua: 'byok-desktop-host/stage-a',
        subscriptions: [{ type: 'CALLBACK', topic: DINGTALK_TOPIC_ROBOT_MESSAGE }],
      }),
      signal: openSignal,
      redirect: 'error',
    });
    const data = await readJsonBody(response);
    if (!response.ok) {
      const code = asTrimmedString(data.code);
      const message = asTrimmedString(data.message);
      if (isDingtalkNeedsAdminError(code, message)) {
        throw new DingtalkNeedsAdminError(message || `DingTalk Stream gateway requires organization admin permission (${code || `HTTP ${response.status}`})`);
      }
      if (response.status === 401 || response.status === 403 || INVALID_AUTH_CODES.has(code)) {
        this.#tokenCache.delete(creds.clientId);
        throw new DingtalkAuthError(`DingTalk Stream gateway rejected credentials (HTTP ${response.status})`);
      }
      throw new Error(`DingTalk Stream gateway open failed with HTTP ${response.status}`);
    }
    const endpoint = asTrimmedString(data.endpoint);
    const ticket = asTrimmedString(data.ticket);
    if (!endpoint || !ticket) {
      throw new Error('DingTalk Stream gateway response missing endpoint or ticket');
    }
    return {
      endpoint: validateStreamEndpoint(endpoint, this.#allowInsecureLocalWs),
      ticket,
    };
  }

  /**
   * Real platform probe required by `docs/host-im-adapter.md` R7 before moving out of `unverified`.
   * Proves both OpenAPI `accessToken` issuance (`oToMessages/batchSend`) and Stream gateway acceptance.
   */
  async probe(creds: DingtalkRobotCredentials, signal: AbortSignal): Promise<void> {
    await this.getAccessToken(creds, signal, true);
    await this.openStreamGateway(creds, signal);
  }

  /**
   * Sends one final text message to the owner's `staffId` via `oToMessages/batchSend`.
   * DingTalk `batchSend` has no idempotency key, so timeouts, 5xx, network errors, or missing `processQueryKey` throw
   * and leave the delivery `unknown` without blind retry.
   */
  async sendToOwner(
    creds: DingtalkRobotCredentials,
    input: { readonly staffId: string; readonly text: string },
    signal: AbortSignal,
    options?: { readonly onAuthExpired?: () => void },
  ): Promise<Awaited<ReturnType<ChannelPort['send']>>> {
    let token: string;
    try {
      token = await this.getAccessToken(creds, signal);
    } catch (error) {
      if (error instanceof DingtalkAuthError) {
        options?.onAuthExpired?.();
        return { result: 'rejected', code: 'auth_expired', retryable: false };
      }
      throw error;
    }

    const response = await this.#fetch(`${this.#apiBaseUrl}/v1.0/robot/oToMessages/batchSend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-acs-dingtalk-access-token': token,
      },
      body: JSON.stringify({
        robotCode: creds.clientId,
        userIds: [input.staffId],
        msgKey: 'sampleText',
        msgParam: JSON.stringify({ content: input.text }),
      }),
      signal,
      redirect: 'error',
    });

    const data = await readJsonBody(response);
    if (response.status === 401) {
      this.#tokenCache.delete(creds.clientId);
      return { result: 'rejected', code: 'auth_token_expired', retryable: true };
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'), this.#now());
      return {
        result: 'rejected',
        code: asTrimmedString(data.code) || '429',
        retryable: true,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
    }
    if (response.status >= 400 && response.status < 500) {
      const code = asTrimmedString(data.code) || `http_${response.status}`;
      if (response.status === 403 && INVALID_AUTH_CODES.has(code)) {
        this.#tokenCache.delete(creds.clientId);
        options?.onAuthExpired?.();
      }
      return { result: 'rejected', code, retryable: false };
    }
    if (!response.ok) {
      throw new DingtalkSendUncertainError(`DingTalk batchSend returned HTTP ${response.status}`);
    }

    const flowControlled = Array.isArray(data.flowControlledStaffIdList) ? data.flowControlledStaffIdList : [];
    if (flowControlled.includes(input.staffId)) {
      return { result: 'rejected', code: 'flow_controlled', retryable: true };
    }
    const invalidStaff = Array.isArray(data.invalidStaffIdList) ? data.invalidStaffIdList : [];
    if (invalidStaff.includes(input.staffId)) {
      return { result: 'rejected', code: 'invalid_staff_id', retryable: false };
    }
    const queryKey = asTrimmedString(data.processQueryKey);
    if (!queryKey) {
      throw new DingtalkSendUncertainError('DingTalk batchSend succeeded without processQueryKey');
    }
    return { result: 'accepted', platformMessageId: queryKey };
  }

  async #postRegistration(pathname: string, body: JsonRecord, signal: AbortSignal): Promise<JsonRecord> {
    const response = await this.#fetch(`${this.#oapiBaseUrl}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    const data = await readJsonBody(response);
    if (!response.ok) {
      const errmsg = asTrimmedString(data.errmsg ?? data.message);
      const needsAdmin = response.status === 403 || isDingtalkNeedsAdminError(data.errcode ?? data.code, errmsg);
      throw new DingtalkRegistrationError(
        `DingTalk registration ${pathname} failed with HTTP ${response.status}`,
        ...(needsAdmin ? [{ needsAdmin: true }] : []),
      );
    }
    const errcode = data.errcode;
    if (errcode !== undefined && errcode !== 0) {
      const errmsg = asTrimmedString(data.errmsg) || 'unknown error';
      const needsAdmin = isDingtalkNeedsAdminError(errcode, errmsg);
      throw new DingtalkRegistrationError(
        `DingTalk registration ${pathname} failed: ${errmsg} (errcode=${String(errcode)})`,
        ...(needsAdmin ? [{ needsAdmin: true }] : []),
      );
    }
    return data;
  }
}

export function createDingtalkRobotPushPort(
  client: DingtalkRobotClient,
  readCredentials: () => Promise<DingtalkRobotCredentials | undefined>,
  options?: {
    readonly onAuthExpired?: () => void;
    readonly readback?: ChannelPort['readback'];
  },
): ChannelPort {
  return {
    async send(input, signal) {
      if (input.route.kind !== 'push') {
        return { result: 'rejected', code: 'reply_route_unsupported', retryable: false };
      }
      const staffId = input.route.target.trim();
      if (!staffId) {
        return { result: 'rejected', code: 'invalid_target', retryable: false };
      }
      if (!input.body.trim() || input.body.includes('\0')) {
        return { result: 'rejected', code: 'invalid_body', retryable: false };
      }
      const creds = await readCredentials();
      if (creds === undefined) {
        return { result: 'rejected', code: 'not_connected', retryable: false };
      }
      return client.sendToOwner(creds, { staffId, text: input.body }, signal, options);
    },
    ...(options?.readback === undefined ? {} : { readback: options.readback }),
  };
}
