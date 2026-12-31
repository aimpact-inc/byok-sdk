import { isAbsolute } from 'node:path';
import type { ToolAuthorizationCall, ToolAuthorizationDenialCode, ToolAuthorizationVerdict } from '../tool-authorization.js';
import { parseSerializedFileScopeGrant, type SerializedFileScopeGrant } from './file-scope-serialization.js';
import {
  FILE_SCOPE_GUARD_CODES, FILE_SCOPE_GUARD_REASONS, SCOPED_FILE_TOOL_NAMES,
  type FileScopeGuardCode, type FileScopeGuardReason, type ScopedFileDenial,
} from '../file-scope-types.js';

/**
 * Pure request/response/config format of the tool-authorization loopback IPC
 * (`runtime`). Transport (HTTP server, `fetch`, and env-file IO) stays in
 * `../tool-authorization-ipc.ts` (`worker`).
 */

/**
 * Private loopback address of one runtime's `auto` gate. SDK-owned child sessions
 * read the token from a private launch file, so it authenticates the channel, not
 * a boundary against same-user code.
 */
export interface ToolAuthorizationIpcConfig {
  readonly url: string;
  readonly token: string;
  readonly timeoutMs: number;
  /**
   * Set only by the host for a file-scoped parent. A native Pi subagent child
   * then refuses every scoped file tool unless the SDK scoped tools registered,
   * so a child that could not load or verify the grant never falls back to the
   * native file tools.
   */
  readonly fileScopeRequired?: true;
  /**
   * The parent's serialized file-scope grant. The child re-resolves every root
   * and compares the recomputed digest before it registers a file tool; the
   * parent's label is never trusted on its own.
   */
  readonly fileScope?: SerializedFileScopeGrant;
}

/** Inherited only by SDK-owned native child sessions; the root comes from the digest-bound launch. */
export const TOOL_AUTHORIZATION_GATE_ENV = 'BYOK_TOOL_AUTHORIZATION_GATE';
const MAX_TIMEOUT_MS = 86_400_000;
const DENIAL_CODES: readonly ToolAuthorizationDenialCode[] = ['tool_authorization_denied', 'tool_authorization_unavailable'];
const FILE_SCOPE_ACCESS: readonly string[] = Object.freeze(['read', 'write']);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000\r\n]/u.test(value)
    ? value : undefined;
}

export function toolAuthorizationUnavailableVerdict(reason = 'tool authorization is unavailable'): ToolAuthorizationVerdict {
  return { decision: 'deny', code: 'tool_authorization_unavailable', reason };
}

export function parseToolAuthorizationIpcConfig(value: unknown): ToolAuthorizationIpcConfig {
  if (!record(value) || !text(value.url) || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token)
    || !Number.isSafeInteger(value.timeoutMs) || (value.timeoutMs as number) < 1 || (value.timeoutMs as number) > MAX_TIMEOUT_MS
    || Object.keys(value).some(key => !['url', 'token', 'timeoutMs', 'fileScopeRequired', 'fileScope'].includes(key))) throw new Error('invalid tool authorization gate config');
  const url = new URL(value.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/authorize-tool'
    || url.username || url.password || url.search || url.hash) throw new Error('tool authorization gate must use SDK loopback IPC');
  if (value.fileScopeRequired !== undefined && value.fileScopeRequired !== true) throw new Error('invalid tool authorization gate config');
  const fileScope = value.fileScope === undefined ? undefined
    : parseSerializedFileScopeGrant(value.fileScope, (message) => { throw new Error('invalid tool authorization gate config: ' + message); });
  return Object.freeze({
    url: value.url, token: value.token, timeoutMs: value.timeoutMs as number,
    ...(value.fileScopeRequired === undefined ? {} : { fileScopeRequired: true as const }),
    ...(fileScope === undefined ? {} : { fileScope }),
  });
}

export function parseToolAuthorizationCall(value: unknown): ToolAuthorizationCall {
  if (!record(value) || !text(value.toolCallId) || !text(value.toolName) || !record(value.input)
    || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)
    || ['nativeAgentId', 'parentToolCallId'].some(key => value[key] !== undefined && typeof value[key] !== 'string')) {
    throw new Error('invalid tool call');
  }
  return {
    toolCallId: value.toolCallId, toolName: value.toolName, input: value.input, cwd: value.cwd,
    ...(value.nativeAgentId === undefined ? {} : { nativeAgentId: value.nativeAgentId as string }),
    ...(value.parentToolCallId === undefined ? {} : { parentToolCallId: value.parentToolCallId as string }),
  };
}

/** The child may only report the closed deny shape; paths and content are never accepted. */
export function parseFileScopeDenial(value: unknown): ScopedFileDenial {
  if (!record(value) || Object.keys(value).some((key) => !['toolCallId', 'toolName', 'code', 'reason', 'rootId', 'access'].includes(key))) {
    throw new Error('invalid file scope denial');
  }
  const toolName = boundedText(value.toolName, 128);
  if (toolName === undefined || !(SCOPED_FILE_TOOL_NAMES as readonly string[]).includes(toolName)) throw new Error('invalid file scope denial tool');
  if (typeof value.code !== 'string' || !(FILE_SCOPE_GUARD_CODES as readonly string[]).includes(value.code)) {
    throw new Error('invalid file scope denial code');
  }
  if (typeof value.reason !== 'string' || !(FILE_SCOPE_GUARD_REASONS as readonly string[]).includes(value.reason)) {
    throw new Error('invalid file scope denial reason');
  }
  const toolCallId = value.toolCallId === undefined ? undefined : boundedText(value.toolCallId, 256);
  if (value.toolCallId !== undefined && toolCallId === undefined) throw new Error('invalid file scope denial call id');
  const rootId = value.rootId === undefined ? undefined : boundedText(value.rootId, 128);
  if (value.rootId !== undefined && rootId === undefined) throw new Error('invalid file scope denial root');
  if (value.access !== undefined && (typeof value.access !== 'string' || !FILE_SCOPE_ACCESS.includes(value.access))) {
    throw new Error('invalid file scope denial access');
  }
  return Object.freeze({
    ...(toolCallId === undefined ? {} : { toolCallId }),
    toolName: toolName as ScopedFileDenial['toolName'],
    code: value.code as FileScopeGuardCode,
    reason: value.reason as FileScopeGuardReason,
    ...(rootId === undefined ? {} : { rootId }),
    ...(value.access === undefined ? {} : { access: value.access as 'read' | 'write' }),
  });
}

export function parseToolAuthorizationVerdict(value: unknown): ToolAuthorizationVerdict {
  if (record(value) && value.decision === 'allow') return { decision: 'allow' };
  if (record(value) && value.decision === 'deny' && typeof value.code === 'string'
    && (DENIAL_CODES as readonly string[]).includes(value.code) && typeof value.reason === 'string') {
    return { decision: 'deny', code: value.code as ToolAuthorizationDenialCode, reason: value.reason };
  }
  return toolAuthorizationUnavailableVerdict();
}
