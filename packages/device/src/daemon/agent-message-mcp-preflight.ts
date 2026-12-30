import type { McpStdioServerConfig } from '@byok-sdk/runtime';
import {
  AGENT_MESSAGE_MCP_SERVER_NAME,
  AGENT_MESSAGE_TOOL_NAME,
  AGENT_RESULT_MCP_SERVER_NAME,
  AGENT_RESULT_TOOL_NAME,
} from '@byok-sdk/runtime/internal';
import { probeMcpServerTools } from './mcp-tools-probe.js';

export const AGENT_MESSAGE_MCP_PREFLIGHT_TIMEOUT_MS = 10_000;
export const AGENT_RESULT_MCP_PREFLIGHT_TIMEOUT_MS = 10_000;

async function preflightReservedMcpTool(
  serverName: string,
  expectedTool: string,
  label: string,
  server: Readonly<McpStdioServerConfig>,
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<void> {
  const tools = await probeMcpServerTools(serverName, server, { label, timeoutMs, env });
  if (!tools.includes(expectedTool)) throw new Error(`${label} tools/list omitted ${expectedTool}`);
}

/** Prove the configured message helper starts and exposes `send_agent_message`. */
export function preflightAgentMessageMcp(
  server: Readonly<McpStdioServerConfig>,
  env: Readonly<Record<string, string>>,
  timeoutMs = AGENT_MESSAGE_MCP_PREFLIGHT_TIMEOUT_MS,
): Promise<void> {
  return preflightReservedMcpTool(AGENT_MESSAGE_MCP_SERVER_NAME, AGENT_MESSAGE_TOOL_NAME, 'helper', server, env, timeoutMs);
}

/** Prove the configured result helper starts and exposes `submit_result`. */
export function preflightAgentResultMcp(
  server: Readonly<McpStdioServerConfig>,
  env: Readonly<Record<string, string>>,
  timeoutMs = AGENT_RESULT_MCP_PREFLIGHT_TIMEOUT_MS,
): Promise<void> {
  return preflightReservedMcpTool(AGENT_RESULT_MCP_SERVER_NAME, AGENT_RESULT_TOOL_NAME, 'result helper', server, env, timeoutMs);
}
