import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { inspect } from 'node:util';
import { digest, type AttemptId, type Digest } from '@byok-sdk/kernel';
import { MAX_SECRET_BYTES } from '@byok-sdk/platform';
import {
  GRANTABLE_MCP_SERVER_NAME,
  MCP_MAX_FRAME_BYTES,
} from '@byok-sdk/runtime';
import {
  McpStdioClient,
  compareCodeUnits,
  qualifiedMcpToolName,
} from '@byok-sdk/runtime/internal';
import type { ToolsetId } from '@byok-sdk/wire';
import {
  Client,
  LATEST_PROTOCOL_VERSION,
  StreamableHTTPClientTransport,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthTokens as McpOAuthTokens,
} from '@modelcontextprotocol/client';
import {
  createHostMcpPermissions,
  mcpToolApprovalSummary,
} from './daemon/task-runner/host-mcp-permissions.js';
import type { DaemonTaskMcpObservations } from './daemon/task-mcp-observations.js';
import type { McpRemoteAuthRequirement } from './daemon/remote-mcp-oauth.js';
import {
  MCP_HTTP_MAX_BODY_BYTES,
  createMcpHttpServer,
  type McpHttpServer,
} from './mcp-server/http.js';
import type { McpServerToolDefinition } from './mcp-server/types.js';
import {
  startMcpLoopbackFrontHost,
  type McpLoopbackFrontHost,
  type McpLoopbackFrontLease,
} from './mcp/loopback-fronts.js';
import { listenForMcpOAuthCallback } from './mcp/oauth-loopback.js';
import type { DeviceRoot, Homes } from './homes.js';
import type { Secrets } from './identity.js';

// Note: `serveMcpOverStdio` stays in `@byok-sdk/device/mcp-server` (documented difference in #3610).
export { createHostMcpPermissions, mcpToolApprovalSummary };

const MAX_SERVER_NAME_LEN = 56;
const FULL_NAME_LIMIT = 64;
const MAX_TOOLS = 128;
const MAX_PAGES = 128;
const HANDSHAKE_CAP_MS = 30_000;
const OAUTH_STEP_TIMEOUT_MS = 15_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const DELETE_TIMEOUT_MS = 5_000;

const SERVERS_FILE = 'remote-mcp-servers';
const ALLOWLIST_FILE = 'remote-mcp-allowlist';
const FILE_VERSION = 1;
const SECRET_ENTRY_VERSION = 1;
const OAUTH_SECRET_ENTRY_VERSION = 1;
const MAX_AUTH_HEADER_BYTES = 64;
const MAX_OAUTH_CLIENT_ID_BYTES = 256;
const MAX_OAUTH_SCOPES = 32;
const MAX_OAUTH_SCOPE_BYTES = 128;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const SCOPE_TOKEN_PATTERN = /^[\x21\x23-\x5B\x5D-\x7E]+$/u;
const UNKNOWN_OUTCOME = 'the tool was stopped while it ran, so its outcome is unknown';

const FORBIDDEN_AUTH_HEADERS = new Set([
  'accept',
  'connection',
  'content-length',
  'content-type',
  'host',
  'keep-alive',
  'last-event-id',
  'mcp-protocol-version',
  'mcp-session-id',
  'origin',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const REMOTE_PROTOCOLS = new Set(['2025-11-25', '2025-06-18', '2025-03-26']);

export interface GatewayToolCall {
  readonly name: string;
  readonly arguments: string;
}

export interface ToolGateLike {
  ask(call: GatewayToolCall): Promise<{ readonly decision: 'allow' } | { readonly decision: 'deny'; readonly reason: string }>;
}

export interface McpServer {
  readonly name: string;
  readonly url: string;
}

export interface Definition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly onlyReads: boolean;
  readonly isHarmless: boolean;
}

export interface Listed {
  readonly server: string;
  readonly tools: string;
  readonly digest: Digest;
}

export interface ToolAnswer {
  readonly text: string;
  readonly structuredContent?: Readonly<Record<string, unknown>>;
}

export interface Tools {
  listed(): Listed;
  needsArguments?(): boolean;
  trustsReadOnlyHint?(): boolean;
  isForReadOnly?(tool: string): boolean;
  attempted?(): void;
  call(tool: string, args: string): Promise<string>;
  callResult?(tool: string, args: string): Promise<ToolAnswer>;
  close?(): Promise<void>;
}

export interface Permission {
  ask(call: GatewayToolCall): Promise<Grant>;
}

export interface Limits {
  readonly requestBytes: number;
  readonly answerBytes: number;
  readonly calls: number;
  readonly timeMs: number;
}

export const DEFAULT_GATEWAY_LIMITS: Limits = Object.freeze({
  requestBytes: 4 * 1024 * 1024,
  answerBytes: 1024 * 1024,
  calls: 64,
  timeMs: 120_000,
});

/** Revokes a `Grant` when `revoke()` is called, aborting every call running with it. */
export class GrantHolder {
  private readonly controller: AbortController;

  /** @internal */
  constructor(controller: AbortController) {
    this.controller = controller;
  }

  revoke(): void {
    this.controller.abort();
  }
}

/** Right to run a tool for as long as its paired `GrantHolder` remains unrevoked. */
export class Grant {
  readonly signal: AbortSignal;

  private constructor(signal: AbortSignal) {
    this.signal = signal;
  }

  static create(): { readonly holder: GrantHolder; readonly grant: Grant } {
    const controller = new AbortController();
    return {
      holder: new GrantHolder(controller),
      grant: new Grant(controller.signal),
    };
  }

  isOver(): boolean {
    return this.signal.aborted;
  }
}

export class GatePermission implements Permission {
  private constructor(
    private readonly gate: ToolGateLike,
    private readonly grant: Grant,
  ) {}

  static create(gate: ToolGateLike): { readonly holder: GrantHolder; readonly permission: GatePermission } {
    const { holder, grant } = Grant.create();
    return { holder, permission: new GatePermission(gate, grant) };
  }

  static withGrant(gate: ToolGateLike, grant: Grant): GatePermission {
    return new GatePermission(gate, grant);
  }

  async ask(call: GatewayToolCall): Promise<Grant> {
    if (this.grant.isOver()) {
      throw new Error('tool session grant has ended');
    }
    const verdict = await this.gate.ask(call);
    if (verdict.decision === 'deny') {
      throw new Error(verdict.reason);
    }
    if (this.grant.isOver()) {
      throw new Error('tool session grant has ended');
    }
    return this.grant;
  }
}

export interface StdioSpec {
  readonly name: string;
  readonly program: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd: string;
}

export type RemoteAuth =
  | { readonly mode: 'none' }
  | { readonly mode: 'bearer-token' }
  | { readonly mode: 'api-key'; readonly header: string }
  | { readonly mode: 'oauth'; readonly clientId?: string; readonly scopes?: readonly string[] };

/** Redacts secret values from `inspect`, `toJSON`, and `toString`. */
export class RemoteSecret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  expose(): string {
    return this.#value;
  }

  toString(): string {
    return 'RemoteSecret(..)';
  }

  toJSON(): string {
    return 'RemoteSecret(..)';
  }

  [inspect.custom](): string {
    return 'RemoteSecret(..)';
  }
}

export type RemoteSecretChange =
  | { readonly kind: 'set'; readonly secret: RemoteSecret }
  | { readonly kind: 'keep' }
  | { readonly kind: 'clear' };

export interface RemoteSpec {
  readonly name: string;
  readonly url: string;
  readonly auth: RemoteAuth;
  /** Rejected when non-empty per ADR-0013 #7 so plaintext specs never carry credentials. */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface RemoteServerRecord {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly auth: RemoteAuth;
  readonly hasSecret: boolean;
}

export interface AllowlistEntry {
  readonly serverUrl: string;
  readonly tool: string;
}

export type RemoteErrorCode =
  | 'server_rejected'
  | 'invalid_id'
  | 'invalid_server_name'
  | 'invalid_tool_name'
  | 'invalid_url'
  | 'invalid_auth_header'
  | 'fixed_headers'
  | 'invalid_secret'
  | 'unexpected_secret'
  | 'nothing_to_keep'
  | 'missing_secret'
  | 'unknown_server'
  | 'invalid_key_store_entry'
  | 'too_long'
  | 'storage'
  | 'random'
  | 'key_store'
  | 'oauth'
  | 'transport'
  | 'protocol';

export class RemoteError extends Error {
  readonly code: RemoteErrorCode;
  readonly file: string | undefined;

  constructor(
    code: RemoteErrorCode,
    message: string,
    options: { readonly file?: string; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'RemoteError';
    this.code = code;
    this.file = options.file;
  }
}

export interface RemoteToolRequest {
  /** Task attempt owning the toolset. Standalone gateway sessions omit it. */
  readonly attempt?: AttemptId;
  readonly server: string;
  readonly serverUrl: string;
  readonly tool: string;
  readonly fullName: string;
  /** Raw JSON object arguments supplied by the agent. */
  readonly arguments: string;
}

export type ApprovalDecision =
  | { readonly decision: 'allow_once' }
  | { readonly decision: 'always_allow' }
  | { readonly decision: 'deny'; readonly reason: string };

export interface RemoteApprover {
  decide(request: RemoteToolRequest): Promise<ApprovalDecision>;
}

export interface OAuthAuthorizationRequest {
  readonly serverId: string;
  readonly serverUrl: string;
  readonly authorizationUrl: string;
  readonly redirectUri: string;
}

export interface OAuthOpener {
  open(request: OAuthAuthorizationRequest): Promise<void>;
}

export interface OAuthLoginOptions {
  readonly timeoutMs?: number;
  readonly clientName?: string;
  readonly clientSecret?: RemoteSecret;
}

export interface McpObservation {
  readonly toolsetId: ToolsetId;
  readonly server: string;
  readonly tool: string;
  readonly arguments: string;
  readonly answer: ToolAnswer;
}

export type McpObservations =
  | { readonly status: 'active'; readonly calls: readonly McpObservation[] }
  | { readonly status: 'incomplete' };

export interface ToolAuthorizationRequester {
  requestToolAuthorization(
    taskId: string,
    summary: string,
    signal?: AbortSignal,
  ): Promise<{ readonly approved: boolean; readonly reason?: string }>;
}

export interface TaskMcpObservationReader {
  readTaskMcpObservations(taskId: string): DaemonTaskMcpObservations;
}

/** Preserves the product-used `requestToolAuthorization` capability on the gateway boundary. */
export function requestToolAuthorization(
  requester: ToolAuthorizationRequester,
  taskId: string,
  summary: string,
  signal?: AbortSignal,
): Promise<{ readonly approved: boolean; readonly reason?: string }> {
  return requester.requestToolAuthorization(taskId, summary, signal);
}

/** Preserves the product-used `readTaskMcpObservations` capability on the gateway boundary. */
export function readTaskMcpObservations(
  reader: TaskMcpObservationReader,
  taskId: string,
): DaemonTaskMcpObservations {
  return reader.readTaskMcpObservations(taskId);
}

export function validateMcpServerName(name: string): void {
  if (name.length === 0 || name.length > MAX_SERVER_NAME_LEN || !GRANTABLE_MCP_SERVER_NAME.test(name)) {
    throw new Error(`invalid MCP server name \`${name}\``);
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function listedDigest(server: string, toolsJson: string): Digest {
  return digest(`sha256:${sha256Hex(`${server} ${toolsJson}`)}`);
}

function validateFullToolName(server: string, toolName: string): string {
  const full = qualifiedMcpToolName(server, toolName);
  if (
    server.length === 0
    || toolName.length === 0
    || full.length > FULL_NAME_LIMIT
    || !/^[A-Za-z0-9_-]+$/u.test(full)
  ) {
    throw new Error(`no model can call a tool with the name ${full}`);
  }
  return full;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createListed(server: string, definitions: readonly Definition[]): Listed {
  validateMcpServerName(server);
  const sorted = [...definitions].sort((a, b) => compareCodeUnits(a.name, b.name));
  const seen = new Set<string>();
  const wireTools = sorted.map((tool) => {
    const full = validateFullToolName(server, tool.name);
    if (seen.has(tool.name)) {
      throw new Error(`two tools have the name ${full}`);
    }
    seen.add(tool.name);
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        readOnlyHint: tool.onlyReads,
        ...(tool.isHarmless ? { destructiveHint: false, openWorldHint: false } : {}),
      },
    };
  });
  const tools = JSON.stringify(wireTools);
  return Object.freeze({ server, tools, digest: listedDigest(server, tools) });
}

export function listedFromMcpTools(server: string, rawTools: readonly unknown[]): Listed {
  validateMcpServerName(server);
  const named: Array<{ readonly name: string; readonly tool: Record<string, unknown> }> = [];
  for (const entry of rawTools) {
    if (!isPlainObject(entry)) {
      throw new Error(`the tools of ${server} contain a non-object entry`);
    }
    const name = entry.name;
    if (typeof name !== 'string') {
      throw new Error(`a tool of ${server} has no string name`);
    }
    const full = validateFullToolName(server, name);
    if (!isPlainObject(entry.inputSchema)) {
      throw new Error(`tool ${full} has no object inputSchema`);
    }
    if (entry.annotations !== undefined && entry.annotations !== null && !isPlainObject(entry.annotations)) {
      throw new Error(`tool ${full} has invalid annotations`);
    }
    named.push({ name, tool: entry });
  }
  named.sort((a, b) => compareCodeUnits(a.name, b.name));
  for (let i = 1; i < named.length; i++) {
    if (named[i - 1]!.name === named[i]!.name) {
      throw new Error(`two tools have the name ${qualifiedMcpToolName(server, named[i]!.name)}`);
    }
  }
  const tools = JSON.stringify(named.map((item) => item.tool));
  return Object.freeze({ server, tools, digest: listedDigest(server, tools) });
}

function filterListedForReadOnly(listed: Listed, tools: Tools, readOnly: boolean): Listed {
  if (!readOnly) return listed;
  const trustsHint = tools.trustsReadOnlyHint?.() ?? true;
  const parsed = JSON.parse(listed.tools) as Array<{ name: string; annotations?: { readOnlyHint?: unknown } | null }>;
  const kept = parsed.filter((entry) => {
    if (tools.isForReadOnly?.(entry.name) === true) return true;
    return trustsHint && entry.annotations?.readOnlyHint === true;
  });
  const toolsJson = JSON.stringify(kept);
  return Object.freeze({ server: listed.server, tools: toolsJson, digest: listedDigest(listed.server, toolsJson) });
}

function formatCallResult(kind: string, result: unknown): ToolAnswer {
  if (!isPlainObject(result)) {
    throw new Error(`the ${kind} MCP server returned an invalid tools/call result`);
  }
  const isError = result.isError === undefined ? false : result.isError;
  if (typeof isError !== 'boolean') {
    throw new Error(`the ${kind} MCP server returned an invalid isError flag`);
  }
  const hasContent = Object.hasOwn(result, 'content');
  const hasStructured = Object.hasOwn(result, 'structuredContent');
  if ((hasContent && !Array.isArray(result.content)) || (!hasContent && !hasStructured)) {
    throw new Error(`the ${kind} MCP server returned an invalid tools/call result`);
  }
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (isPlainObject(item) && item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (
        isPlainObject(item)
        && item.type === 'resource'
        && isPlainObject(item.resource)
        && typeof item.resource.text === 'string'
      ) {
        parts.push(item.resource.text);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
  }
  if (parts.length === 0 && hasStructured && result.structuredContent !== null && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  const text = parts.join('\n');
  if (isError) {
    throw new Error(text.length === 0 ? 'the tool returned an error' : text);
  }
  let structuredContent: Readonly<Record<string, unknown>> | undefined;
  if (hasStructured && result.structuredContent !== undefined) {
    if (!isPlainObject(result.structuredContent)) {
      throw new Error(`the ${kind} MCP server returned invalid structuredContent`);
    }
    structuredContent = result.structuredContent;
  }
  return structuredContent === undefined ? { text } : { text, structuredContent };
}

function isLoopbackUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (host === 'localhost') return true;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bare) === 4) {
    return bare.startsWith('127.');
  }
  if (isIP(bare) === 6) {
    return bare === '::1' || bare === '0:0:0:0:0:0:0:1' || bare.startsWith('::ffff:127.');
  }
  return false;
}

function isUnspecifiedIp(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return bare === '0.0.0.0' || bare === '::' || bare === '0:0:0:0:0:0:0:0' || bare === '::ffff:0.0.0.0';
}

function canonicalizeRemoteUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RemoteError('invalid_url', 'the remote MCP server URL is not a valid URL');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new RemoteError('invalid_url', 'the remote MCP server URL must not contain a user name, password, query, or fragment');
  }
  if (url.hostname === '') {
    throw new RemoteError('invalid_url', 'the remote MCP server URL must have a host');
  }
  if (isUnspecifiedIp(url.hostname)) {
    throw new RemoteError('invalid_url', 'the remote MCP server URL must not be an unspecified IP address');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackUrl(url))) {
    throw new RemoteError('invalid_url', 'the remote MCP server URL must use https, or http on loopback');
  }
  return url;
}

function validateRemoteId(id: string): void {
  if (id.length === 0 || Buffer.byteLength(id, 'utf8') > 128 || /[\u0000-\u001f\u007f]/u.test(id)) {
    throw new RemoteError('invalid_id', 'invalid remote MCP server id');
  }
}

function validateRemoteToolName(tool: string): void {
  if (!TOOL_NAME_PATTERN.test(tool)) {
    throw new RemoteError('invalid_tool_name', 'invalid remote MCP tool name');
  }
}

function validateRemoteAuth(auth: RemoteAuth): RemoteAuth {
  if (auth.mode === 'none' || auth.mode === 'bearer-token') {
    return Object.freeze({ mode: auth.mode });
  }
  if (auth.mode === 'api-key') {
    if (auth.header.length === 0 || auth.header.length > MAX_AUTH_HEADER_BYTES) {
      throw new RemoteError('invalid_auth_header', 'the remote MCP auth header has an invalid length');
    }
    const lower = auth.header.toLowerCase();
    if (!HEADER_NAME_PATTERN.test(lower)) {
      throw new RemoteError('invalid_auth_header', 'the remote MCP auth header is not a valid HTTP header name');
    }
    if (FORBIDDEN_AUTH_HEADERS.has(lower)) {
      throw new RemoteError('invalid_auth_header', 'the remote MCP auth header is reserved and not allowed');
    }
    return Object.freeze({ mode: 'api-key', header: lower });
  }
  if (
    auth.clientId !== undefined
    && (auth.clientId.length === 0 || Buffer.byteLength(auth.clientId, 'utf8') > MAX_OAUTH_CLIENT_ID_BYTES || /[\u0000-\u001f\u007f]/u.test(auth.clientId))
  ) {
    throw new RemoteError('oauth', 'OAuth client_id is invalid');
  }
  const scopes = auth.scopes ?? [];
  if (scopes.length > MAX_OAUTH_SCOPES) {
    throw new RemoteError('oauth', `OAuth scopes exceed maximum of ${MAX_OAUTH_SCOPES} entries`);
  }
  for (const scope of scopes) {
    if (scope.length === 0 || scope.length > MAX_OAUTH_SCOPE_BYTES || !SCOPE_TOKEN_PATTERN.test(scope)) {
      throw new RemoteError('oauth', 'OAuth scope token is invalid');
    }
  }
  return Object.freeze({
    mode: 'oauth',
    ...(auth.clientId === undefined ? {} : { clientId: auth.clientId }),
    ...(scopes.length === 0 ? {} : { scopes: Object.freeze([...scopes]) }),
  });
}

function validateRemoteSpec(spec: RemoteSpec): {
  readonly name: string;
  readonly url: URL;
  readonly auth: RemoteAuth;
} {
  try {
    validateMcpServerName(spec.name);
  } catch {
    throw new RemoteError('invalid_server_name', `invalid MCP server name \`${spec.name}\``);
  }
  if (spec.headers !== undefined && Object.keys(spec.headers).length > 0) {
    throw new RemoteError('fixed_headers', 'remote MCP server specs with fixed headers are not permitted');
  }
  const url = canonicalizeRemoteUrl(spec.url);
  const auth = validateRemoteAuth(spec.auth);
  return { name: spec.name, url, auth };
}

function validateSecret(auth: RemoteAuth, secret: RemoteSecret): readonly [string, string] {
  const raw = secret.expose();
  if (raw.length === 0 || /[\u0000\r\n]/u.test(raw)) {
    throw new RemoteError('invalid_secret', 'the remote MCP secret must be non-empty and contain no NUL or line breaks');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_SECRET_BYTES) {
    throw new RemoteError('too_long', `the remote MCP secret exceeds the ${MAX_SECRET_BYTES}-byte key store limit`);
  }
  if (auth.mode === 'none' || auth.mode === 'oauth') {
    throw new RemoteError('unexpected_secret', 'a secret cannot be stored for an unauthenticated remote MCP server');
  }
  if (auth.mode === 'bearer-token') {
    return ['authorization', `Bearer ${raw}`];
  }
  return [auth.header, raw];
}

function parseServerTool(fullName: string, expectedServer: string): string | undefined {
  const prefix = `mcp__${expectedServer}__`;
  return fullName.startsWith(prefix) && fullName.length > prefix.length ? fullName.slice(prefix.length) : undefined;
}

function noRedirectFetch(signal?: AbortSignal): FetchLike {
  return async (input, init) => {
    const rawUrl = input instanceof URL ? input.href : String(input);
    const checked = canonicalizeRemoteUrl(rawUrl);
    const deadline = AbortSignal.timeout(OAUTH_STEP_TIMEOUT_MS);
    const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
    const response = await fetch(checked, {
      ...init,
      redirect: 'error',
      signal: combined,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new RemoteError('transport', 'remote MCP server redirected request, which is disallowed');
    }
    return response;
  };
}

interface StoredSecretSlot {
  readonly random: string;
  readonly stores: string[];
}

interface StoredServerEntry {
  readonly name: string;
  readonly url: string;
  readonly auth: RemoteAuth;
  readonly secretSlot?: StoredSecretSlot;
}

interface ServersIndex {
  readonly version: number;
  readonly servers: Record<string, StoredServerEntry>;
  readonly retiredSlots?: StoredSecretSlot[];
}

interface AllowlistFile {
  readonly version: number;
  readonly entries: Record<string, string[]>;
}

interface StoredOAuthTokens {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpoint: string;
  readonly resource: string;
}

function readJsonStoreFile<T>(rootPath: string, fileName: string, fallback: T): T {
  const filePath = path.join(rootPath, fileName);
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw new RemoteError('storage', `the device root file \`${fileName}\` could not be inspected`, { file: fileName, cause: error });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new RemoteError('storage', `the device root file \`${fileName}\` must be a regular non-symlink file`, { file: fileName });
  }
  try {
    const raw = readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new RemoteError('storage', `the device root file \`${fileName}\` is unreadable or invalid JSON`, { file: fileName, cause: error });
  }
}

function writeJsonStoreFileAtomic(rootPath: string, fileName: string, value: unknown): void {
  const target = path.join(rootPath, fileName);
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new RemoteError('storage', `the device root file \`${fileName}\` must be a regular non-symlink file`, { file: fileName });
    }
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new RemoteError('storage', `the device root file \`${fileName}\` could not be inspected`, { file: fileName, cause: error });
    }
  }

  const tmp = path.join(rootPath, `.${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const fd = openSync(tmp, fsConstants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw new RemoteError('storage', `the device root file \`${fileName}\` could not be written`, { file: fileName, cause: error });
  }
}

function readServersIndex(rootPath: string): ServersIndex {
  const data = readJsonStoreFile<ServersIndex>(rootPath, SERVERS_FILE, {
    version: FILE_VERSION,
    servers: {},
  });
  if (data.version !== FILE_VERSION || !isPlainObject(data.servers)) {
    throw new RemoteError('storage', `the device root file \`${SERVERS_FILE}\` has an unsupported format`, { file: SERVERS_FILE });
  }
  return data;
}

function readAllowlistFile(rootPath: string): AllowlistFile {
  const data = readJsonStoreFile<AllowlistFile>(rootPath, ALLOWLIST_FILE, {
    version: FILE_VERSION,
    entries: {},
  });
  if (data.version !== FILE_VERSION || !isPlainObject(data.entries)) {
    throw new RemoteError('storage', `the device root file \`${ALLOWLIST_FILE}\` has an unsupported format`, { file: ALLOWLIST_FILE });
  }
  return data;
}

function slotKeyName(slot: StoredSecretSlot): string {
  return `remote-mcp-${slot.random}`;
}

function newSecretSlot(place: string): StoredSecretSlot {
  let bytes: Buffer;
  try {
    bytes = randomBytes(16);
  } catch (cause) {
    throw new RemoteError('random', 'the system gives no random numbers', { cause });
  }
  return { random: bytes.toString('hex'), stores: [place] };
}

function encodeStaticSecret(canonicalUrl: string, secret: RemoteSecret): Uint8Array {
  const bytes = Buffer.from(
    JSON.stringify({
      version: SECRET_ENTRY_VERSION,
      urlSha256: sha256Hex(canonicalUrl),
      secret: secret.expose(),
    }),
    'utf8',
  );
  if (bytes.byteLength > MAX_SECRET_BYTES) {
    throw new RemoteError('too_long', `the remote MCP secret exceeds the ${MAX_SECRET_BYTES}-byte key store limit`);
  }
  return bytes;
}

function encodeOAuthSecret(canonicalUrl: string, tokens: StoredOAuthTokens): Uint8Array {
  const bytes = Buffer.from(
    JSON.stringify({
      version: OAUTH_SECRET_ENTRY_VERSION,
      urlSha256: sha256Hex(canonicalUrl),
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
      ...(tokens.expiresAt === undefined ? {} : { expiresAt: tokens.expiresAt }),
      clientId: tokens.clientId,
      ...(tokens.clientSecret === undefined ? {} : { clientSecret: tokens.clientSecret }),
      tokenEndpoint: tokens.tokenEndpoint,
      resource: tokens.resource,
    }),
    'utf8',
  );
  if (bytes.byteLength > MAX_SECRET_BYTES) {
    throw new RemoteError('too_long', `the remote MCP secret exceeds the ${MAX_SECRET_BYTES}-byte key store limit`);
  }
  return bytes;
}

function sameAuth(a: RemoteAuth, b: RemoteAuth): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'api-key' && b.mode === 'api-key') return a.header === b.header;
  if (a.mode === 'oauth' && b.mode === 'oauth') {
    const aScopes = a.scopes ?? [];
    const bScopes = b.scopes ?? [];
    return a.clientId === b.clientId
      && aScopes.length === bScopes.length
      && aScopes.every((scope, idx) => scope === bScopes[idx]);
  }
  return true;
}

async function discoverOAuthMetadataFromChallenge(
  serverUrl: URL,
  challenge: ReturnType<typeof extractWWWAuthenticateParams> | undefined,
  fetchFn: FetchLike,
): Promise<{
  readonly resource: string;
  readonly issuer: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly challengeScopes: readonly string[];
  readonly supportedScopes: readonly string[];
}> {
  let protectedResource;
  try {
    protectedResource = await discoverOAuthProtectedResourceMetadata(
      serverUrl,
      challenge?.resourceMetadataUrl === undefined ? undefined : { resourceMetadataUrl: challenge.resourceMetadataUrl },
      fetchFn,
    );
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError('oauth', 'failed to discover OAuth protected resource metadata', { cause: error });
  }
  const resourceUrl = canonicalizeRemoteUrl(protectedResource.resource);
  if (resourceUrl.href !== serverUrl.href && resourceUrl.href !== `${serverUrl.origin}/`) {
    throw new RemoteError('oauth', 'OAuth metadata describes a different MCP resource');
  }
  const issuer = protectedResource.authorization_servers?.[0];
  if (issuer === undefined) {
    throw new RemoteError('oauth', 'MCP resource metadata did not advertise an authorization server');
  }
  let metadata: AuthorizationServerMetadata | undefined;
  try {
    metadata = await discoverAuthorizationServerMetadata(canonicalizeRemoteUrl(issuer), { fetchFn });
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError('oauth', 'failed to discover OAuth authorization server metadata', { cause: error });
  }
  if (metadata === undefined) {
    throw new RemoteError('oauth', 'MCP authorization server did not publish metadata');
  }
  const challengeScopes = challenge?.scope ? challenge.scope.split(/\s+/u).filter(Boolean) : [];
  const supportedScopes = protectedResource.scopes_supported ?? [];
  return {
    resource: protectedResource.resource,
    issuer,
    metadata,
    challengeScopes,
    supportedScopes,
  };
}

async function discoverOAuthMetadata(
  serverUrl: URL,
  fetchFn: FetchLike,
): Promise<{
  readonly resource: string;
  readonly issuer: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly challengeScopes: readonly string[];
  readonly supportedScopes: readonly string[];
}> {
  let response: Response;
  try {
    response = await fetchFn(serverUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'byok', version: '1' },
        },
      }),
    });
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError('transport', 'OAuth discovery probe failed', { cause: error });
  }
  const challenge = response.status === 401 ? extractWWWAuthenticateParams(response) : undefined;
  await response.body?.cancel();
  return discoverOAuthMetadataFromChallenge(serverUrl, challenge, fetchFn);
}

type ServerInfoCheck = (serverName: string | undefined) => boolean;

/** One connected local stdio MCP server exposed to `Gateway` as `Tools`. */
export class StdioServer implements Tools {
  private readonly serverName: string;
  private readonly listedValue: Listed;
  private readonly client: McpStdioClient;
  private closed = false;

  private constructor(serverName: string, listedValue: Listed, client: McpStdioClient) {
    this.serverName = serverName;
    this.listedValue = listedValue;
    this.client = client;
  }

  static async start(_homes: Pick<Homes, 'path'>, spec: StdioSpec, limits: Limits): Promise<StdioServer> {
    validateMcpServerName(spec.name);
    if (!path.isAbsolute(spec.program) || !path.isAbsolute(spec.cwd)) {
      throw new Error('stdio MCP server program and cwd must be absolute paths');
    }
    const deadlineMs = Math.min(limits.timeMs, HANDSHAKE_CAP_MS);
    const signal = AbortSignal.timeout(deadlineMs);
    // Explicit env only: never inherit process.env or BYOK_* variables.
    const client = new McpStdioClient(
      { command: spec.program, ...(spec.args === undefined ? {} : { args: spec.args }), env: spec.env ?? {} },
      { label: `stdio MCP server "${spec.name}"`, env: {}, cwd: spec.cwd, timeoutMs: limits.timeMs },
    );
    try {
      await client.connect(signal);
      const discovered = await client.listTools(signal);
      if (discovered.length > MAX_TOOLS) {
        throw new Error(`stdio MCP server \`${spec.name}\` listed more than ${MAX_TOOLS} tools`);
      }
      const listedValue = listedFromMcpTools(spec.name, discovered);
      return new StdioServer(spec.name, listedValue, client);
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  listed(): Listed {
    return this.listedValue;
  }

  async call(tool: string, args: string): Promise<string> {
    return (await this.callResult(tool, args)).text;
  }

  async callResult(tool: string, args: string): Promise<ToolAnswer> {
    if (this.closed) throw new Error(`stdio MCP server \`${this.serverName}\` is closed`);
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(args) as unknown;
      if (!isPlainObject(value)) throw new Error('arguments must be a JSON object');
      parsed = value;
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : 'invalid JSON arguments');
    }
    const raw = await this.client.callTool(tool, parsed);
    return formatCallResult('stdio', raw);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.client.close().catch(() => {});
  }
}

interface RemoteConnectOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly getToken?: () => Promise<string>;
  readonly onUnauthorized?: (observedToken: string) => Promise<string>;
  readonly check?: ServerInfoCheck;
  readonly onDisconnect?: () => void;
}

/** One connected remote `streamable-http` MCP server exposed to `Gateway` as `Tools`. */
export class RemoteServer implements Tools {
  private readonly serverName: string;
  private readonly serverUrl: URL;
  private readonly listedValue: Listed;
  private readonly client: Client;
  private readonly transport: StreamableHTTPClientTransport;
  private readonly limits: Limits;
  private closedReason: string | undefined;
  private readonly disconnectWaiters = new Set<(reason: string) => void>();
  private closingPromise: Promise<void> | undefined;

  private constructor(
    serverName: string,
    serverUrl: URL,
    listedValue: Listed,
    client: Client,
    transport: StreamableHTTPClientTransport,
    limits: Limits,
  ) {
    this.serverName = serverName;
    this.serverUrl = serverUrl;
    this.listedValue = listedValue;
    this.client = client;
    this.transport = transport;
    this.limits = limits;
  }

  static async connect(
    spec: RemoteSpec,
    secret: RemoteSecret | undefined,
    limits: Limits,
  ): Promise<RemoteServer> {
    const validated = validateRemoteSpec(spec);
    let headers: Record<string, string> | undefined;
    if (validated.auth.mode === 'none') {
      if (secret !== undefined) {
        throw new RemoteError('unexpected_secret', 'a secret cannot be stored for an unauthenticated remote MCP server');
      }
    } else if (validated.auth.mode === 'oauth') {
      throw new RemoteError('oauth', 'OAuth remote MCP servers must be connected through RemoteMcpStore.connect');
    } else {
      if (secret === undefined) {
        throw new RemoteError('missing_secret', `no API key or bearer token is stored in the key store for remote MCP server \`${validated.name}\``);
      }
      const [headerName, headerValue] = validateSecret(validated.auth, secret);
      headers = { [headerName]: headerValue };
    }
    return RemoteServer.connectWithOptions(validated.name, validated.url, limits, { headers });
  }

  /** @internal */
  static async connectWithOptions(
    serverName: string,
    serverUrl: URL,
    limits: Limits,
    options: RemoteConnectOptions,
  ): Promise<RemoteServer> {
    const deadlineMs = Math.min(limits.timeMs, HANDSHAKE_CAP_MS);
    const deadlineSignal = AbortSignal.timeout(deadlineMs);
    let lastToken: string | undefined;
    let retriedUnauthorized = false;

    const transport = new StreamableHTTPClientTransport(serverUrl, {
      ...(options.headers === undefined ? {} : { requestInit: { headers: { ...options.headers } } }),
      fetch: async (input, init) => {
        const rawUrl = input instanceof URL ? input.href : String(input);
        const checked = canonicalizeRemoteUrl(rawUrl);
        const reqHeaders = new Headers(init?.headers);
        if (options.getToken !== undefined) {
          const token = await options.getToken();
          lastToken = token;
          reqHeaders.set('authorization', `Bearer ${token}`);
        }
        const combinedSignal = init?.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(limits.timeMs)])
          : AbortSignal.timeout(limits.timeMs);
        let response = await fetch(checked, {
          ...init,
          headers: reqHeaders,
          redirect: 'error',
          signal: combinedSignal,
        });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          throw new RemoteError('transport', 'remote MCP server redirected request, which is disallowed');
        }
        if (
          response.status === 401
          && options.onUnauthorized !== undefined
          && lastToken !== undefined
          && !retriedUnauthorized
        ) {
          retriedUnauthorized = true;
          await response.body?.cancel();
          const refreshed = await options.onUnauthorized(lastToken);
          lastToken = refreshed;
          reqHeaders.set('authorization', `Bearer ${refreshed}`);
          response = await fetch(checked, {
            ...init,
            headers: reqHeaders,
            redirect: 'error',
            signal: combinedSignal,
          });
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel();
            throw new RemoteError('transport', 'remote MCP server redirected request, which is disallowed');
          }
        }
        if (response.status !== 401) retriedUnauthorized = false;
        return response;
      },
    });

    const client = new Client({ name: 'byok', version: '1' });
    try {
      await raceAbort(client.connect(transport), deadlineSignal, () => `remote MCP server \`${serverName}\` timed out during handshake`);
      const protocolVersion = client.getNegotiatedProtocolVersion();
      if (protocolVersion !== undefined && !REMOTE_PROTOCOLS.has(protocolVersion)) {
        throw new RemoteError('protocol', `remote MCP server \`${serverName}\` negotiated unsupported protocolVersion \`${protocolVersion}\``);
      }
      const serverCaps = client.getServerCapabilities();
      if (!isPlainObject(serverCaps?.tools)) {
        throw new RemoteError('protocol', `remote MCP server \`${serverName}\` does not declare tools capability`);
      }
      const serverInfo = client.getServerVersion() as { name?: unknown } | undefined;
      const reportedName = typeof serverInfo?.name === 'string' ? serverInfo.name : undefined;
      if (options.check !== undefined && !options.check(reportedName)) {
        throw new RemoteError('server_rejected', 'remote MCP server rejected by the configured server identity check');
      }

      const allTools: unknown[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
        const page = await raceAbort(
          client.listTools(cursor === undefined ? {} : { cursor }),
          deadlineSignal,
          () => `remote MCP server \`${serverName}\` timed out during tools/list`,
        );
        allTools.push(...page.tools);
        if (allTools.length > MAX_TOOLS) {
          throw new RemoteError('protocol', `remote MCP server \`${serverName}\` listed more than ${MAX_TOOLS} tools`);
        }
        if (page.nextCursor) {
          if (seenCursors.has(page.nextCursor)) {
            throw new RemoteError('protocol', `remote MCP server \`${serverName}\` repeated tools/list pagination cursor`);
          }
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
        } else {
          const listedValue = listedFromMcpTools(serverName, allTools);
          return new RemoteServer(serverName, serverUrl, listedValue, client, transport, limits);
        }
      }
      throw new RemoteError('protocol', `remote MCP server \`${serverName}\` exceeded tools/list pagination limit`);
    } catch (error) {
      await closeRemoteBestEffort(transport, client);
      if (error instanceof RemoteError) throw error;
      throw new RemoteError('transport', error instanceof Error ? error.message : String(error), { cause: error });
    }
  }

  name(): string {
    return this.serverName;
  }

  url(): string {
    return this.serverUrl.href;
  }

  sessionId(): string | undefined {
    return this.transport.sessionId;
  }

  isClosed(): boolean {
    return this.closedReason !== undefined;
  }

  /** @internal */
  closedMessage(): string | undefined {
    return this.closedReason;
  }

  /** @internal */
  markDisconnected(reason: string): void {
    if (this.closedReason === undefined) {
      this.closedReason = reason;
      for (const resolve of this.disconnectWaiters) resolve(reason);
      this.disconnectWaiters.clear();
    }
  }

  /** @internal */
  waitDisconnected(): Promise<string> {
    if (this.closedReason !== undefined) return Promise.resolve(this.closedReason);
    return new Promise((resolve) => {
      this.disconnectWaiters.add(resolve);
    });
  }

  listed(): Listed {
    return this.listedValue;
  }

  /**
   * Remote servers' self-declared `readOnlyHint` is untrusted per ADR-0013 #4:
   * read-only sessions expose zero remote tools.
   */
  trustsReadOnlyHint(): boolean {
    return false;
  }

  async call(tool: string, args: string): Promise<string> {
    return (await this.callResult(tool, args)).text;
  }

  async callResult(tool: string, args: string): Promise<ToolAnswer> {
    if (this.closedReason !== undefined) throw new Error(this.closedReason);
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(args) as unknown;
      if (!isPlainObject(value)) throw new Error('arguments must be a JSON object');
      parsed = value;
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : 'invalid JSON arguments');
    }
    const raw = await this.client.callTool(
      { name: tool, arguments: parsed },
      { timeout: this.limits.timeMs, signal: AbortSignal.timeout(this.limits.timeMs) },
    );
    const answer = formatCallResult('remote', raw);
    const answerBytes = Buffer.byteLength(answer.text, 'utf8')
      + (answer.structuredContent === undefined ? 0 : Buffer.byteLength(JSON.stringify(answer.structuredContent), 'utf8'));
    if (answerBytes > this.limits.answerBytes) {
      throw new Error(`remote MCP tool answer exceeded ${this.limits.answerBytes} bytes`);
    }
    return answer;
  }

  close(): Promise<void> {
    this.markDisconnected(`remote MCP server \`${this.serverName}\` is closed`);
    this.closingPromise ??= closeRemoteBestEffort(this.transport, this.client);
    return this.closingPromise;
  }

  [inspect.custom](): string {
    return `RemoteServer { name: ${JSON.stringify(this.serverName)}, url: ${JSON.stringify(this.serverUrl.href)}, closed: ${this.isClosed()} }`;
  }
}

async function closeRemoteBestEffort(transport: StreamableHTTPClientTransport, client: Client): Promise<void> {
  await Promise.race([
    (async () => {
      if (transport.sessionId !== undefined && typeof transport.terminateSession === 'function') {
        await transport.terminateSession().catch(() => {});
      }
      await client.close().catch(() => {});
    })(),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, DELETE_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMessage: () => string): Promise<T> {
  if (signal.aborted) return Promise.reject(new RemoteError('transport', timeoutMessage()));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RemoteError('transport', timeoutMessage()));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

interface RemoteStoreInner {
  readonly rootPath: string;
  readonly secrets: Secrets;
  readonly liveHandles: Map<string, Set<RemoteServer>>;
  readonly generations: Map<string, number>;
}

/**
 * Device-local registry of remote `streamable-http` MCP servers, URL-bound
 * secrets (in `Secrets`), and the ADR-0013 URL-bound tool allowlist.
 */
export class RemoteMcpStore {
  private readonly shared: RemoteStoreInner;
  private readonly serverInfoCheck: ServerInfoCheck | undefined;

  private constructor(shared: RemoteStoreInner, serverInfoCheck?: ServerInfoCheck) {
    this.shared = shared;
    this.serverInfoCheck = serverInfoCheck;
  }

  static open(root: Pick<DeviceRoot, 'path'>, secrets: Secrets): RemoteMcpStore {
    return new RemoteMcpStore({
      rootPath: root.path,
      secrets,
      liveHandles: new Map(),
      generations: new Map(),
    });
  }

  /**
   * Checks OAuth metadata without registering a client, opening a browser, or storing anything.
   * Only a valid discovery document without a `registration_endpoint` returns `false`.
   */
  static async supportsDynamicRegistration(url: string): Promise<boolean> {
    const checked = canonicalizeRemoteUrl(url);
    const discovery = await discoverOAuthMetadata(checked, noRedirectFetch());
    return discovery.metadata.registration_endpoint !== undefined;
  }

  /**
   * Probes what auth a Streamable HTTP MCP server requires using one `initialize`
   * request and, on 401/403 without caller headers, RFC 9728 metadata discovery.
   */
  static async probeAuth(
    url: string,
    options: { readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal } = {},
  ): Promise<McpRemoteAuthRequirement> {
    const checked = canonicalizeRemoteUrl(url);
    const fetchFn = noRedirectFetch(options.signal);
    const response = await fetchFn(checked, {
      method: 'POST',
      headers: {
        ...options.headers,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'byok', version: '0' },
        },
      }),
    });
    const challenge = response.status === 401 ? extractWWWAuthenticateParams(response) : undefined;
    await response.body?.cancel();
    if (response.ok) return 'none';
    if (response.status === 404 || response.status === 405 || response.status === 406 || response.status === 415) {
      return 'transport_unsupported';
    }
    if (response.status !== 401 && response.status !== 403) {
      throw new RemoteError('transport', `MCP server answered HTTP ${response.status}`);
    }
    if (options.headers !== undefined) return 'token';
    try {
      const discovery = await discoverOAuthMetadataFromChallenge(checked, challenge, fetchFn);
      return discovery.metadata.registration_endpoint === undefined ? 'registration_required' : 'oauth';
    } catch {
      return 'token';
    }
  }

  /**
   * Returns a cloned handle that checks `initialize`'s `serverInfo.name` (or `undefined` if missing/non-string)
   * on every connection made through this handle before tool discovery. Returning `false` throws
   * `RemoteError('server_rejected', ...)`.
   */
  withServerInfoCheck(check: ServerInfoCheck): RemoteMcpStore {
    return new RemoteMcpStore(this.shared, check);
  }

  async putServer(id: string, spec: RemoteSpec, secretChange: RemoteSecretChange): Promise<RemoteServerRecord> {
    validateRemoteId(id);
    const validated = validateRemoteSpec(spec);
    const index = readServersIndex(this.shared.rootPath);
    const previous = index.servers[id];
    const oldUrl = previous?.url;
    const sameUrl = oldUrl === validated.url.href;
    const authChanged = previous !== undefined && !sameAuth(previous.auth, validated.auth);
    const previousWasOAuth = previous?.auth.mode === 'oauth';

    const oldSlot = previous?.secretSlot;
    let nextSlot: StoredSecretSlot | undefined;
    let deleteOldSlot: StoredSecretSlot | undefined;
    let pendingWrite: { readonly key: string; readonly bytes: Uint8Array } | undefined;
    let hasSecret = false;

    if (validated.auth.mode === 'none') {
      if (secretChange.kind === 'set') {
        throw new RemoteError('unexpected_secret', 'a secret cannot be stored for an unauthenticated remote MCP server');
      }
      deleteOldSlot = oldSlot;
    } else if (validated.auth.mode === 'bearer-token' || validated.auth.mode === 'api-key') {
      if (secretChange.kind === 'set') {
        validateSecret(validated.auth, secretChange.secret);
        const encoded = encodeStaticSecret(validated.url.href, secretChange.secret);
        // Never reuse an OAuth slot for a static secret across crashes.
        if (sameUrl && !previousWasOAuth && oldSlot !== undefined) {
          nextSlot = { ...oldSlot, stores: [...new Set([...oldSlot.stores, this.place()])] };
        } else {
          deleteOldSlot = oldSlot;
          nextSlot = newSecretSlot(this.place());
        }
        pendingWrite = { key: slotKeyName(nextSlot), bytes: encoded };
        hasSecret = true;
      } else if (secretChange.kind === 'keep') {
        if (!sameUrl || previousWasOAuth || oldSlot === undefined) {
          throw new RemoteError('nothing_to_keep', 'the remote MCP server is new or changed URL, so its previous secret cannot be kept');
        }
        const existing = await this.readStaticSecret(id, validated.url.href, oldSlot);
        if (existing === undefined) {
          throw new RemoteError('nothing_to_keep', 'the remote MCP server has no stored secret to keep');
        }
        nextSlot = oldSlot;
        hasSecret = true;
      } else {
        deleteOldSlot = oldSlot;
      }
    } else {
      if (secretChange.kind === 'set') {
        throw new RemoteError('unexpected_secret', 'a static secret cannot be stored for an OAuth remote MCP server');
      }
      if (secretChange.kind === 'keep') {
        if (!sameUrl || authChanged || oldSlot === undefined) {
          throw new RemoteError('nothing_to_keep', 'the remote MCP server is new or changed URL, so its previous secret cannot be kept');
        }
        const existing = await this.readOAuthTokens(id, validated.url.href, validated.auth, oldSlot);
        if (existing === undefined) {
          throw new RemoteError('nothing_to_keep', 'the remote MCP server has no stored OAuth credentials to keep');
        }
        nextSlot = oldSlot;
        hasSecret = true;
      } else {
        deleteOldSlot = oldSlot;
      }
    }

    if (previous !== undefined && (!sameUrl || authChanged || deleteOldSlot !== undefined || pendingWrite !== undefined)) {
      this.markLiveDisconnected(id, 'remote MCP server configuration changed');
    }

    if (deleteOldSlot !== undefined) {
      await this.deleteSecret(slotKeyName(deleteOldSlot));
    }

    const nextServers: Record<string, StoredServerEntry> = {
      ...index.servers,
      [id]: {
        name: validated.name,
        url: validated.url.href,
        auth: validated.auth,
        ...(nextSlot === undefined ? {} : { secretSlot: nextSlot }),
      },
    };
    // Crash-safe order: write index before writing the secret so crashes cannot orphan secrets.
    writeJsonStoreFileAtomic(this.shared.rootPath, SERVERS_FILE, {
      version: FILE_VERSION,
      servers: nextServers,
      ...(index.retiredSlots === undefined ? {} : { retiredSlots: index.retiredSlots }),
    });

    if (oldUrl !== undefined && oldUrl !== validated.url.href) {
      const stillUsed = Object.values(nextServers).some((entry) => entry.url === oldUrl);
      if (!stillUsed) {
        this.revokeUrl(oldUrl);
      }
    }

    if (pendingWrite !== undefined) {
      await this.writeSecret(pendingWrite.key, pendingWrite.bytes);
    }

    return Object.freeze({
      id,
      name: validated.name,
      url: validated.url.href,
      auth: validated.auth,
      hasSecret,
    });
  }

  /** Synchronous non-secret lookup used by `Toolsets` without touching `SecretsLike`. */
  getServerIdentity(id: string): { readonly name: string; readonly url: string } | undefined {
    validateRemoteId(id);
    const entry = readServersIndex(this.shared.rootPath).servers[id];
    if (entry === undefined) return undefined;
    const canonical = canonicalizeRemoteUrl(entry.url);
    return Object.freeze({ name: entry.name, url: canonical.href });
  }

  async getServer(id: string): Promise<RemoteServerRecord | undefined> {
    validateRemoteId(id);
    const entry = readServersIndex(this.shared.rootPath).servers[id];
    if (entry === undefined) return undefined;
    return this.recordOf(id, entry);
  }

  async listServers(): Promise<readonly RemoteServerRecord[]> {
    const index = readServersIndex(this.shared.rootPath);
    const records: RemoteServerRecord[] = [];
    for (const id of Object.keys(index.servers).sort(compareCodeUnits)) {
      records.push(await this.recordOf(id, index.servers[id]!));
    }
    return Object.freeze(records);
  }

  async removeServer(id: string): Promise<boolean> {
    validateRemoteId(id);
    const index = readServersIndex(this.shared.rootPath);
    const existing = index.servers[id];
    if (existing === undefined) return false;
    this.markLiveDisconnected(id, `remote MCP server \`${id}\` was removed`);
    const nextServers = { ...index.servers };
    delete nextServers[id];
    writeJsonStoreFileAtomic(this.shared.rootPath, SERVERS_FILE, {
      version: FILE_VERSION,
      servers: nextServers,
      ...(index.retiredSlots === undefined ? {} : { retiredSlots: index.retiredSlots }),
    });
    if (existing.secretSlot !== undefined) {
      await this.deleteSecret(slotKeyName(existing.secretSlot));
    }
    const stillUsed = Object.values(nextServers).some((entry) => entry.url === existing.url);
    if (!stillUsed) {
      this.revokeUrl(existing.url);
    }
    return true;
  }

  async loginOAuth(
    id: string,
    options: OAuthLoginOptions,
    opener: OAuthOpener,
  ): Promise<RemoteServerRecord> {
    validateRemoteId(id);
    const index = readServersIndex(this.shared.rootPath);
    const entry = index.servers[id];
    if (entry === undefined) {
      throw new RemoteError('unknown_server', `remote MCP server \`${id}\` is not registered on this device`);
    }
    if (entry.auth.mode !== 'oauth') {
      throw new RemoteError('oauth', `remote MCP server \`${id}\` is not configured for OAuth authentication`);
    }
    const canonicalUrl = canonicalizeRemoteUrl(entry.url);
    const expectedAuth = validateRemoteAuth(entry.auth);
    if (expectedAuth.mode !== 'oauth') {
      throw new RemoteError('oauth', `remote MCP server \`${id}\` is not configured for OAuth authentication`);
    }
    if (options.clientSecret !== undefined && expectedAuth.clientId === undefined) {
      throw new RemoteError('oauth', 'OAuth client_secret requires a pre-configured client_id');
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    const state = randomBytes(32).toString('base64url');
    const callback = await listenForMcpOAuthCallback(state, signal);
    try {
      const fetchFn = noRedirectFetch(signal);
      const discovery = await discoverOAuthMetadata(canonicalUrl, fetchFn);
      const effectiveScopes = expectedAuth.scopes?.length
        ? expectedAuth.scopes
        : discovery.challengeScopes.length
          ? discovery.challengeScopes
          : discovery.supportedScopes;
      const scopeString = effectiveScopes.length > 0 ? effectiveScopes.join(' ') : undefined;

      let clientId = expectedAuth.clientId;
      let clientSecret = options.clientSecret?.expose();
      if (clientId === undefined) {
        if (discovery.metadata.registration_endpoint === undefined) {
          throw new RemoteError('oauth', 'OAuth authorization server does not support dynamic client registration');
        }
        const registered = await registerClient(discovery.issuer, {
          metadata: discovery.metadata,
          fetchFn,
          ...(scopeString === undefined ? {} : { scope: scopeString }),
          clientMetadata: {
            client_name: options.clientName ?? 'byok',
            application_type: 'native',
            redirect_uris: [callback.redirectUrl.href],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
          },
        });
        clientId = registered.client_id;
      }

      const clientInfo = {
        client_id: clientId,
        ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
      };
      const { authorizationUrl, codeVerifier } = await startAuthorization(discovery.issuer, {
        metadata: discovery.metadata,
        clientInformation: clientInfo,
        redirectUrl: callback.redirectUrl,
        state,
        resource: discovery.resource,
        ...(scopeString === undefined ? {} : { scope: scopeString }),
      });

      const authHref = canonicalizeRemoteUrl(authorizationUrl.href).href;
      await opener.open({
        serverId: id,
        serverUrl: canonicalUrl.href,
        authorizationUrl: authHref,
        redirectUri: callback.redirectUrl.href,
      });

      const { code, issuer: responseIssuer } = await callback.result;
      const exchanged = await exchangeAuthorization(discovery.issuer, {
        metadata: discovery.metadata,
        clientInformation: clientInfo,
        authorizationCode: code,
        codeVerifier,
        redirectUri: callback.redirectUrl,
        resource: discovery.resource,
        fetchFn,
        ...(responseIssuer === undefined ? {} : { iss: responseIssuer }),
      });
      const tokens: StoredOAuthTokens = {
        accessToken: exchanged.access_token,
        ...(exchanged.refresh_token === undefined ? {} : { refreshToken: exchanged.refresh_token }),
        ...(exchanged.expires_in === undefined ? {} : { expiresAt: Date.now() + exchanged.expires_in * 1000 }),
        clientId,
        ...(clientSecret === undefined ? {} : { clientSecret }),
        tokenEndpoint: canonicalizeRemoteUrl(discovery.metadata.token_endpoint).href,
        resource: discovery.resource,
      };
      return await this.commitOAuthTokens(id, canonicalUrl.href, expectedAuth, tokens);
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw new RemoteError('oauth', error instanceof Error ? error.message : 'OAuth login failed', { cause: error });
    } finally {
      callback.close();
    }
  }

  async connect(id: string, limits: Limits = DEFAULT_GATEWAY_LIMITS): Promise<RemoteServer> {
    validateRemoteId(id);
    const generation = this.shared.generations.get(id) ?? 0;
    const index = readServersIndex(this.shared.rootPath);
    const entry = index.servers[id];
    if (entry === undefined) {
      throw new RemoteError('unknown_server', `remote MCP server \`${id}\` is not registered on this device`);
    }
    const canonical = canonicalizeRemoteUrl(entry.url);

    let server: RemoteServer;
    if (entry.auth.mode === 'none') {
      server = await RemoteServer.connectWithOptions(entry.name, canonical, limits, {
        ...(this.serverInfoCheck === undefined ? {} : { check: this.serverInfoCheck }),
      });
    } else if (entry.auth.mode === 'bearer-token' || entry.auth.mode === 'api-key') {
      if (entry.secretSlot === undefined) {
        throw new RemoteError('missing_secret', `no API key or bearer token is stored in the key store for remote MCP server \`${id}\``);
      }
      const secret = await this.readStaticSecret(id, canonical.href, entry.secretSlot);
      if (secret === undefined) {
        throw new RemoteError('missing_secret', `no API key or bearer token is stored in the key store for remote MCP server \`${id}\``);
      }
      const [headerName, headerValue] = validateSecret(entry.auth, secret);
      server = await RemoteServer.connectWithOptions(entry.name, canonical, limits, {
        headers: { [headerName]: headerValue },
        ...(this.serverInfoCheck === undefined ? {} : { check: this.serverInfoCheck }),
      });
    } else {
      if (entry.secretSlot === undefined) {
        throw new RemoteError('missing_secret', `no OAuth credentials are stored in the key store for remote MCP server \`${id}\``);
      }
      const initial = await this.readOAuthTokens(id, canonical.href, entry.auth, entry.secretSlot);
      if (initial === undefined) {
        throw new RemoteError('missing_secret', `no OAuth credentials are stored in the key store for remote MCP server \`${id}\``);
      }
      let current = initial;
      const refresh = async (observedToken: string): Promise<string> => {
        if ((this.shared.generations.get(id) ?? 0) !== generation) {
          throw new RemoteError('oauth', `remote MCP server \`${id}\` was modified or disconnected`);
        }
        if (current.accessToken !== observedToken) return current.accessToken;
        if (current.refreshToken === undefined) {
          throw new RemoteError('oauth', `remote MCP server \`${id}\` has no refresh token`);
        }
        const fetchFn = noRedirectFetch();
        const metadata = await discoverAuthorizationServerMetadata(canonicalizeRemoteUrl(current.tokenEndpoint), { fetchFn });
        const refreshed: McpOAuthTokens = await refreshAuthorization(current.tokenEndpoint, {
          metadata: metadata ?? {
            issuer: new URL(current.tokenEndpoint).origin,
            authorization_endpoint: current.tokenEndpoint,
            token_endpoint: current.tokenEndpoint,
            response_types_supported: ['code'],
          },
          fetchFn,
          clientInformation: {
            client_id: current.clientId,
            ...(current.clientSecret === undefined ? {} : { client_secret: current.clientSecret }),
          },
          refreshToken: current.refreshToken,
          resource: current.resource,
        });
        current = {
          ...current,
          accessToken: refreshed.access_token,
          ...(refreshed.refresh_token === undefined ? {} : { refreshToken: refreshed.refresh_token }),
          ...(refreshed.expires_in === undefined ? {} : { expiresAt: Date.now() + refreshed.expires_in * 1000 }),
        };
        await this.persistRefreshedOAuth(id, generation, canonical.href, current);
        return current.accessToken;
      };
      server = await RemoteServer.connectWithOptions(entry.name, canonical, limits, {
        getToken: async () => {
          if (current.expiresAt !== undefined && current.expiresAt <= Date.now()) {
            return refresh(current.accessToken);
          }
          return current.accessToken;
        },
        onUnauthorized: refresh,
        ...(this.serverInfoCheck === undefined ? {} : { check: this.serverInfoCheck }),
      });
    }

    if ((this.shared.generations.get(id) ?? 0) !== generation) {
      await server.close();
      throw new RemoteError('transport', `remote MCP server \`${id}\` configuration changed during connect`);
    }
    let set = this.shared.liveHandles.get(id);
    if (set === undefined) {
      set = new Set();
      this.shared.liveHandles.set(id, set);
    }
    set.add(server);
    return server;
  }

  async disconnect(id: string): Promise<void> {
    validateRemoteId(id);
    const active = this.markLiveDisconnected(id, `remote MCP server \`${id}\` disconnected`);
    await Promise.all(active.map((server) => server.close()));
  }

  isAllowed(serverUrl: string, tool: string): boolean {
    const canonical = canonicalizeRemoteUrl(serverUrl).href;
    validateRemoteToolName(tool);
    const file = readAllowlistFile(this.shared.rootPath);
    return file.entries[canonical]?.includes(tool) ?? false;
  }

  allow(serverUrl: string, tool: string): void {
    const canonical = canonicalizeRemoteUrl(serverUrl).href;
    validateRemoteToolName(tool);
    const file = readAllowlistFile(this.shared.rootPath);
    const existing = new Set(file.entries[canonical] ?? []);
    if (existing.has(tool)) return;
    existing.add(tool);
    const nextEntries = { ...file.entries, [canonical]: [...existing].sort(compareCodeUnits) };
    writeJsonStoreFileAtomic(this.shared.rootPath, ALLOWLIST_FILE, {
      version: FILE_VERSION,
      entries: nextEntries,
    });
  }

  revoke(serverUrl: string, tool: string): boolean {
    const canonical = canonicalizeRemoteUrl(serverUrl).href;
    validateRemoteToolName(tool);
    const file = readAllowlistFile(this.shared.rootPath);
    const current = file.entries[canonical];
    if (current === undefined || !current.includes(tool)) return false;
    const nextList = current.filter((item) => item !== tool);
    const nextEntries = { ...file.entries };
    if (nextList.length === 0) delete nextEntries[canonical];
    else nextEntries[canonical] = nextList;
    writeJsonStoreFileAtomic(this.shared.rootPath, ALLOWLIST_FILE, {
      version: FILE_VERSION,
      entries: nextEntries,
    });
    return true;
  }

  revokeUrl(serverUrl: string): boolean {
    const canonical = canonicalizeRemoteUrl(serverUrl).href;
    const file = readAllowlistFile(this.shared.rootPath);
    if (!Object.hasOwn(file.entries, canonical)) return false;
    const nextEntries = { ...file.entries };
    delete nextEntries[canonical];
    writeJsonStoreFileAtomic(this.shared.rootPath, ALLOWLIST_FILE, {
      version: FILE_VERSION,
      entries: nextEntries,
    });
    return true;
  }

  listAllowlist(): readonly AllowlistEntry[] {
    const file = readAllowlistFile(this.shared.rootPath);
    const out: AllowlistEntry[] = [];
    for (const serverUrl of Object.keys(file.entries).sort(compareCodeUnits)) {
      for (const tool of [...file.entries[serverUrl]!].sort(compareCodeUnits)) {
        out.push(Object.freeze({ serverUrl, tool }));
      }
    }
    return Object.freeze(out);
  }

  private place(): string {
    return this.shared.secrets.file ?? 'system';
  }

  private markLiveDisconnected(id: string, reason: string): RemoteServer[] {
    const nextGen = (this.shared.generations.get(id) ?? 0) + 1;
    this.shared.generations.set(id, nextGen);
    const active = this.shared.liveHandles.get(id);
    if (active === undefined) return [];
    this.shared.liveHandles.delete(id);
    const list = [...active];
    for (const server of list) server.markDisconnected(reason);
    return list;
  }

  private async recordOf(id: string, entry: StoredServerEntry): Promise<RemoteServerRecord> {
    const canonical = canonicalizeRemoteUrl(entry.url);
    let hasSecret = false;
    if (entry.auth.mode === 'bearer-token' || entry.auth.mode === 'api-key') {
      hasSecret = entry.secretSlot !== undefined && (await this.readStaticSecret(id, canonical.href, entry.secretSlot)) !== undefined;
    } else if (entry.auth.mode === 'oauth') {
      hasSecret = entry.secretSlot !== undefined && (await this.readOAuthTokens(id, canonical.href, entry.auth, entry.secretSlot)) !== undefined;
    }
    return Object.freeze({
      id,
      name: entry.name,
      url: canonical.href,
      auth: entry.auth,
      hasSecret,
    });
  }

  private async readStaticSecret(
    id: string,
    canonicalUrl: string,
    slot: StoredSecretSlot,
  ): Promise<RemoteSecret | undefined> {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.shared.secrets.read(slotKeyName(slot));
    } catch (cause) {
      throw new RemoteError('key_store', 'key store read failed', { cause });
    }
    if (bytes === undefined) return undefined;
    let parsed: { version?: unknown; urlSha256?: unknown; secret?: unknown };
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as typeof parsed;
    } catch {
      throw new RemoteError('invalid_key_store_entry', `the key store entry for remote MCP server \`${id}\` is invalid or bound to another URL`);
    }
    if (parsed.version !== SECRET_ENTRY_VERSION || parsed.urlSha256 !== sha256Hex(canonicalUrl) || typeof parsed.secret !== 'string') {
      throw new RemoteError('invalid_key_store_entry', `the key store entry for remote MCP server \`${id}\` is invalid or bound to another URL`);
    }
    return new RemoteSecret(parsed.secret);
  }

  private async readOAuthTokens(
    id: string,
    canonicalUrl: string,
    auth: RemoteAuth,
    slot: StoredSecretSlot,
  ): Promise<StoredOAuthTokens | undefined> {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.shared.secrets.read(slotKeyName(slot));
    } catch (cause) {
      throw new RemoteError('key_store', 'key store read failed', { cause });
    }
    if (bytes === undefined) return undefined;
    let parsed: Partial<StoredOAuthTokens> & { version?: unknown; urlSha256?: unknown };
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as typeof parsed;
    } catch {
      throw new RemoteError('invalid_key_store_entry', `the key store entry for remote MCP server \`${id}\` is invalid or bound to another URL`);
    }
    if (
      parsed.version !== OAUTH_SECRET_ENTRY_VERSION
      || parsed.urlSha256 !== sha256Hex(canonicalUrl)
      || typeof parsed.accessToken !== 'string'
      || typeof parsed.clientId !== 'string'
      || typeof parsed.tokenEndpoint !== 'string'
      || typeof parsed.resource !== 'string'
    ) {
      throw new RemoteError('invalid_key_store_entry', `the key store entry for remote MCP server \`${id}\` is invalid or bound to another URL`);
    }
    if (auth.mode === 'oauth' && auth.clientId !== undefined && parsed.clientId !== auth.clientId) {
      throw new RemoteError('invalid_key_store_entry', `the key store entry for remote MCP server \`${id}\` is invalid or bound to another URL`);
    }
    return {
      accessToken: parsed.accessToken,
      ...(typeof parsed.refreshToken === 'string' ? { refreshToken: parsed.refreshToken } : {}),
      ...(typeof parsed.expiresAt === 'number' ? { expiresAt: parsed.expiresAt } : {}),
      clientId: parsed.clientId,
      ...(typeof parsed.clientSecret === 'string' ? { clientSecret: parsed.clientSecret } : {}),
      tokenEndpoint: parsed.tokenEndpoint,
      resource: parsed.resource,
    };
  }

  private async commitOAuthTokens(
    id: string,
    canonicalUrl: string,
    expectedAuth: RemoteAuth,
    tokens: StoredOAuthTokens,
  ): Promise<RemoteServerRecord> {
    const encoded = encodeOAuthSecret(canonicalUrl, tokens);
    const index = readServersIndex(this.shared.rootPath);
    const existing = index.servers[id];
    if (existing === undefined) {
      throw new RemoteError('unknown_server', `remote MCP server \`${id}\` is not registered on this device`);
    }
    if (existing.url !== canonicalUrl || !sameAuth(existing.auth, expectedAuth)) {
      throw new RemoteError('oauth', `remote MCP server \`${id}\` configuration changed during OAuth login`);
    }
    const slot = existing.secretSlot
      ? { ...existing.secretSlot, stores: [...new Set([...existing.secretSlot.stores, this.place()])] }
      : newSecretSlot(this.place());
    this.markLiveDisconnected(id, 'remote MCP OAuth credentials updated');
    writeJsonStoreFileAtomic(this.shared.rootPath, SERVERS_FILE, {
      version: FILE_VERSION,
      servers: { ...index.servers, [id]: { ...existing, secretSlot: slot } },
      ...(index.retiredSlots === undefined ? {} : { retiredSlots: index.retiredSlots }),
    });
    await this.writeSecret(slotKeyName(slot), encoded);
    return Object.freeze({
      id,
      name: existing.name,
      url: canonicalUrl,
      auth: existing.auth,
      hasSecret: true,
    });
  }

  private async persistRefreshedOAuth(
    id: string,
    expectedGeneration: number,
    canonicalUrl: string,
    tokens: StoredOAuthTokens,
  ): Promise<void> {
    const encoded = encodeOAuthSecret(canonicalUrl, tokens);
    if ((this.shared.generations.get(id) ?? 0) !== expectedGeneration) {
      throw new RemoteError('oauth', `remote MCP server \`${id}\` was modified or disconnected during token refresh`);
    }
    const index = readServersIndex(this.shared.rootPath);
    const existing = index.servers[id];
    if (existing === undefined || existing.url !== canonicalUrl || existing.auth.mode !== 'oauth' || existing.secretSlot === undefined) {
      throw new RemoteError('oauth', `remote MCP server \`${id}\` configuration changed during token refresh`);
    }
    await this.writeSecret(slotKeyName(existing.secretSlot), encoded);
  }

  private async writeSecret(key: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.shared.secrets.write(key, bytes);
    } catch (cause) {
      throw new RemoteError('key_store', 'key store write failed', { cause });
    }
  }

  private async deleteSecret(key: string): Promise<void> {
    try {
      await this.shared.secrets.delete(key);
    } catch (cause) {
      throw new RemoteError('key_store', 'key store delete failed', { cause });
    }
  }
}

/** Enforces the device-persisted ADR-0013 URL-bound allowlist and `RemoteApprover` gate. */
export class RemotePermission implements Permission {
  private constructor(
    private readonly store: RemoteMcpStore,
    private readonly server: RemoteServer,
    private readonly approver: RemoteApprover | undefined,
    private readonly grant: Grant,
    private readonly attempt: AttemptId | undefined,
  ) {}

  static create(
    store: RemoteMcpStore,
    server: RemoteServer,
    approver?: RemoteApprover,
    attempt?: AttemptId,
  ): { readonly holder: GrantHolder; readonly permission: RemotePermission } {
    const { holder, grant } = Grant.create();
    return { holder, permission: new RemotePermission(store, server, approver, grant, attempt) };
  }

  static withGrant(
    store: RemoteMcpStore,
    server: RemoteServer,
    approver: RemoteApprover | undefined,
    grant: Grant,
    attempt?: AttemptId,
  ): RemotePermission {
    return new RemotePermission(store, server, approver, grant, attempt);
  }

  async ask(call: GatewayToolCall): Promise<Grant> {
    const closed = this.server.closedMessage();
    if (closed !== undefined) throw new Error(closed);
    if (this.grant.isOver()) throw new Error('tool session grant has ended');

    const tool = parseServerTool(call.name, this.server.name());
    if (tool === undefined) {
      throw new Error(`unexpected tool name \`${call.name}\` for remote MCP server \`${this.server.name()}\``);
    }
    if (this.store.isAllowed(this.server.url(), tool)) {
      const closedAfter = this.server.closedMessage();
      if (closedAfter !== undefined) throw new Error(closedAfter);
      return this.grant;
    }
    if (this.approver === undefined) {
      throw new Error(`remote MCP tool \`${tool}\` on \`${this.server.name()}\` is not allowlisted and no approver is configured`);
    }
    const request: RemoteToolRequest = {
      ...(this.attempt === undefined ? {} : { attempt: this.attempt }),
      server: this.server.name(),
      serverUrl: this.server.url(),
      tool,
      fullName: call.name,
      arguments: call.arguments,
    };

    const outcome = await Promise.race([
      this.server.waitDisconnected().then((reason) => ({ kind: 'disconnected' as const, reason })),
      this.approver.decide(request).then((decision) => ({ kind: 'decided' as const, decision })),
    ]);
    if (outcome.kind === 'disconnected') throw new Error(outcome.reason);
    const closedAfter = this.server.closedMessage();
    if (closedAfter !== undefined) throw new Error(closedAfter);

    if (outcome.decision.decision === 'allow_once') return this.grant;
    if (outcome.decision.decision === 'always_allow') {
      this.store.allow(this.server.url(), tool);
      return this.grant;
    }
    throw new Error(outcome.decision.reason);
  }
}

/** One active MCP server served on the gateway's loopback listener for a single session. */
export class Serving {
  private readonly serverAddress: McpServer;
  private readonly listedDigest: Digest;
  private readonly holder: GrantHolder;
  private readonly lease: McpLoopbackFrontLease;
  private readonly httpServer: McpHttpServer;
  private readonly tools: Tools;
  private readonly activeCalls: Set<Promise<void>>;
  private readonly onDispose: () => void;
  private closingPromise: Promise<void> | undefined;

  /** @internal */
  constructor(init: {
    readonly address: McpServer;
    readonly digest: Digest;
    readonly holder: GrantHolder;
    readonly lease: McpLoopbackFrontLease;
    readonly httpServer: McpHttpServer;
    readonly tools: Tools;
    readonly activeCalls: Set<Promise<void>>;
    readonly onDispose: () => void;
  }) {
    this.serverAddress = Object.freeze(init.address);
    this.listedDigest = init.digest;
    this.holder = init.holder;
    this.lease = init.lease;
    this.httpServer = init.httpServer;
    this.tools = init.tools;
    this.activeCalls = init.activeCalls;
    this.onDispose = init.onDispose;
  }

  /** Loopback MCP server address (`{ name, url }`) for the agent launch. */
  address(): McpServer {
    return this.serverAddress;
  }

  /** SHA-256 digest of the exposed tool definitions for prompt-cache stability checks. */
  digest(): Digest {
    return this.listedDigest;
  }

  /** Ends the session, waits for all in-flight calls to settle, and closes backing resources. */
  close(): Promise<void> {
    if (this.closingPromise === undefined) {
      this.onDispose();
      this.holder.revoke();
      this.lease.revoke();
      this.httpServer.close();
      const pending = [...this.activeCalls];
      this.closingPromise = Promise.allSettled(pending).then(async () => {
        await this.tools.close?.();
      });
    }
    return this.closingPromise;
  }

  [inspect.custom](): string {
    const safeUrl = this.serverAddress.url.replace(/\/mcp\/[^/]+$/u, '/mcp/<redacted>');
    return `Serving { address: { name: ${JSON.stringify(this.serverAddress.name)}, url: ${JSON.stringify(safeUrl)} } }`;
  }
}

async function readBoundedRequestBody(
  request: import('node:http').IncomingMessage,
  maxBytes: number,
): Promise<Buffer | 'too_large'> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) return 'too_large';
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Single loopback HTTP listener shared by all MCP sessions of the device.
 * Each served session receives an unguessable `/mcp/<secret>` capability URL.
 */
export class Gateway {
  private readonly frontHost: McpLoopbackFrontHost;
  private readonly limits: Limits;
  private readonly homes: Pick<Homes, 'path'> | undefined;
  private readonly sessions = new Set<Serving>();
  private closed = false;

  private constructor(frontHost: McpLoopbackFrontHost, limits: Limits, homes?: Pick<Homes, 'path'>) {
    this.frontHost = frontHost;
    this.limits = limits;
    this.homes = homes;
  }

  static async open(limits?: Partial<Limits>): Promise<Gateway> {
    const resolved = normalizeLimits(limits);
    const frontHost = await startMcpLoopbackFrontHost();
    return new Gateway(frontHost, resolved);
  }

  /** Opens a gateway wired to the device's `Homes` so `serveStdio` is enabled. */
  static async openIn(homes: Pick<Homes, 'path'>, limits?: Partial<Limits>): Promise<Gateway> {
    const resolved = normalizeLimits(limits);
    const frontHost = await startMcpLoopbackFrontHost();
    return new Gateway(frontHost, resolved, homes);
  }

  /** Launches a local stdio MCP server and serves it over this gateway for one session. */
  async serveStdio(spec: StdioSpec, permission: Permission, readOnly: boolean): Promise<Serving> {
    if (this.homes === undefined) {
      throw new Error(
        'the gateway has no process-tree registry for stdio MCP servers; open it with Gateway.openIn',
      );
    }
    const stdio = await StdioServer.start(this.homes, spec, this.limits);
    try {
      return this.serve(stdio, permission, readOnly);
    } catch (error) {
      await stdio.close();
      throw error;
    }
  }

  /** Connects a registered remote `streamable-http` MCP server and serves it behind `RemotePermission`. */
  async serveRemote(
    store: RemoteMcpStore,
    id: string,
    approver: RemoteApprover | undefined,
    readOnly: boolean,
  ): Promise<Serving> {
    const remote = await store.connect(id, this.limits);
    const { holder, grant } = Grant.create();
    const permission = RemotePermission.withGrant(store, remote, approver, grant);
    try {
      return this.serveWithGrant(remote, permission, readOnly, holder, grant);
    } catch (error) {
      holder.revoke();
      await remote.close();
      throw error;
    }
  }

  /** Serves one `Tools` implementation for a single session. */
  serve(tools: Tools, permission: Permission, readOnly: boolean): Serving {
    const { holder, grant } = Grant.create();
    return this.serveWithGrant(tools, permission, readOnly, holder, grant);
  }

  private serveWithGrant(
    tools: Tools,
    permission: Permission,
    readOnly: boolean,
    holder: GrantHolder,
    sessionGrant: Grant,
  ): Serving {
    if (this.closed) {
      throw new Error('gateway is closed');
    }
    const filtered = filterListedForReadOnly(tools.listed(), tools, readOnly);
    const parsedTools = JSON.parse(filtered.tools) as McpServerToolDefinition[];
    const seen = new Set<string>();
    for (const tool of parsedTools) {
      const full = validateFullToolName(filtered.server, tool.name);
      if (seen.has(tool.name)) {
        throw new Error(`two tools have the name ${full}`);
      }
      seen.add(tool.name);
    }

    const maxBodyBytes = Math.min(this.limits.requestBytes, MCP_HTTP_MAX_BODY_BYTES);
    const activeCalls = new Set<Promise<void>>();
    const httpServer = createMcpHttpServer({
      origin: this.frontHost.origin,
      sessionMode: 'stateful',
      allowEmptyTools: true,
      maxBodyBytes,
      maxInFlight: this.limits.calls,
      maxOutboundFrameBytes: Math.max(this.limits.answerBytes, MCP_MAX_FRAME_BYTES),
      serverInfo: { name: filtered.server, version: '1' },
      tools: parsedTools,
      callTool: async (call) => {
        const work = (async () => {
          tools.attempted?.();
          const rawArgs = call.arguments === undefined
            ? (tools.needsArguments?.() === true ? 'null' : '{}')
            : JSON.stringify(call.arguments);
          const callSignal = AbortSignal.any([
            call.signal,
            sessionGrant.signal,
            AbortSignal.timeout(this.limits.timeMs),
          ]);
          let grant: Grant;
          try {
            grant = await raceSignal(
              permission.ask({
                name: qualifiedMcpToolName(filtered.server, call.name),
                arguments: rawArgs,
              }),
              callSignal,
            );
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return { isError: true, content: [{ type: 'text', text: reason }] };
          }
          if (grant.isOver() || callSignal.aborted) {
            return { isError: true, content: [{ type: 'text', text: UNKNOWN_OUTCOME }] };
          }
          const runSignal = AbortSignal.any([callSignal, grant.signal]);
          try {
            const answer = await raceSignal(
              tools.callResult !== undefined
                ? tools.callResult(call.name, rawArgs)
                : tools.call(call.name, rawArgs).then((text): ToolAnswer => ({ text })),
              runSignal,
            );
            const answerBytes = Buffer.byteLength(answer.text, 'utf8')
              + (answer.structuredContent === undefined
                ? 0
                : Buffer.byteLength(JSON.stringify(answer.structuredContent), 'utf8'));
            if (answerBytes > this.limits.answerBytes) {
              return { isError: true, content: [{ type: 'text', text: `tool answer exceeded ${this.limits.answerBytes} bytes` }] };
            }
            return {
              content: [{ type: 'text', text: answer.text }],
              ...(answer.structuredContent === undefined ? {} : { structuredContent: answer.structuredContent }),
            };
          } catch (error) {
            const text = runSignal.aborted
              ? UNKNOWN_OUTCOME
              : (error instanceof Error ? error.message : String(error));
            return { isError: true, content: [{ type: 'text', text }] };
          }
        })();
        const tracked = work.then(() => {}, () => {});
        activeCalls.add(tracked);
        try {
          return await work;
        } finally {
          activeCalls.delete(tracked);
        }
      },
    });

    const reservation = this.frontHost.reserve();
    const lease = this.frontHost.claim({
      frontId: reservation.frontId,
      claimSecret: reservation.claimSecret,
      dispatch: async (request, response) => {
        const method = request.method ?? 'GET';
        let body: Buffer | undefined;
        if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
          const read = await readBoundedRequestBody(request, maxBodyBytes);
          if (read === 'too_large') {
            response.writeHead(413, { Connection: 'close', 'Content-Length': '0' });
            response.end();
            return;
          }
          body = read;
        }
        const headers = new Headers();
        for (let i = 0; i < request.rawHeaders.length; i += 2) {
          headers.append(request.rawHeaders[i]!, request.rawHeaders[i + 1]!);
        }
        const webRequest = new Request(`${this.frontHost.origin}${request.url ?? '/'}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: new Uint8Array(body) }),
        });
        const webResponse = await httpServer.fetch(webRequest);
        const outHeaders: Record<string, string> = {};
        webResponse.headers.forEach((value, key) => { outHeaders[key] = value; });
        response.writeHead(webResponse.status, outHeaders);
        if (webResponse.body === null) {
          response.end();
          return;
        }
        const reader = webResponse.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done || response.destroyed || response.writableEnded) break;
            response.write(value);
          }
        } catch {
          // Stream aborted on session revocation or disconnect.
        } finally {
          reader.releaseLock();
          if (!response.writableEnded) response.end();
        }
      },
    });

    const serving = new Serving({
      address: { name: filtered.server, url: lease.url },
      digest: filtered.digest,
      holder,
      lease,
      httpServer,
      tools,
      activeCalls,
      onDispose: () => { this.sessions.delete(serving); },
    });
    this.sessions.add(serving);
    return serving;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = [...this.sessions];
    await Promise.allSettled(active.map((serving) => serving.close()));
    await this.frontHost.close();
  }
}

function normalizeLimits(input?: Partial<Limits>): Limits {
  return Object.freeze({
    requestBytes: input?.requestBytes ?? DEFAULT_GATEWAY_LIMITS.requestBytes,
    answerBytes: input?.answerBytes ?? DEFAULT_GATEWAY_LIMITS.answerBytes,
    calls: input?.calls ?? DEFAULT_GATEWAY_LIMITS.calls,
    timeMs: input?.timeMs ?? DEFAULT_GATEWAY_LIMITS.timeMs,
  });
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error(UNKNOWN_OUTCOME));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error(UNKNOWN_OUTCOME));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
