import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  CONFIGURED_TOOLSETS_MAX_ITEMS,
  ToolsetIdSchema,
  type ToolsetId,
} from '@byok-sdk/protocol';
import {
  isMcpHttpServerConfig,
  type HostReservedToolsetConfig,
  type HostReservedToolsetServerConfig,
  type McpToolsetConfig,
  type McpToolsetConnection,
  type McpToolsetConnectionRef,
  type McpToolsetConnectionResolver,
  type McpToolsetLifecycleState,
  type McpToolsetObservation,
  type McpToolsetObservedTools,
  type McpToolsetRegistryStatus,
  type McpToolsetReloadReceipt,
  type McpToolsetStatus,
} from '../types.js';
import {
  GRANTABLE_MCP_SERVER_NAME,
  GRANTABLE_TOOL_NAME,
  type McpToolsetServerObservation,
} from '../mcp/observation.js';
import { isReservedMcpServerName } from '../sdk-reserved-mcp.js';
import { compareCodeUnits } from '../util/compare-code-units.js';

const MAX_LOCAL_MCP_SERVERS_PER_TOOLSET = 16;
const MAX_LOCAL_MCP_ARGS = 64;
const MAX_LOCAL_MCP_TOKEN_CHARS = 4096;
const MAX_TOOLSET_VERSION_CHARS = 128;
const REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;

const LIFECYCLE_STATES = new Set<McpToolsetLifecycleState>([
  'installed',
  'unauthorized',
  'starting',
  'ready',
  'degraded',
  'crashed',
  'incompatible',
]);

export type McpToolsetConfigInput = Record<string, McpToolsetConfig> | undefined;
export type HostReservedToolsetConfigInput = Record<string, HostReservedToolsetConfig> | undefined;

/** Normalized registry entries may mix server types, but only user entries may refer to connections. */
type RegisteredToolset = {
  readonly exposure?: 'direct' | 'search';
  readonly mcpServers: Readonly<Record<string, HostReservedToolsetServerConfig | McpToolsetConnectionRef>>;
};

export interface McpToolsetRegistrySnapshot {
  readonly resolveMcpConnection?: McpToolsetConnectionResolver;
  readonly revision: string;
  readonly toolsets: ReadonlyMap<string, RegisteredToolset>;
  readonly configuredToolsets: readonly ToolsetId[];
  readonly definitionRevisions: ReadonlyMap<string, string>;
}

interface StoredObservation {
  definitionRevision: string;
  observation: Readonly<McpToolsetObservation>;
}

export const MCP_TOOLSET_VALIDATION_ERROR_CODES = [
  'mcp_toolset_invalid_config',
  'mcp_toolset_limit_exceeded',
  'mcp_toolset_invalid_id',
  'mcp_toolset_forbidden_field',
  'mcp_toolset_invalid_exposure',
  'mcp_toolset_invalid_server_name',
  'mcp_toolset_reserved_server',
  'mcp_toolset_invalid_command',
  'mcp_toolset_command_option_like',
  'mcp_toolset_command_not_absolute',
  'mcp_toolset_invalid_args',
  'mcp_toolset_invalid_approve_tools',
  'mcp_toolset_invalid_expected_revision',
  'mcp_toolset_unknown_toolset',
  'mcp_toolset_invalid_observation',
] as const;

export type McpToolsetValidationErrorCode = (typeof MCP_TOOLSET_VALIDATION_ERROR_CODES)[number];

export class McpToolsetValidationError extends Error {
  constructor(readonly code: McpToolsetValidationErrorCode, message: string) {
    super(message);
    this.name = 'McpToolsetValidationError';
  }
}

export class McpToolsetRevisionConflictError extends Error {
  readonly code = 'mcp_toolset_revision_conflict' as const;

  constructor(readonly expectedRevision: string, readonly actualRevision: string) {
    super(`toolset registry revision conflict: expected ${expectedRevision}, current ${actualRevision}`);
    this.name = 'McpToolsetRevisionConflictError';
  }
}

export class McpToolsetDefinitionRevisionConflictError extends Error {
  readonly code = 'mcp_toolset_definition_revision_conflict' as const;

  constructor(
    readonly toolsetId: string,
    readonly expectedRevision: string,
    readonly actualRevision: string,
  ) {
    super(
      `toolset definition revision conflict for ${JSON.stringify(toolsetId)}: expected ${expectedRevision}, current ${actualRevision}`,
    );
    this.name = 'McpToolsetDefinitionRevisionConflictError';
  }
}

export type McpToolsetRefusalCode =
  | McpToolsetValidationErrorCode
  | McpToolsetRevisionConflictError['code']
  | McpToolsetDefinitionRevisionConflictError['code'];

function isNonEmptySingleLine(value: unknown, maxChars = MAX_LOCAL_MCP_TOKEN_CHARS): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxChars && !/[\u0000\r\n]/u.test(value);
}

/**
 * Every configured MCP server `command` must be an absolute path, checked here
 * — at the single gate through which a toolset definition enters the registry —
 * so no probe, claim, projection or adapter `start()` ever sees a command this
 * device cannot name.
 *
 * A bare name is a PATH lookup resolved in the child's environment at spawn
 * time, which means the registry's content revision would identify a string
 * rather than a program: the same configuration could run two different
 * executables on two days, and the launch-directory boundary would chdir before
 * the lookup happened. A `command` starting with `-` is refused separately
 * because `exec`/`spawn` argument vectors read a leading dash as an option of
 * their own rather than as a program.
 *
 * Nothing is resolved, normalized or looked up here. This module does not own a
 * PATH search and does not invent one; an operator whose configuration carries a
 * bare `acme-agent` changes their configuration.
 *
 * An absolute path is NOT an attestation of WHICH executor runs: it says the
 * device named one file, not that the file is the product it claims to be.
 */
function assertAbsoluteServerCommand(label: string, command: string): void {
  if (command.startsWith('-')) {
    throw new McpToolsetValidationError(
      'mcp_toolset_command_option_like',
      `${label} must not start with "-": mcp_toolset_command_option_like ${JSON.stringify(command)}`,
    );
  }
  if (!path.isAbsolute(command)) {
    throw new McpToolsetValidationError(
      'mcp_toolset_command_not_absolute',
      `${label} must be an absolute path: mcp_toolset_command_not_absolute ${JSON.stringify(command)}`,
    );
  }
}

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')}`;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function validateStringMap(
  raw: unknown,
  label: string,
  maxEntries: number,
  invalidKey: RegExp,
): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${label} must be a string map`);
  }
  const entries = Object.entries(raw);
  if (entries.length > maxEntries) {
    throw new McpToolsetValidationError('mcp_toolset_limit_exceeded', `${label} may contain at most ${maxEntries} entries`);
  }
  const copy: Record<string, string> = {};
  for (const [key, value] of entries.sort(([a], [b]) => compareCodeUnits(a, b))) {
    if (!isNonEmptySingleLine(key, 256) || invalidKey.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) {
      throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${label} contains invalid key ${JSON.stringify(key)}`);
    }
    if (typeof value !== 'string' || value.length > MAX_LOCAL_MCP_TOKEN_CHARS || /[\u0000\r\n]/u.test(value)) {
      throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${label}.${key} must be a single-line string`);
    }
    copy[key] = value;
  }
  return Object.freeze(copy);
}

function validateApproveTools(approved: unknown, label: string): readonly string[] {
  if (approved === undefined) return [];
  if (!Array.isArray(approved)
    || approved.some((name: unknown) => typeof name !== 'string' || !GRANTABLE_TOOL_NAME.test(name)
      || ['__proto__', 'prototype', 'constructor'].includes(name))
    || new Set(approved).size !== approved.length) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_approve_tools',
      `${label}.approveTools must be a unique list of exact grantable tool names; wildcards and prototype keys are forbidden`,
    );
  }
  return Object.freeze([...(approved as string[])].sort(compareCodeUnits));
}

function validateHttpUrl(raw: unknown, label: string): string {
  if (!isNonEmptySingleLine(raw)) {
    throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${label} must be a non-empty single-line URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${label} must be a valid URL`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${label} must not embed credentials in the URL`);
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${label} must use https:// or a loopback http:// URL`);
  }
  return raw;
}

/** Never include the binding id or a resolver diagnostic in a refusal or a task event. */
export function lookupMcpConnection(
  resolve: McpToolsetConnectionResolver | undefined, toolsetId: string, serverName: string, connectionId: string,
): McpToolsetConnection | undefined {
  try {
    const connection = resolve?.({ toolsetId, serverName, connectionId });
    if (connection?.signal instanceof AbortSignal && !connection.signal.aborted && typeof connection.connect === 'function') {
      return connection;
    }
  } catch {
    // The resolver is Host code. Its error may include private account details.
  }
  return undefined;
}

function canonicalServers(toolset: RegisteredToolset): readonly unknown[] {
  return Object.entries(toolset.mcpServers)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([name, server]) => {
      if ('connectionId' in server) return [name, 'connection', server.connectionId] as const;
      if (isMcpHttpServerConfig(server)) {
        const headerEntries = Object.entries(server.headers ?? {}).sort(([a], [b]) => compareCodeUnits(a, b));
        return [
          name,
          'http',
          server.url,
          ...(headerEntries.length ? [digest(headerEntries)] : []),
          ...(server.approveTools?.length ? [server.approveTools] : []),
        ] as const;
      }
      const envEntries = Object.entries(('env' in server ? server.env : undefined) ?? {}).sort(([a], [b]) => compareCodeUnits(a, b));
      return [
        name,
        server.command,
        [...(server.args ?? [])],
        ...(envEntries.length ? [digest(envEntries)] : []),
        ...(server.approveTools?.length ? [server.approveTools] : []),
        ...(server.taskContext === true ? [true] : []),
      ] as const;
    });
}

/** The full content identity of one local definition, including any search exposure. */
function canonicalToolset(toolset: RegisteredToolset): unknown {
  // Omitted and explicit direct exposure retain the original digest bytes.
  return { servers: canonicalServers(toolset), ...(toolset.exposure === 'search' ? { exposure: toolset.exposure } : {}) };
}

function resolveToolsets(
  configured: McpToolsetConfigInput | HostReservedToolsetConfigInput,
  field: 'mcpToolsets' | 'hostReservedToolsets',
  resolveMcpConnection?: McpToolsetConnectionResolver,
) {
  const allowHostExtensions = field === 'hostReservedToolsets';
  const label = `DaemonConfig.${field}`;
  if (configured !== undefined && (configured === null || typeof configured !== 'object' || Array.isArray(configured))) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_config',
      `${label} must be an object keyed by logical toolset id`,
    );
  }
  const toolsetEntries = Object.entries(configured ?? {});
  if (field === 'mcpToolsets' && toolsetEntries.length > CONFIGURED_TOOLSETS_MAX_ITEMS) {
    throw new McpToolsetValidationError(
      'mcp_toolset_limit_exceeded',
      `${label} may contain at most ${CONFIGURED_TOOLSETS_MAX_ITEMS} toolsets`,
    );
  }

  const resolved = new Map<string, RegisteredToolset>();
  const definitionRevisions = new Map<string, string>();
  for (const [toolsetId, rawToolset] of toolsetEntries.sort(([left], [right]) => compareCodeUnits(left, right))) {
    if (!ToolsetIdSchema.safeParse(toolsetId).success) {
      throw new McpToolsetValidationError(
        'mcp_toolset_invalid_id',
        `${label} contains invalid toolset id ${JSON.stringify(toolsetId)}`,
      );
    }
    if (rawToolset === null || typeof rawToolset !== 'object' || Array.isArray(rawToolset)) {
      throw new McpToolsetValidationError(
        'mcp_toolset_invalid_config',
        `${label}.${toolsetId} must be an object`,
      );
    }
    const toolsetKeys = Object.keys(rawToolset);
    if (toolsetKeys.some((key) => key !== 'mcpServers' && key !== 'exposure')) {
      throw new McpToolsetValidationError(
        'mcp_toolset_forbidden_field',
        `${label}.${toolsetId} accepts only mcpServers and exposure`,
      );
    }
    const { exposure } = rawToolset;
    if (exposure !== undefined && exposure !== 'direct' && exposure !== 'search') {
      throw new McpToolsetValidationError(
        'mcp_toolset_invalid_exposure',
        `${label}.${toolsetId}.exposure must be direct or search`,
      );
    }
    const rawServers = (rawToolset as { mcpServers?: unknown }).mcpServers;
    if (rawServers === null || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
      throw new McpToolsetValidationError(
        'mcp_toolset_invalid_config',
        `${label}.${toolsetId}.mcpServers must be an object`,
      );
    }
    const serverEntries = Object.entries(rawServers);
    if (serverEntries.length === 0 || serverEntries.length > MAX_LOCAL_MCP_SERVERS_PER_TOOLSET) {
      throw new McpToolsetValidationError(
        'mcp_toolset_limit_exceeded',
        `${label}.${toolsetId}.mcpServers must contain 1-${MAX_LOCAL_MCP_SERVERS_PER_TOOLSET} servers`,
      );
    }

    const servers: Record<string, HostReservedToolsetServerConfig | McpToolsetConnectionRef> = {};
    for (const [serverName, rawServer] of serverEntries.sort(([left], [right]) => compareCodeUnits(left, right))) {
      if (!ToolsetIdSchema.safeParse(serverName).success) {
        throw new McpToolsetValidationError(
          'mcp_toolset_invalid_server_name',
          `${label}.${toolsetId}.mcpServers contains invalid server name ${JSON.stringify(serverName)}`,
        );
      }
      if (!GRANTABLE_MCP_SERVER_NAME.test(serverName)) {
        throw new McpToolsetValidationError(
          'mcp_toolset_invalid_server_name',
          `${label}.${toolsetId}.mcpServers contains server name ${JSON.stringify(serverName)}, which cannot be expressed as a runtime MCP server name (1-64 of A-Z a-z 0-9 _ -, not starting with -)`,
        );
      }
      if (isReservedMcpServerName(serverName)) {
        throw new McpToolsetValidationError(
          'mcp_toolset_reserved_server',
          `${label}.${toolsetId}.mcpServers.${serverName} uses a server name reserved by the daemon`,
        );
      }
      if (rawServer === null || typeof rawServer !== 'object' || Array.isArray(rawServer)) {
        throw new McpToolsetValidationError(
          'mcp_toolset_invalid_config',
          `${label}.${toolsetId}.mcpServers.${serverName} must be an object`,
        );
      }
      const serverKeys = Object.keys(rawServer);
      if (Object.hasOwn(rawServer, 'connectionId')) {
        const where = `${label}.${toolsetId}.mcpServers.${serverName}`;
        if (allowHostExtensions || serverKeys.length !== 1) {
          throw new McpToolsetValidationError('mcp_toolset_forbidden_field', `${where} only accepts a standalone user connection reference`);
        }
        if (exposure === 'search') {
          throw new McpToolsetValidationError('mcp_toolset_invalid_exposure', `${where} requires direct exposure`);
        }
        const { connectionId } = rawServer as { connectionId: unknown };
        if (typeof connectionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(connectionId)
          || !lookupMcpConnection(resolveMcpConnection, toolsetId, serverName, connectionId)) {
          throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${where} requires an approved Host connection`);
        }
        servers[serverName] = Object.freeze({ connectionId });
        continue;
      }
      const httpCandidate = allowHostExtensions && ('url' in rawServer || (rawServer as { type?: unknown }).type === 'http');
      if (httpCandidate) {
        if (serverKeys.some((key) => key !== 'type' && key !== 'url' && key !== 'headers' && key !== 'approveTools')) {
          throw new McpToolsetValidationError(
            'mcp_toolset_forbidden_field',
            `${label}.${toolsetId}.mcpServers.${serverName} accepts only type, url, headers and approveTools`,
          );
        }
        const server = rawServer as { type?: unknown; url?: unknown; headers?: unknown; approveTools?: unknown };
        if (server.type !== undefined && server.type !== 'http') {
          throw new McpToolsetValidationError(
            'mcp_toolset_invalid_config',
            `${label}.${toolsetId}.mcpServers.${serverName}.type must be "http" when set`,
          );
        }
        const url = validateHttpUrl(server.url, `${label}.${toolsetId}.mcpServers.${serverName}.url`);
        const headers = validateStringMap(
          server.headers,
          `${label}.${toolsetId}.mcpServers.${serverName}.headers`,
          32,
          /[\u0000\r\n:\s]/u,
        );
        const approveTools = validateApproveTools(server.approveTools, `${label}.${toolsetId}.mcpServers.${serverName}`);
        servers[serverName] = Object.freeze({
          type: 'http' as const,
          url,
          ...(headers !== undefined && Object.keys(headers).length > 0 ? { headers } : {}),
          ...(approveTools.length > 0 ? { approveTools } : {}),
        });
        continue;
      }

      if (serverKeys.some((key) =>
        key !== 'command' && key !== 'args' && key !== 'approveTools' && key !== 'taskContext'
        && (!allowHostExtensions || key !== 'env'))) {
        throw new McpToolsetValidationError(
          'mcp_toolset_forbidden_field',
          `${label}.${toolsetId}.mcpServers.${serverName} accepts only command, args, approveTools and taskContext; env, headers, and remote task data are not supported`,
        );
      }
      const server = rawServer as { command?: unknown; args?: unknown; env?: unknown; approveTools?: unknown; taskContext?: unknown };
      if (!isNonEmptySingleLine(server.command)) {
        throw new McpToolsetValidationError(
          'mcp_toolset_invalid_command',
          `${label}.${toolsetId}.mcpServers.${serverName}.command must be a non-empty single-line string no longer than ${MAX_LOCAL_MCP_TOKEN_CHARS} characters`,
        );
      }
      assertAbsoluteServerCommand(
        `${label}.${toolsetId}.mcpServers.${serverName}.command`,
        server.command,
      );
      if (server.args !== undefined && !Array.isArray(server.args)) {
        throw new McpToolsetValidationError(
          'mcp_toolset_invalid_args',
          `${label}.${toolsetId}.mcpServers.${serverName}.args must be an array`,
        );
      }
      const args = server.args ?? [];
      if (args.length > MAX_LOCAL_MCP_ARGS || args.some((arg) => !isNonEmptySingleLine(arg))) {
        throw new McpToolsetValidationError(
          'mcp_toolset_invalid_args',
          `${label}.${toolsetId}.mcpServers.${serverName}.args must contain at most ${MAX_LOCAL_MCP_ARGS} non-empty single-line strings`,
        );
      }
      const env = allowHostExtensions
        ? validateStringMap(server.env, `${label}.${toolsetId}.mcpServers.${serverName}.env`, 64, /[\u0000\r\n=]/u)
        : undefined;
      const approveTools = validateApproveTools(server.approveTools, `${label}.${toolsetId}.mcpServers.${serverName}`);
      const taskContext = Object.hasOwn(server, 'taskContext') ? server.taskContext : undefined;
      if (taskContext !== undefined && taskContext !== true) {
        throw new McpToolsetValidationError(
          'mcp_toolset_invalid_config',
          `${label}.${toolsetId}.mcpServers.${serverName}.taskContext must be true when set`,
        );
      }
      servers[serverName] = Object.freeze({
        command: server.command,
        ...(approveTools.length > 0 ? { approveTools } : {}),
        ...(args.length > 0 ? { args: Object.freeze([...args]) as readonly string[] } : {}),
        ...(env !== undefined && Object.keys(env).length > 0 ? { env } : {}),
        ...(taskContext === true ? { taskContext } : {}),
      });
    }
    const toolset = Object.freeze({
      mcpServers: Object.freeze(servers),
      ...(exposure === 'search' ? { exposure } : {}),
    });
    resolved.set(toolsetId, toolset);
    definitionRevisions.set(toolsetId, digest(canonicalToolset(toolset)));
  }

  return { resolved, definitionRevisions };
}

function buildState(
  configured: McpToolsetConfigInput,
  reserved: ReturnType<typeof resolveToolsets>,
  resolveMcpConnection?: McpToolsetConnectionResolver,
): McpToolsetRegistrySnapshot {
  const { resolved, definitionRevisions } = resolveToolsets(configured, 'mcpToolsets', resolveMcpConnection);
  const reservedServerNames = new Set(
    [...reserved.resolved.values()].flatMap((toolset) => Object.keys(toolset.mcpServers)),
  );
  for (const [id, toolset] of resolved) {
    if (reserved.resolved.has(id)) {
      throw new McpToolsetValidationError(
        'mcp_toolset_invalid_config',
        `DaemonConfig.mcpToolsets uses toolset id ${JSON.stringify(id)} reserved by hostReservedToolsets`,
      );
    }
    const serverName = Object.keys(toolset.mcpServers).find((name) => reservedServerNames.has(name));
    if (serverName !== undefined) {
      throw new McpToolsetValidationError(
        'mcp_toolset_reserved_server',
        `DaemonConfig.mcpToolsets.${id} uses server name ${JSON.stringify(serverName)} reserved by hostReservedToolsets`,
      );
    }
  }
  const configuredToolsets = Object.freeze([...resolved.keys()]) as readonly ToolsetId[];
  const canonical = configuredToolsets.map((toolsetId) => [toolsetId, canonicalToolset(resolved.get(toolsetId)!)] as const);
  return Object.freeze({
    revision: digest(canonical),
    ...(resolveMcpConnection && { resolveMcpConnection }),
    toolsets: new Map([...resolved, ...reserved.resolved]),
    configuredToolsets,
    definitionRevisions: new Map([...definitionRevisions, ...reserved.definitionRevisions]),
  });
}

function validateObservation(input: McpToolsetObservation): Readonly<McpToolsetObservation> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_observation',
      'toolset observation must be an object',
    );
  }
  const keys = Object.keys(input);
  if (keys.some((key) => key !== 'state' && key !== 'observedAt' && key !== 'version' && key !== 'reasonCode')) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_observation',
      'toolset observation accepts only state, observedAt, version, and reasonCode',
    );
  }
  if (!LIFECYCLE_STATES.has(input.state)) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_observation',
      `invalid toolset lifecycle state ${JSON.stringify(input.state)}`,
    );
  }
  if (typeof input.observedAt !== 'string' || Number.isNaN(Date.parse(input.observedAt))) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_observation',
      'toolset observation observedAt must be an ISO timestamp',
    );
  }
  const observedAt = new Date(input.observedAt).toISOString();
  if (observedAt !== input.observedAt) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_observation',
      'toolset observation observedAt must be a canonical ISO timestamp',
    );
  }
  if (input.version !== undefined && !isNonEmptySingleLine(input.version, MAX_TOOLSET_VERSION_CHARS)) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_observation',
      `toolset observation version must be a non-empty single-line string no longer than ${MAX_TOOLSET_VERSION_CHARS} characters`,
    );
  }
  if (input.reasonCode !== undefined && !REASON_CODE_PATTERN.test(input.reasonCode)) {
    throw new McpToolsetValidationError(
      'mcp_toolset_invalid_observation',
      'toolset observation reasonCode must match [a-z0-9][a-z0-9._-]{0,63}',
    );
  }
  return Object.freeze({
    state: input.state,
    observedAt,
    ...(input.version === undefined ? {} : { version: input.version }),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
  });
}

/** Records the tools that servers of one toolset listed, against the definition they belong to. */
export type RecordMcpToolsetObservedTools = (
  toolsetId: string,
  expectedDefinitionRevision: string,
  servers: Readonly<Record<string, readonly string[]>>,
  observedAt: string,
) => void;

/**
 * Group one probe batch's per-server observations by toolset and record each
 * toolset whose every server answered. A toolset with a failed server in the
 * batch is skipped, so a recorded list is never a partial one.
 */
export function recordProbedToolsets(
  observations: Readonly<Record<string, Pick<McpToolsetServerObservation, 'toolsetId' | 'tools'>>>,
  definitionRevisions: Readonly<Record<string, string>>,
  failedToolsets: ReadonlySet<string>,
  record: RecordMcpToolsetObservedTools,
): void {
  const byToolset = new Map<string, Record<string, readonly string[]>>();
  for (const [serverName, entry] of Object.entries(observations)) {
    if (failedToolsets.has(entry.toolsetId)) continue;
    const servers = byToolset.get(entry.toolsetId) ?? {};
    servers[serverName] = entry.tools.map((tool) => tool.name);
    byToolset.set(entry.toolsetId, servers);
  }
  const observedAt = new Date().toISOString();
  for (const [toolsetId, servers] of byToolset) {
    const definitionRevision = definitionRevisions[toolsetId];
    if (definitionRevision !== undefined) record(toolsetId, definitionRevision, servers, observedAt);
  }
}

interface StoredObservedTools {
  readonly definitionRevision: string;
  readonly observedTools: Readonly<McpToolsetObservedTools>;
}

/** Single mutable owner of immutable-at-a-time device-local toolset snapshots. */
export class McpToolsetRegistry {
  private readonly reserved: ReturnType<typeof resolveToolsets>;
  private state: McpToolsetRegistrySnapshot;
  private observations = new Map<string, StoredObservation>();
  private observedTools = new Map<string, StoredObservedTools>();

  constructor(
    configured?: McpToolsetConfigInput,
    hostReservedToolsets?: HostReservedToolsetConfigInput,
    private readonly resolveMcpConnection?: McpToolsetConnectionResolver,
  ) {
    this.reserved = resolveToolsets(hostReservedToolsets, 'hostReservedToolsets');
    this.state = buildState(configured, this.reserved, this.resolveMcpConnection);
  }

  snapshot(): McpToolsetRegistrySnapshot {
    return this.state;
  }

  status(): McpToolsetRegistryStatus {
    return Object.freeze({
      revision: this.state.revision,
      toolsets: Object.freeze(this.statusRows()),
    });
  }

  reload(configured: McpToolsetConfigInput, expectedRevision: string): McpToolsetReloadReceipt {
    if (!REVISION_PATTERN.test(expectedRevision)) {
      throw new McpToolsetValidationError(
        'mcp_toolset_invalid_expected_revision',
        'expectedRevision must be a sha256 content revision',
      );
    }
    if (expectedRevision !== this.state.revision) {
      throw new McpToolsetRevisionConflictError(expectedRevision, this.state.revision);
    }
    const previousRevision = this.state.revision;
    const candidate = buildState(configured, this.reserved, this.resolveMcpConnection);
    if (candidate.revision === previousRevision) {
      return Object.freeze({
        previousRevision,
        revision: previousRevision,
        changed: false,
        toolsets: Object.freeze(this.statusRows()),
      });
    }

    const retained = new Map<string, StoredObservation>();
    for (const [toolsetId, stored] of this.observations) {
      if (candidate.definitionRevisions.get(toolsetId) === stored.definitionRevision) retained.set(toolsetId, stored);
    }
    const retainedTools = new Map<string, StoredObservedTools>();
    for (const [toolsetId, stored] of this.observedTools) {
      if (candidate.definitionRevisions.get(toolsetId) === stored.definitionRevision) retainedTools.set(toolsetId, stored);
    }
    this.state = candidate;
    this.observations = retained;
    this.observedTools = retainedTools;
    return Object.freeze({
      previousRevision,
      revision: candidate.revision,
      changed: true,
      toolsets: Object.freeze(this.statusRows()),
    });
  }

  report(toolsetId: string, expectedDefinitionRevision: string, observation: McpToolsetObservation): void {
    const definitionRevision = this.state.definitionRevisions.get(toolsetId);
    if (definitionRevision === undefined || this.reserved.resolved.has(toolsetId)) {
      throw new McpToolsetValidationError(
        'mcp_toolset_unknown_toolset',
        `cannot report lifecycle for unconfigured toolset ${JSON.stringify(toolsetId)}`,
      );
    }
    if (expectedDefinitionRevision !== definitionRevision) {
      throw new McpToolsetDefinitionRevisionConflictError(
        toolsetId,
        expectedDefinitionRevision,
        definitionRevision,
      );
    }
    this.observations.set(toolsetId, {
      definitionRevision,
      observation: validateObservation(observation),
    });
  }

  /**
   * Keep the grantable tool names that servers of one toolset listed, sorted: all
   * servers at once from the SDK's own probe, one at a time from the per-task
   * gateway. A server keeps its last list. An answer for a definition
   * that has since changed, or of a reserved toolset, records nothing: the
   * reload raced it. The Host-owned lifecycle observation is not touched.
   */
  recordObservedTools(
    toolsetId: string,
    expectedDefinitionRevision: string,
    servers: Readonly<Record<string, readonly string[]>>,
    observedAt: string,
  ): void {
    const definitionRevision = this.state.definitionRevisions.get(toolsetId);
    if (definitionRevision !== expectedDefinitionRevision || this.reserved.resolved.has(toolsetId)) return;
    const stored = this.observedTools.get(toolsetId);
    const merged = { ...(stored?.definitionRevision === definitionRevision ? stored.observedTools.servers : {}), ...servers };
    const sorted: Record<string, readonly string[]> = {};
    for (const serverName of Object.keys(merged).sort(compareCodeUnits)) {
      sorted[serverName] = Object.freeze([...merged[serverName]!].sort(compareCodeUnits));
    }
    this.observedTools.set(toolsetId, {
      definitionRevision,
      observedTools: Object.freeze({ observedAt, servers: Object.freeze(sorted) }),
    });
  }

  private statusRows(): McpToolsetStatus[] {
    return this.state.configuredToolsets.map((id) => {
      const observation = this.observations.get(id)?.observation;
      const observedTools = this.observedTools.get(id)?.observedTools;
      return Object.freeze({
        id,
        serverCount: Object.keys(this.state.toolsets.get(id)!.mcpServers).length,
        definitionRevision: this.state.definitionRevisions.get(id)!,
        ...(observation === undefined ? {} : { observation }),
        ...(observedTools === undefined ? {} : { observedTools }),
      });
    });
  }
}
