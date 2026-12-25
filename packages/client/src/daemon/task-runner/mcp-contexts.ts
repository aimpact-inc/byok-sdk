// `TaskRunner` members that add the SDK-owned MCP servers and their context
// tokens to a task (see ./support.ts for how a member module runs).
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentMessageEgressRequirement, TerminalProjectionSelection } from '@byok-sdk/protocol';
import { collidingMcpToolsetServerName } from '@byok-sdk/protocol/constants';
import { isMcpHttpServerConfig, type McpServerConfig, type McpToolsetConnection } from '../../types.js';
import { lookupMcpConnection } from '../toolset-registry.js';
import type { AgentRef } from '../../agent-home.js';
import { AGENT_MEMORY_MCP_SERVER_NAME, AGENT_MESSAGE_MCP_SERVER_NAME, AGENT_RESULT_MCP_SERVER_NAME } from '../../sdk-reserved-mcp.js';
import type { AgentMemoryMcpContext, SdkReservedMcpContext } from '../../sdk-reserved-helper-context.js';
import { atomicWriteFile } from '../../util/atomic-write.js';
import type { ExecutionScratch } from '../retention/scratch.js';
import { freshHostToolsetContextToken, type AgentResultContext } from './support.js';
import type { TaskRunner } from '../task-runner.js';
import type { HostToolsetContextLookup, TaskRunnerDeps } from './deps.js';

/**
 * One server's context, in the Execution's SDK directory: private to this user
 * on POSIX by mode, on Windows by the scratch root's inherited ACL. Releasing
 * the scratch at task disposal removes it. A mid-task revocation leaves it,
 * because a runtime that restarts the server must still reach the refusal of
 * the revoked token and not a failed server start.
 */
async function writeMcpContextFile(file: string, context: SdkReservedMcpContext): Promise<string> {
  await atomicWriteFile(file, JSON.stringify(context), { mode: 0o600 });
  return file;
}

function mcpContextFile(scratch: ExecutionScratch, name: string): string {
  return path.join(scratch.sdkDir, `${name}-context.json`);
}

export async function withAgentMessageMcp(
  this: TaskRunner,
  existing: Readonly<Record<string, McpServerConfig>> | undefined,
  taskId: string,
  requirement: Readonly<AgentMessageEgressRequirement> | undefined,
  scratch: ExecutionScratch,
): Promise<Readonly<Record<string, McpServerConfig>> | undefined> {
  if (requirement === undefined) return existing;
  const bin = this['deps'].agentMessageMcpBin!;
  const contextToken = `${randomUUID()}.${randomUUID()}`;
  const contextFile = await writeMcpContextFile(mcpContextFile(scratch, AGENT_MESSAGE_MCP_SERVER_NAME), {
    storeDir: this['deps'].storeDir, productId: this['deps'].productId, contextToken,
  });
  this['revokeAgentMessageContext'](taskId);
  this['messageContextByToken'].set(contextToken, taskId);
  this['messageContextByTask'].set(taskId, contextToken);
  return Object.freeze({
    ...(existing ?? {}),
    [AGENT_MESSAGE_MCP_SERVER_NAME]: Object.freeze({
      command: bin.command,
      args: Object.freeze([...bin.args, contextFile]),
    }),
  });
}

export async function withAgentResultMcp(
  this: TaskRunner,
  existing: Readonly<Record<string, McpServerConfig>> | undefined,
  taskId: string,
  selection: Readonly<TerminalProjectionSelection> | undefined,
  scratch: ExecutionScratch,
): Promise<Readonly<Record<string, McpServerConfig>> | undefined> {
  if (selection?.mode !== 'result-document') return existing;
  const bin = this['deps'].agentResultMcpBin!;
  const contextToken = `${randomUUID()}.${randomUUID()}`;
  const contextFile = await writeMcpContextFile(mcpContextFile(scratch, AGENT_RESULT_MCP_SERVER_NAME), {
    storeDir: this['deps'].storeDir, productId: this['deps'].productId, contextToken,
  });
  this['revokeAgentResultContext'](taskId);
  const context: AgentResultContext = { taskId, token: contextToken, contract: selection.contract, schema: selection.schema };
  this['resultContextByToken'].set(contextToken, context);
  this['resultContextByTask'].set(taskId, context);
  return Object.freeze({
    ...(existing ?? {}),
    [AGENT_RESULT_MCP_SERVER_NAME]: Object.freeze({
      command: bin.command,
      args: Object.freeze([...bin.args, contextFile]),
    }),
  });
}

export async function withAgentMemoryMcp(
  this: TaskRunner,
  existing: Readonly<Record<string, McpServerConfig>> | undefined,
  taskId: string,
  agentRef: AgentRef,
  mode: 'read' | 'read-write',
  bin: {command: string; args: readonly string[]},
  toolList: 'granted' | 'complete',
  scratch: ExecutionScratch,
): Promise<Readonly<Record<string, McpServerConfig>>> {
  if (existing !== undefined && Object.prototype.hasOwnProperty.call(existing, AGENT_MEMORY_MCP_SERVER_NAME)) {
    throw new Error(`MCP server name "${AGENT_MEMORY_MCP_SERVER_NAME}" is reserved by the daemon`);
  }
  const contextToken = `${randomUUID()}.${randomUUID()}`;
  const context: AgentMemoryMcpContext = {
    storeDir: this['deps'].storeDir, productId: this['deps'].productId, contextToken, mode, toolList,
  };
  const contextFile = await writeMcpContextFile(mcpContextFile(scratch, AGENT_MEMORY_MCP_SERVER_NAME), context);
  this['revokeAgentMemoryContext'](taskId);
  this['memoryContextByToken'].set(contextToken, Object.freeze({ taskId, agentRef: Object.freeze({ ...agentRef }), mode }));
  this['memoryContextByTask'].set(taskId, contextToken);
  return Object.freeze({
    ...(existing ?? {}),
    [AGENT_MEMORY_MCP_SERVER_NAME]: Object.freeze({
      command: bin.command,
      args: Object.freeze([...bin.args, contextFile]),
    }),
  });
}

export async function withHostToolsetContext(
  this: TaskRunner,
  resolved: Extract<ResolvedMcpServers, { ok: true }>,
  taskId: string,
  agentRef: AgentRef,
  scratch: ExecutionScratch,
  prepared: boolean,
): Promise<Readonly<Record<string, McpServerConfig>>> {
  // A re-offer of the same taskId must not leave the previous attempt's
  // nonces mintable: the old child is gone, so its tokens are authority
  // nobody holds any more.
  this['deleteHostToolsetContexts'](taskId);
  const { servers, toolsetIdByServer, taskContextServers } = resolved;
  // A declared server still gets a path when the device cannot serve the
  // lane. It names no file so requestTaskAssertion refuses explicitly.
  const available = this['deps'].hostTaskContextAvailable?.() === true;
  const frozenAgentRef = Object.freeze({ ...agentRef });
  const tokens = new Set<string>();
  const tokenByServer = new Map<string, string>();
  for (const serverName of available ? taskContextServers : []) {
    const contextToken = freshHostToolsetContextToken();
    this['hostToolsetContextByToken'].set(contextToken, {
      taskId,
      agentRef: frozenAgentRef,
      toolsetId: toolsetIdByServer.get(serverName)!,
      serverName,
      state: 'active',
    });
    tokens.add(contextToken);
    tokenByServer.set(serverName, contextToken);
  }
  // Every nonce is registered before the first write, so a cancel landing
  // during one revokes them all.
  if (tokens.size > 0) this['hostToolsetContextTokensByTask'].set(taskId, tokens);
  const injected: Record<string, McpServerConfig> = {};
  for (const [serverName, server] of Object.entries(servers)) {
    if (!taskContextServers.has(serverName) || isMcpHttpServerConfig(server)) {
      injected[serverName] = server;
      continue;
    }
    // Random, not the server name: names that differ only in case would share
    // one file on a case-insensitive filesystem.
    const contextFile = mcpContextFile(scratch, `host-toolset-${randomUUID()}`);
    const contextToken = tokenByServer.get(serverName);
    if (contextToken !== undefined) {
      await writeMcpContextFile(contextFile, {
        storeDir: this['deps'].storeDir, productId: this['deps'].productId, contextToken,
      });
    }
    injected[serverName] = Object.freeze({
      ...server,
      args: Object.freeze([...(server.args ?? []), contextFile]),
      // The prepared host recovers configured argv from the sealed launch entry.
      ...(prepared ? { taskContext: true as const } : {}),
    });
  }
  return Object.freeze(injected);
}

export type ResolvedMcpServers =
  | {
      ok: true;
      servers: Readonly<Record<string, McpServerConfig>>;
      connections: ReadonlyMap<string, McpToolsetConnection>;
      toolsetIdByServer: ReadonlyMap<string, string>;
      taskContextServers: ReadonlySet<string>;
      definitionRevisions: Readonly<Record<string, string>>;
      mcpToolApprovals?: Readonly<Record<string, readonly string[]>>;
    }
  | { ok: false; reason: string };

export function resolveMcpServers(
  requiredToolsets: readonly string[],
  snapshot: ReturnType<NonNullable<TaskRunnerDeps['getMcpToolsetSnapshot']>> | undefined,
): ResolvedMcpServers {
  if (snapshot === undefined || snapshot.toolsets.size === 0) {
    return { ok: false, reason: 'offer requires MCP toolsets, but this device has no local mcpToolsets registry' };
  }
  const servers = Object.create(null) as Record<string, McpServerConfig>;
  const toolsetIdByServer = new Map<string, string>();
  const connections = new Map<string, McpToolsetConnection>();
  const taskContextServers = new Set<string>();
  const definitions: Record<string, string> = Object.create(null);
  const approvals: Record<string, readonly string[]> = Object.create(null);
  // Each toolset's declared names, checked as a prefix: the shared rule then
  // refuses at the same toolset this loop used to reach the duplicate at.
  const declaredServerNames: string[][] = [];
  for (const toolsetId of requiredToolsets) {
    const toolset = snapshot.toolsets.get(toolsetId);
    if (!toolset) {
      return { ok: false, reason: `required MCP toolset "${toolsetId}" is not configured on this device` };
    }
    const revision = snapshot.definitionRevisions.get(toolsetId);
    if (revision !== undefined) definitions[toolsetId] = revision;
    declaredServerNames.push(Object.keys(toolset.mcpServers));
    const collidingServerName = collidingMcpToolsetServerName(declaredServerNames);
    if (collidingServerName !== undefined) {
      return {
        ok: false,
        reason: `required MCP toolsets collide on server name "${collidingServerName}"; refusing ambiguous projection`,
      };
    }
    for (const [serverName, server] of Object.entries(toolset.mcpServers)) {
      if ('connectionId' in server) {
        const connection = lookupMcpConnection(snapshot.resolveMcpConnection, toolsetId, serverName, server.connectionId);
        if (!connection) {
          return { ok: false, reason: `required MCP toolset "${toolsetId}" has an unavailable Host connection` };
        }
        connections.set(serverName, connection);
        toolsetIdByServer.set(serverName, toolsetId);
        continue;
      }
      if (isMcpHttpServerConfig(server)) {
        servers[serverName] = Object.freeze({
          type: 'http' as const,
          url: server.url,
          ...(server.headers ? { headers: Object.freeze({ ...server.headers }) } : {}),
        });
      } else {
        const env = 'env' in server && server.env !== undefined ? Object.freeze({ ...server.env }) : undefined;
        servers[serverName] = Object.freeze({
          command: server.command,
          ...(server.args ? { args: Object.freeze([...server.args]) } : {}),
          ...(env ? { env } : {}),
        });
      }
      if (server.approveTools?.length) approvals[serverName] = Object.freeze([...server.approveTools]);
      toolsetIdByServer.set(serverName, toolsetId);
      if (!isMcpHttpServerConfig(server) && server.taskContext === true) taskContextServers.add(serverName);
    }
  }
  if (toolsetIdByServer.size === 0) {
    return { ok: false, reason: 'required MCP toolsets resolved to no servers; refusing to run without tools' };
  }
  return { ok: true, connections, servers: Object.freeze(servers), toolsetIdByServer, taskContextServers,
    definitionRevisions: Object.freeze(definitions),
    ...(Object.keys(approvals).length > 0 ? { mcpToolApprovals: Object.freeze(approvals) } : {}),
  };
}

export function closeTaskMcpGateway(this: TaskRunner, taskId: string): void {
  const gateway = this['mcpGatewaysByTask'].get(taskId);
  if (gateway === undefined) return;
  this['mcpGatewaysByTask'].delete(taskId);
  void gateway.close().catch(() => {});
}

/**
 * Contract §8.2(1) / I12: the daemon's SECOND fail-closed layer — stop
 * signing for this task, now.
 *
 * Called synchronously, before any `await`, from every point at which this
 * device learns the task's authority is over: an accepted cancel, any
 * semantic terminal, and shutdown. Entries are kept (not deleted) so the
 * refusal stays the precise `context_revoked` until the task's resources are
 * actually cleaned up.
 *
 * The honest limit, which belongs here as much as in the contract: the
 * AUTHORITATIVE revocation point is the host's own cancel/End commit. This
 * stops the daemon minting promptly; it does not recall an assertion already
 * in a caller's hands, and the host's admission check remains the layer that
 * refuses one.
 */
export function revokeHostToolsetContexts(this: TaskRunner, taskId: string): void {
  this['closeTaskMcpGateway'](taskId);
  const tokens = this['hostToolsetContextTokensByTask'].get(taskId);
  if (tokens === undefined) return;
  for (const token of tokens) {
    const entry = this['hostToolsetContextByToken'].get(token);
    if (entry !== undefined) entry.state = 'revoked';
  }
}

/** Shutdown (contract §8.2(1)): no task on this device keeps a mintable context across it. */
export function revokeAllHostToolsetContexts(this: TaskRunner): void {
  for (const gateway of this['mcpGatewaysByTask'].values()) void gateway.close().catch(() => {});
  this['mcpGatewaysByTask'].clear();
  for (const entry of this['hostToolsetContextByToken'].values()) entry.state = 'revoked';
}

/** Task resource cleanup: drop the entries entirely, after which the refusal is `context_token_invalid`. */
export function deleteHostToolsetContexts(this: TaskRunner, taskId: string): void {
  this['closeTaskMcpGateway'](taskId);
  const tokens = this['hostToolsetContextTokensByTask'].get(taskId);
  if (tokens === undefined) return;
  for (const token of tokens) this['hostToolsetContextByToken'].delete(token);
  this['hostToolsetContextTokensByTask'].delete(taskId);
}

/**
 * The daemon's only view of the nonce registry (contract §8.2(1)).
 *
 * Returns the three claims the task envelope binds, or a refusal status —
 * never the entry itself, and never the token back. The caller (the
 * `task_assertion.issue` handler) may not add to, narrow, or substitute any
 * of these values: they ARE the assertion's task/Agent/toolset identity.
 */
export function hostToolsetContext(this: TaskRunner, contextToken: string): HostToolsetContextLookup {
  const entry = this['hostToolsetContextByToken'].get(contextToken);
  if (entry === undefined) return { status: 'unknown' };
  if (entry.state !== 'active') return { status: 'revoked' };
  return { status: 'active', taskId: entry.taskId, agentRef: entry.agentRef, toolsetId: entry.toolsetId };
}
