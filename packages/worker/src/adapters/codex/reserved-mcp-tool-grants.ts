import { isReservedMcpServerName } from '@byok-sdk/runtime';
import { SDK_RESERVED_MCP_TOOL_NAMES } from '@byok-sdk/runtime/internal';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { compareRuntimeSemver } from '@byok-sdk/runtime/internal';
import { codexVersionToken } from './codex-version.js';

type JsonRecord = Record<string, unknown>;

// OpenAI Codex #5367 first shipped enabled_tools in 0.48.0.
export const CODEX_MCP_TOOL_ALLOWLIST_MINIMUM = '0.48.0';
export const CODEX_MCP_TOOL_ALLOWLIST_REFUSAL = `codex_mcp_tool_allowlist_unsupported: task MCP tools require Codex CLI ${CODEX_MCP_TOOL_ALLOWLIST_MINIMUM} or later`;

/** Codex ends an MCP call after 300 s; an owner approval alone may take the default 600 s. */
const MEDIATED_TOOL_TIMEOUT_SEC = 900;

export function supportsCodexMcpToolAllowlist(version: string | undefined): boolean {
  if (version === undefined) return false;
  const order = compareRuntimeSemver(codexVersionToken(version), CODEX_MCP_TOOL_ALLOWLIST_MINIMUM);
  return order !== null && order >= 0;
}

/** Fixed helper authority and the attempt's local Host declaration are disjoint server namespaces. */
export function withCodexMcpToolGrants(
  params: JsonRecord,
  taskServers: readonly string[],
  hostApprovals: Readonly<Record<string, readonly string[]>> = {},
  mediatedMcpServers?: ReadonlySet<string>,
): JsonRecord {
  const helpers = Object.entries(SDK_RESERVED_MCP_TOOL_NAMES).filter(([name]) => taskServers.includes(name));
  const hosts = Object.entries(hostApprovals);
  for (const [name] of hosts) {
    if (isReservedMcpServerName(name) || !taskServers.includes(name)) {
      throw new RuntimeExecutionFailure({
        phase: 'start', retry: 'non-retryable',
        reason: `codex Host MCP approval must name an injected non-reserved server: ${name}`,
      });
    }
  }
  if (taskServers.length === 0) return params;
  const grants = new Map([...helpers, ...hosts]);
  // OAR produces these tables from the injected server definitions.
  const config = params.config as { mcp_servers?: Record<string, JsonRecord> } | undefined;
  const servers = { ...config?.mcp_servers };
  for (const name of taskServers) {
    const tools = grants.get(name) ?? [];
    const server = Object.hasOwn(servers, name) ? servers[name] : undefined;
    if (server === undefined) {
      throw new RuntimeExecutionFailure({
        phase: 'start', retry: 'non-retryable',
        reason: `codex thread config omitted injected MCP server: ${name}`,
      });
    }
    // The gateway lists and authorizes every tool of these servers, also of one without a grant, so Codex must neither
    // judge a call itself nor end it while the owner still can answer.
    if (mediatedMcpServers?.has(name)) {
      servers[name] = { ...server, default_tools_approval_mode: 'approve', tool_timeout_sec: MEDIATED_TOOL_TIMEOUT_SEC };
      continue;
    }
    const configuredTools = server.tools as Record<string, JsonRecord> | undefined;
    servers[name] = {
      ...server,
      enabled_tools: [...tools],
      ...(tools.length === 0 ? {} : { tools: {
        ...configuredTools,
        ...Object.fromEntries(tools.map(tool => [tool, { ...configuredTools?.[tool], approval_mode: 'approve' }])),
      } }),
    };
  }
  return { ...params, config: { ...config, mcp_servers: servers } };
}
