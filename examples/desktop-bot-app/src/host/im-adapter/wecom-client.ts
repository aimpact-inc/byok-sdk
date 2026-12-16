/**
 * WeCom (企业微信) Stage A intelligent robot QR auth, `fetch_auth` probe, and WebSocket long-connection protocol client (#3223).
 *
 * Protocol wire formats follow the official MIT-licensed WeCom open-source stack:
 * - `@wecom/cli@1.3.6` (`WecomTeam/wecom-cli`, MIT): QR session create/poll (`work.weixin.qq.com/ai/qc/{generate,query_result}`)
 *   and SHA-256 signed `fetch_auth` bootstrap (`qyapi.weixin.qq.com/cgi-bin/aibot/cli/get_cli_config`).
 * - `@wecom/aibot-node-sdk@1.0.7` (`WecomTeam/aibot-node-sdk`, MIT): WebSocket long connection (`wss://openws.work.weixin.qq.com`),
 *   `aibot_subscribe`, bodyless `ping` heartbeats, `aibot_msg_callback`, `aibot_event_callback` (`disconnected_event`),
 *   and `aibot_send_msg`.
 *
 * Host invariants (`docs/host-im-adapter.md` R1–R7):
 * - Single connection per bot: `disconnected_event` fails closed without auto-reconnect.
 * - Heartbeat `ping` frames omit `body` completely.
 * - Per-conversation outbound rate limit: 30 messages/minute (sliding window).
 * - Timeout, socket drop, or server 5xx after writing a frame throws `WecomSendUncertainError` so the outbox records `unknown`
 *   without blind resend.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { ChannelPort } from '@byok-sdk/bot-collaboration/host-kit';
import { WECOM_ROBOT_LINK_ORIGINS } from '../../bridge/domains/wecom-robot.ts';
import type { StreamWebSocketFactory, StreamWebSocketLike } from './dingtalk-client.ts';

export const WECOM_QR_BASE_URL = 'https://work.weixin.qq.com';
export const WECOM_QYAPI_BASE_URL = 'https://qyapi.weixin.qq.com';
export const WECOM_DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';
export const WECOM_DEFAULT_QR_SOURCE = 'wecom_cli_external';

export const WECOM_WS_CMD = {
  SUBSCRIBE: 'aibot_subscribe',
  HEARTBEAT: 'ping',
  SEND_MSG: 'aibot_send_msg',
  MSG_CALLBACK: 'aibot_msg_callback',
  EVENT_CALLBACK: 'aibot_event_callback',
} as const;

export const WECOM_EVENT_DISCONNECTED = 'disconnected_event';
export const WECOM_HEARTBEAT_INTERVAL_MS = 30_000;
export const WECOM_MAX_MISSED_PONGS = 2;
export const WECOM_RATE_LIMIT_MAX_PER_MIN = 30;
export const WECOM_RATE_LIMIT_WINDOW_MS = 60_000;
export const WECOM_MAX_MARKDOWN_BYTES = 20_480;
export const WECOM_QR_POLL_INTERVAL_MS = 3_000;
export const WECOM_QR_POLL_TIMEOUT_MS = 300_000;

export function assertValidWecomQrSource(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new Error('WeCom QR registration source must not be empty');
  }
  return trimmed;
}

export class WecomAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WecomAuthError';
  }
}

export class WecomNeedsAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WecomNeedsAdminError';
  }
}

export class WecomQrError extends Error {
  readonly expired: boolean;
  readonly needsAdmin: boolean;
  constructor(message: string, options?: { readonly expired?: boolean; readonly needsAdmin?: boolean }) {
    super(message);
    this.name = 'WecomQrError';
    this.expired = options?.expired === true;
    this.needsAdmin = options?.needsAdmin === true;
  }
}

export class WecomSendUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WecomSendUncertainError';
  }
}

export class WecomDisconnectedElsewhereError extends Error {
  constructor(message = 'WeCom robot connection was replaced by another client') {
    super(message);
    this.name = 'WecomDisconnectedElsewhereError';
  }
}

export interface WecomRobotCredentials {
  readonly botId: string;
  readonly secret: string;
}

export interface WecomQrSession {
  readonly scode: string;
  readonly qrUrl: string;
  readonly pageUrl: string;
  readonly expiresInSeconds: number;
  readonly intervalSeconds: number;
}

export type WecomQrPollResult =
  | { readonly status: 'WAITING' }
  | { readonly status: 'EXPIRED' }
  | { readonly status: 'NEEDS_ADMIN'; readonly reason: string }
  | { readonly status: 'FAIL'; readonly reason: string }
  | { readonly status: 'SUCCESS'; readonly credentials: WecomRobotCredentials };

export interface WecomWsFrame {
  readonly cmd?: string;
  readonly headers?: {
    readonly req_id?: string;
    readonly [key: string]: unknown;
  };
  readonly body?: Record<string, unknown>;
  readonly errcode?: number | string;
  readonly errmsg?: string;
  readonly retry_after?: number | string;
  readonly retry_after_ms?: number;
}

export interface WecomRobotClientOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly qrBaseUrl?: string;
  readonly qyapiBaseUrl?: string;
  readonly wsUrl?: string;
  readonly allowedOrigins?: readonly string[];
  readonly createWebSocket?: StreamWebSocketFactory;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly randomHex?: (bytes: number) => string;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
}

function asTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function defaultRandomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function platCode(platform: NodeJS.Platform): 0 | 1 | 2 | 3 {
  if (platform === 'darwin') return 1;
  if (platform === 'win32') return 2;
  if (platform === 'linux') return 3;
  return 0;
}

function validateAllowedHttpsUrl(raw: string, allowedOrigins: readonly string[], label: string): string {
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new WecomQrError(`WeCom returned an invalid ${label}`);
  }
  if (!allowedOrigins.includes(parsed.origin)) {
    throw new WecomQrError(`WeCom ${label} origin is not allowed`);
  }
  return parsed.toString();
}

export function validateWecomWsUrl(wsUrl: string, allowInsecureLocal: boolean): string {
  const parsed = URL.parse(wsUrl);
  if (!parsed || parsed.username || parsed.password) {
    throw new Error('WeCom WebSocket URL is invalid');
  }
  if (parsed.protocol === 'wss:') return parsed.toString();
  if (allowInsecureLocal && parsed.protocol === 'ws:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.toString();
  }
  throw new Error('WeCom WebSocket URL must use wss://');
}

/** Exact `@wecom/cli@1.3.6` `auth/bootstrap.rs` signature: `sha256_hex(secret + bot_id + time + nonce)`. */
export function wecomFetchAuthSignature(secret: string, botId: string, timeSeconds: number, nonce: string): string {
  return createHash('sha256')
    .update(`${secret}${botId}${timeSeconds}${nonce}`, 'utf8')
    .digest('hex');
}

const WECOM_AUTH_ERRCODES = new Set(['40001', '40014', '41001', '42001', '853004', 'invalid_credential', 'invalid_secret', 'invalid_bot_id']);
const WECOM_AUTH_PATTERNS = /invalid credential|invalid secret|invalid bot_?id|invalid signature|bad signature|token expired|secret.*(?:invalid|error|expired)|凭证无效|签名错误/i;
const WECOM_NEEDS_ADMIN_ERRCODES = new Set(['48002', '60011', '853001', '853002', '853003', 'needs_admin', 'no_permission']);
const WECOM_NEEDS_ADMIN_PATTERNS = /no permission|permission denied|not authorized|admin.*(?:approv|enable|permission)|member.*allowlist|api forbidden|无权限|没有权限|权限管理|管理员|未开通|未开启|白名单|长连接权限|仅.*管理员|组织策略/i;
const WECOM_EXPIRED_PATTERNS = /expired|timeout|timed out|已过期|二维码过期|超时/i;
const WECOM_RETRYABLE_ERRCODES = new Set(['429', '45009', '45033', '853029', 'rate_limited']);
const WECOM_RETRYABLE_PATTERNS = /rate.?limit|freq|too many|quota|限流|频率/i;
const WECOM_UNCERTAIN_ERRCODES = new Set(['-1', '500', '502', '503', '504']);
const WECOM_UNCERTAIN_PATTERNS = /system busy|internal error|service unavailable|系统繁忙|内部错误/i;

export function isWecomAuthError(errcode: unknown, errmsg: unknown): boolean {
  const code = errcode === undefined || errcode === null ? '' : String(errcode).trim().toLowerCase();
  const msg = asTrimmed(errmsg);
  return (code !== '' && WECOM_AUTH_ERRCODES.has(code)) || WECOM_AUTH_PATTERNS.test(msg);
}

export function isWecomNeedsAdminError(errcode: unknown, errmsg: unknown): boolean {
  if (isWecomAuthError(errcode, errmsg)) return false;
  const code = errcode === undefined || errcode === null ? '' : String(errcode).trim().toLowerCase();
  const msg = asTrimmed(errmsg);
  return (code !== '' && WECOM_NEEDS_ADMIN_ERRCODES.has(code)) || WECOM_NEEDS_ADMIN_PATTERNS.test(msg);
}

function parseRetryAfterMs(frame: WecomWsFrame): number | undefined {
  if (typeof frame.retry_after_ms === 'number' && Number.isFinite(frame.retry_after_ms) && frame.retry_after_ms >= 0) {
    return Math.round(frame.retry_after_ms);
  }
  if (typeof frame.retry_after === 'number' && Number.isFinite(frame.retry_after) && frame.retry_after >= 0) {
    return Math.round(frame.retry_after * 1_000);
  }
  if (typeof frame.retry_after === 'string') {
    const seconds = Number(frame.retry_after.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  }
  return undefined;
}

async function readJsonBody(response: Response): Promise<JsonRecord> {
  try {
    return asRecord(await response.json());
  } catch {
    return {};
  }
}

export function messageDataText(event: unknown): string | undefined {
  const data = asRecord(event).data;
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return undefined;
}

/**
 * Classifies one `aibot_send_msg` ack frame per `docs/host-im-adapter.md` R3.
 * Server busy / 5xx / uncertain failures throw `WecomSendUncertainError` so the outbox marks `unknown`.
 */
export function classifyWecomSendAck(
  frame: WecomWsFrame,
  fallbackReqId: string,
): Awaited<ReturnType<ChannelPort['send']>> {
  const errcode = frame.errcode;
  const errmsg = asTrimmed(frame.errmsg);
  if (errcode === 0) {
    const body = asRecord(frame.body);
    const msgid = asTrimmed(body.msgid) || asTrimmed(body.msg_id) || fallbackReqId;
    return { result: 'accepted', platformMessageId: msgid };
  }
  if (errcode === undefined || errcode === null) {
    throw new WecomSendUncertainError('WeCom aibot_send_msg ack missing errcode');
  }
  const codeStr = String(errcode).trim();
  if (WECOM_UNCERTAIN_ERRCODES.has(codeStr) || WECOM_UNCERTAIN_PATTERNS.test(errmsg)) {
    throw new WecomSendUncertainError(`WeCom aibot_send_msg returned uncertain error ${codeStr}`);
  }
  const retryAfterMs = parseRetryAfterMs(frame);
  if (WECOM_RETRYABLE_ERRCODES.has(codeStr.toLowerCase()) || WECOM_RETRYABLE_PATTERNS.test(errmsg)) {
    return {
      result: 'rejected',
      code: codeStr || '429',
      retryable: true,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  return {
    result: 'rejected',
    code: codeStr || 'rejected',
    retryable: false,
  };
}

/**
 * Sliding-window per-conversation rate limiter enforcing WeCom's 30 messages/minute cap.
 * Checked BEFORE writing an `aibot_send_msg` frame to the wire so capped sends return a retryable rejection
 * with exact `retryAfterMs` rather than consuming wire attempts or violating WeCom limits.
 */
export class WecomConversationRateLimiter {
  readonly #maxPerWindow: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #timestamps = new Map<string, number[]>();

  constructor(options?: { readonly maxPerWindow?: number; readonly windowMs?: number; readonly now?: () => number }) {
    this.#maxPerWindow = options?.maxPerWindow ?? WECOM_RATE_LIMIT_MAX_PER_MIN;
    this.#windowMs = options?.windowMs ?? WECOM_RATE_LIMIT_WINDOW_MS;
    this.#now = options?.now ?? (() => Date.now());
  }

  tryConsume(conversationId: string): { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number } {
    const now = this.#now();
    const cutoff = now - this.#windowMs;
    const list = this.#timestamps.get(conversationId) ?? [];
    while (list.length > 0 && list[0]! <= cutoff) list.shift();
    if (list.length >= this.#maxPerWindow) {
      const oldest = list[0]!;
      const retryAfterMs = Math.max(1_000, oldest + this.#windowMs - now);
      return { allowed: false, retryAfterMs };
    }
    list.push(now);
    this.#timestamps.set(conversationId, list);
    return { allowed: true };
  }

  clear(): void {
    this.#timestamps.clear();
  }
}

export class WecomRobotClient {
  readonly #fetch: typeof globalThis.fetch;
  readonly #qrBaseUrl: string;
  readonly #qyapiBaseUrl: string;
  readonly #wsUrl: string;
  readonly #allowedOrigins: readonly string[];
  readonly #now: () => number;
  readonly #platform: NodeJS.Platform;
  readonly #randomHex: (bytes: number) => string;

  constructor(options: WecomRobotClientOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#qrBaseUrl = (options.qrBaseUrl ?? WECOM_QR_BASE_URL).replace(/\/+$/, '');
    this.#qyapiBaseUrl = (options.qyapiBaseUrl ?? WECOM_QYAPI_BASE_URL).replace(/\/+$/, '');
    const allowInsecureLocal = options.wsUrl !== undefined && options.wsUrl.startsWith('ws://');
    this.#wsUrl = validateWecomWsUrl(options.wsUrl ?? WECOM_DEFAULT_WS_URL, allowInsecureLocal);
    this.#allowedOrigins = options.allowedOrigins ?? WECOM_ROBOT_LINK_ORIGINS;
    this.#now = options.now ?? (() => Date.now());
    this.#platform = options.platform ?? process.platform;
    this.#randomHex = options.randomHex ?? defaultRandomHex;
  }

  get wsUrl(): string {
    return this.#wsUrl;
  }

  nextReqId(prefix: string): string {
    return `${prefix}_${this.#now()}_${this.#randomHex(4)}`;
  }

  /** Creates a QR authorization session (`@wecom/cli@1.3.6` `auth/qrcode.rs`). */
  async createQrSession(source: string = WECOM_DEFAULT_QR_SOURCE, signal: AbortSignal): Promise<WecomQrSession> {
    const validSource = assertValidWecomQrSource(source);
    const url = `${this.#qrBaseUrl}/ai/qc/generate?source=${encodeURIComponent(validSource)}&plat=${platCode(this.#platform)}`;
    const response = await this.#fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
      redirect: 'error',
    });
    const payload = await readJsonBody(response);
    if (!response.ok) {
      if (response.status === 403 || isWecomNeedsAdminError(payload.errcode, payload.errmsg)) {
        throw new WecomQrError('WeCom QR authorization requires organization admin permission', { needsAdmin: true });
      }
      throw new WecomQrError(`WeCom QR generate failed with HTTP ${response.status}`);
    }
    if (payload.errcode !== undefined && payload.errcode !== 0) {
      const errmsg = asTrimmed(payload.errmsg) || `errcode=${String(payload.errcode)}`;
      if (isWecomNeedsAdminError(payload.errcode, errmsg)) {
        throw new WecomQrError(errmsg, { needsAdmin: true });
      }
      throw new WecomQrError(`WeCom QR generate failed: ${errmsg}`);
    }
    const data = asRecord(payload.data);
    const scode = asTrimmed(data.scode);
    const rawAuthUrl = asTrimmed(data.auth_url);
    if (!scode || !rawAuthUrl) {
      throw new WecomQrError('WeCom QR generate response is incomplete');
    }
    const qrUrl = validateAllowedHttpsUrl(rawAuthUrl, this.#allowedOrigins, 'QR auth_url');
    const rawPageUrl = `${this.#qrBaseUrl}/ai/qc/gen?source=${encodeURIComponent(validSource)}&scode=${encodeURIComponent(scode)}`;
    const pageUrl = validateAllowedHttpsUrl(rawPageUrl, this.#allowedOrigins, 'QR page_url');
    return {
      scode,
      qrUrl,
      pageUrl,
      expiresInSeconds: WECOM_QR_POLL_TIMEOUT_MS / 1_000,
      intervalSeconds: WECOM_QR_POLL_INTERVAL_MS / 1_000,
    };
  }

  /** Polls QR scan result (`@wecom/cli@1.3.6` `auth/qrcode.rs`). */
  async pollQrSession(scode: string, signal: AbortSignal): Promise<WecomQrPollResult> {
    const url = `${this.#qrBaseUrl}/ai/qc/query_result?scode=${encodeURIComponent(scode)}`;
    const response = await this.#fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
      redirect: 'error',
    });
    const payload = await readJsonBody(response);
    if (!response.ok) {
      if (response.status === 403 || isWecomNeedsAdminError(payload.errcode, payload.errmsg)) {
        return { status: 'NEEDS_ADMIN', reason: asTrimmed(payload.errmsg) || `HTTP ${response.status}` };
      }
      throw new WecomQrError(`WeCom QR poll failed with HTTP ${response.status}`);
    }
    if (payload.errcode !== undefined && payload.errcode !== 0) {
      const errmsg = asTrimmed(payload.errmsg) || `errcode=${String(payload.errcode)}`;
      if (isWecomNeedsAdminError(payload.errcode, errmsg)) {
        return { status: 'NEEDS_ADMIN', reason: errmsg };
      }
      if (WECOM_EXPIRED_PATTERNS.test(errmsg)) {
        return { status: 'EXPIRED' };
      }
      return { status: 'FAIL', reason: errmsg };
    }
    const data = asRecord(payload.data);
    const status = asTrimmed(data.status).toLowerCase();
    if (status === 'success') {
      const botInfo = asRecord(data.bot_info);
      const botId = asTrimmed(botInfo.botid);
      const secret = asTrimmed(botInfo.secret);
      if (!botId || !secret) {
        throw new WecomQrError('WeCom QR scan succeeded without bot credentials');
      }
      return { status: 'SUCCESS', credentials: { botId, secret } };
    }
    if (status === 'expired' || status === 'timeout') {
      return { status: 'EXPIRED' };
    }
    const reason = asTrimmed(data.errmsg ?? data.reason ?? data.fail_reason);
    if (status === 'needs_admin' || status === 'forbidden' || isWecomNeedsAdminError(data.errcode, reason)) {
      return { status: 'NEEDS_ADMIN', reason: reason || status };
    }
    if (status === '' || status === 'waiting' || status === 'pending' || status === 'scanned' || status === 'creating') {
      return { status: 'WAITING' };
    }
    return { status: 'FAIL', reason: reason || status };
  }

  /**
   * Immediate `fetch_auth` credential probe (`@wecom/cli@1.3.6` `auth/bootstrap.rs`).
   * Signs `{ bot_id, time, nonce, signature, bind_source }` with SHA-256 and verifies WeCom returns a non-empty token.
   */
  async fetchAuth(creds: WecomRobotCredentials, signal: AbortSignal, bindSource: 1 | 2 = 2): Promise<{ readonly token: string }> {
    const time = Math.floor(this.#now() / 1_000);
    const nonce = this.nextReqId('cli');
    const signature = wecomFetchAuthSignature(creds.secret, creds.botId, time, nonce);
    const response = await this.#fetch(`${this.#qyapiBaseUrl}/cgi-bin/aibot/cli/get_cli_config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        bot_id: creds.botId,
        time,
        nonce,
        signature,
        bind_source: bindSource,
      }),
      signal,
      redirect: 'error',
    });
    const payload = await readJsonBody(response);
    if (!response.ok) {
      if (isWecomNeedsAdminError(payload.errcode, payload.errmsg)) {
        throw new WecomNeedsAdminError(asTrimmed(payload.errmsg) || `WeCom rejected organization permission (HTTP ${response.status})`);
      }
      if (response.status === 401 || response.status === 403 || isWecomAuthError(payload.errcode, payload.errmsg)) {
        throw new WecomAuthError(`WeCom rejected robot credentials (HTTP ${response.status})`);
      }
      throw new Error(`WeCom fetch_auth failed with HTTP ${response.status}`);
    }
    const errcode = payload.errcode;
    const errmsg = asTrimmed(payload.errmsg);
    if (errcode !== undefined && errcode !== 0) {
      if (isWecomNeedsAdminError(errcode, errmsg)) {
        throw new WecomNeedsAdminError(errmsg || `WeCom permission denied (errcode=${String(errcode)})`);
      }
      if (isWecomAuthError(errcode, errmsg)) {
        throw new WecomAuthError(`WeCom rejected robot credentials (errcode=${String(errcode)})`);
      }
      throw new Error(`WeCom fetch_auth failed (errcode=${String(errcode)}${errmsg ? `: ${errmsg}` : ''})`);
    }
    const token = asTrimmed(payload.token);
    if (!token) {
      throw new Error('WeCom fetch_auth succeeded without returning an access token');
    }
    return { token };
  }

  /** Builds the subscribe authentication frame (`@wecom/aibot-node-sdk@1.0.7` `ws.ts`). */
  buildSubscribeFrame(creds: WecomRobotCredentials): { readonly reqId: string; readonly frame: WecomWsFrame } {
    const reqId = this.nextReqId(WECOM_WS_CMD.SUBSCRIBE);
    return {
      reqId,
      frame: {
        cmd: WECOM_WS_CMD.SUBSCRIBE,
        headers: { req_id: reqId },
        body: {
          bot_id: creds.botId,
          secret: creds.secret,
        },
      },
    };
  }

  /**
   * Builds a bodyless heartbeat `ping` frame (`@wecom/aibot-node-sdk@1.0.7` `ws.ts`).
   * WeCom rejects `ping` frames that include a `body` field; keep `body` strictly absent.
   */
  buildPingFrame(): { readonly reqId: string; readonly frame: { readonly cmd: 'ping'; readonly headers: { readonly req_id: string } } } {
    const reqId = this.nextReqId(WECOM_WS_CMD.HEARTBEAT);
    return {
      reqId,
      frame: {
        cmd: WECOM_WS_CMD.HEARTBEAT,
        headers: { req_id: reqId },
      },
    };
  }

  /** Builds a Stage A final-only proactive `aibot_send_msg` markdown push frame (`chat_type: 1` for 1:1 DM). */
  buildSendMessageFrame(input: { readonly chatId: string; readonly content: string }): { readonly reqId: string; readonly frame: WecomWsFrame } {
    const reqId = this.nextReqId(WECOM_WS_CMD.SEND_MSG);
    return {
      reqId,
      frame: {
        cmd: WECOM_WS_CMD.SEND_MSG,
        headers: { req_id: reqId },
        body: {
          chatid: input.chatId,
          chat_type: 1,
          msgtype: 'markdown',
          markdown: { content: input.content },
        },
      },
    };
  }
}

export interface WecomActiveTransport {
  isUsedElsewhere(): boolean;
  sendFrameAndWaitAck(
    chatId: string,
    content: string,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<ChannelPort['send']>>>;
}

/**
 * Creates a `ChannelPort` for Stage A WeCom outbound push (`aibot_send_msg`).
 * Enforces push-route-only delivery, body validation (<=20,480 UTF-8 bytes, no NUL),
 * single-connection `used_elsewhere` fail-closed, and 30 msg/min per-conversation rate limiting.
 */
export function createWecomRobotPushPort(
  transport: WecomActiveTransport,
  rateLimiter: WecomConversationRateLimiter,
  options?: { readonly readback?: ChannelPort['readback'] },
): ChannelPort {
  return {
    async send(input, signal) {
      if (input.route.kind !== 'push') {
        return { result: 'rejected', code: 'reply_route_unsupported', retryable: false };
      }
      const chatId = input.route.target.trim();
      if (!chatId) {
        return { result: 'rejected', code: 'invalid_target', retryable: false };
      }
      if (!input.body.trim() || input.body.includes('\0')) {
        return { result: 'rejected', code: 'invalid_body', retryable: false };
      }
      if (Buffer.byteLength(input.body, 'utf8') > WECOM_MAX_MARKDOWN_BYTES) {
        return { result: 'rejected', code: 'body_too_large', retryable: false };
      }
      if (transport.isUsedElsewhere()) {
        return { result: 'rejected', code: 'used_elsewhere', retryable: false };
      }
      const rate = rateLimiter.tryConsume(chatId);
      if (!rate.allowed) {
        return { result: 'rejected', code: 'rate_limited', retryable: true, retryAfterMs: rate.retryAfterMs };
      }
      return transport.sendFrameAndWaitAck(chatId, input.body, signal);
    },
    ...(options?.readback === undefined ? {} : { readback: options.readback }),
  };
}

/**
 * Lightweight standalone WebSocket sender wrapping a `StreamWebSocketLike` for `WecomRobotService` and contract tests.
 * Handles `aibot_subscribe`, bodyless `ping`, `disconnected_event` fail-closed, and `aibot_send_msg` ack correlation.
 */
export class WecomLiveSocket {
  readonly #socket: StreamWebSocketLike;
  readonly #client: WecomRobotClient;
  readonly #creds: WecomRobotCredentials;
  readonly #heartbeatIntervalMs: number;
  readonly #maxMissedPongs: number;
  readonly #onMessageCallback?: (frame: WecomWsFrame) => Promise<void> | void;
  readonly #onDisconnectedElsewhere?: () => void;

  readonly #pendingAcks = new Map<string, {
    resolve: (frame: WecomWsFrame) => void;
    reject: (error: unknown) => void;
  }>();
  readonly #readyPromise: Promise<void>;
  readonly #closedPromise: Promise<void>;
  #resolveReady!: () => void;
  #rejectReady!: (error: unknown) => void;
  #resolveClosed!: () => void;
  #authenticated = false;
  #closed = false;
  #usedElsewhere = false;
  #subscribeReqId: string | undefined;
  #missedPongs = 0;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  readonly #onOpen: () => void;
  readonly #onMessage: (event: unknown) => void;
  readonly #onError: () => void;
  readonly #onClose: () => void;

  constructor(options: {
    readonly socket: StreamWebSocketLike;
    readonly client: WecomRobotClient;
    readonly creds: WecomRobotCredentials;
    readonly heartbeatIntervalMs?: number;
    readonly maxMissedPongs?: number;
    readonly onMessageCallback?: (frame: WecomWsFrame) => Promise<void> | void;
    readonly onDisconnectedElsewhere?: () => void;
  }) {
    this.#socket = options.socket;
    this.#client = options.client;
    this.#creds = options.creds;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? WECOM_HEARTBEAT_INTERVAL_MS;
    this.#maxMissedPongs = options.maxMissedPongs ?? WECOM_MAX_MISSED_PONGS;
    this.#onMessageCallback = options.onMessageCallback;
    this.#onDisconnectedElsewhere = options.onDisconnectedElsewhere;

    this.#readyPromise = new Promise<void>((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    // Avoid unhandled rejection if caller awaits closed instead of ready.
    this.#readyPromise.catch(() => {});
    this.#closedPromise = new Promise<void>(resolve => {
      this.#resolveClosed = resolve;
    });

    this.#onOpen = () => {
      if (this.#closed) return;
      const { reqId, frame } = this.#client.buildSubscribeFrame(this.#creds);
      this.#subscribeReqId = reqId;
      try {
        this.#socket.send(JSON.stringify(frame));
      } catch (error) {
        this.#failClose(error instanceof Error ? error : new Error(String(error)));
      }
    };

    this.#onMessage = (event: unknown) => {
      const raw = messageDataText(event);
      if (raw === undefined) return;
      let frame: WecomWsFrame;
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
        frame = parsed as WecomWsFrame;
      } catch {
        return;
      }
      this.#handleFrame(frame);
    };

    this.#onError = () => {
      this.#failClose(new Error('WeCom WebSocket connection error'));
    };

    this.#onClose = () => {
      this.#failClose(new WecomSendUncertainError('WeCom WebSocket closed'));
    };

    this.#socket.addEventListener('open', this.#onOpen);
    this.#socket.addEventListener('message', this.#onMessage);
    this.#socket.addEventListener('error', this.#onError);
    this.#socket.addEventListener('close', this.#onClose);
  }

  get isAuthenticated(): boolean {
    return this.#authenticated && !this.#closed && !this.#usedElsewhere;
  }

  get usedElsewhere(): boolean {
    return this.#usedElsewhere;
  }

  get closed(): Promise<void> {
    return this.#closedPromise;
  }

  waitUntilReady(signal: AbortSignal): Promise<void> {
    if (this.#authenticated && !this.#closed) return Promise.resolve();
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      this.#readyPromise.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  /** Sends one `aibot_send_msg` frame and waits for its correlated ack (or throws `WecomSendUncertainError`). */
  async sendMessage(
    chatId: string,
    content: string,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<ChannelPort['send']>>> {
    if (this.#usedElsewhere) {
      return { result: 'rejected', code: 'used_elsewhere', retryable: false };
    }
    if (!this.isAuthenticated) {
      return { result: 'rejected', code: 'not_connected', retryable: false };
    }
    if (signal.aborted) {
      throw new WecomSendUncertainError('WeCom send aborted before dispatch');
    }
    const { reqId, frame } = this.#client.buildSendMessageFrame({ chatId, content });

    let onAbort!: () => void;
    const ackPromise = new Promise<WecomWsFrame>((resolve, reject) => {
      onAbort = () => {
        this.#pendingAcks.delete(reqId);
        reject(new WecomSendUncertainError('WeCom aibot_send_msg timed out waiting for ack'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#pendingAcks.set(reqId, {
        resolve: ack => {
          signal.removeEventListener('abort', onAbort);
          resolve(ack);
        },
        reject: error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
    });

    try {
      this.#socket.send(JSON.stringify(frame));
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      this.#pendingAcks.delete(reqId);
      ackPromise.catch(() => {});
      throw new WecomSendUncertainError(
        `WeCom aibot_send_msg write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const ack = await ackPromise;
    return classifyWecomSendAck(ack, reqId);
  }

  close(code = 1000, reason = 'closing'): void {
    this.#failClose(new WecomSendUncertainError(`WeCom WebSocket closed (${reason})`), code, reason);
  }

  #handleFrame(frame: WecomWsFrame): void {
    const cmd = asTrimmed(frame.cmd);
    const reqId = asTrimmed(frame.headers?.req_id);

    if (cmd === WECOM_WS_CMD.MSG_CALLBACK) {
      void Promise.resolve(this.#onMessageCallback?.(frame)).catch(() => {});
      return;
    }

    if (cmd === WECOM_WS_CMD.EVENT_CALLBACK) {
      const event = asRecord(asRecord(frame.body).event);
      const eventType = asTrimmed(event.eventtype);
      if (eventType === WECOM_EVENT_DISCONNECTED) {
        this.#usedElsewhere = true;
        this.#failClose(new WecomDisconnectedElsewhereError(), 1000, 'disconnected_event');
        this.#onDisconnectedElsewhere?.();
        return;
      }
      return;
    }

    // Subscribe response frame.
    if (this.#subscribeReqId !== undefined && reqId === this.#subscribeReqId) {
      this.#subscribeReqId = undefined;
      if (frame.errcode === 0) {
        this.#authenticated = true;
        this.#missedPongs = 0;
        this.#startHeartbeat();
        this.#resolveReady();
      } else if (isWecomNeedsAdminError(frame.errcode, frame.errmsg)) {
        this.#failClose(new WecomNeedsAdminError(asTrimmed(frame.errmsg) || `WeCom permission denied (errcode=${String(frame.errcode)})`));
      } else if (isWecomAuthError(frame.errcode, frame.errmsg)) {
        this.#failClose(new WecomAuthError(`WeCom subscribe rejected credentials (errcode=${String(frame.errcode)})`));
      } else {
        this.#failClose(new Error(`WeCom subscribe failed (errcode=${String(frame.errcode)})`));
      }
      return;
    }

    // Heartbeat pong response frame.
    if (reqId.startsWith(WECOM_WS_CMD.HEARTBEAT)) {
      if (frame.errcode === 0) {
        this.#missedPongs = 0;
      }
      return;
    }

    // Correlated `aibot_send_msg` ack frame.
    if (reqId && this.#pendingAcks.has(reqId)) {
      const pending = this.#pendingAcks.get(reqId)!;
      this.#pendingAcks.delete(reqId);
      pending.resolve(frame);
    }
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat();
    if (this.#heartbeatIntervalMs <= 0) return;
    this.#heartbeatTimer = setInterval(() => {
      if (this.#closed || !this.#authenticated) return;
      if (this.#missedPongs >= this.#maxMissedPongs) {
        this.#failClose(new Error('WeCom heartbeat missed too many pongs'), 1001, 'heartbeat_timeout');
        return;
      }
      this.#missedPongs += 1;
      const { frame } = this.#client.buildPingFrame();
      try {
        this.#socket.send(JSON.stringify(frame));
      } catch {
        this.#failClose(new Error('WeCom heartbeat send failed'));
      }
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer.unref?.();
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
  }

  #failClose(error: Error, code?: number, reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#authenticated = false;
    this.#stopHeartbeat();
    this.#socket.removeEventListener('open', this.#onOpen);
    this.#socket.removeEventListener('message', this.#onMessage);
    this.#socket.removeEventListener('error', this.#onError);
    this.#socket.removeEventListener('close', this.#onClose);
    try {
      this.#socket.close(code, reason);
    } catch {
      // Ignore already-closed sockets.
    }
    this.#rejectReady(error);
    const uncertain = error instanceof WecomSendUncertainError
      ? error
      : new WecomSendUncertainError(error.message);
    for (const pending of this.#pendingAcks.values()) {
      pending.reject(uncertain);
    }
    this.#pendingAcks.clear();
    this.#resolveClosed();
  }
}
