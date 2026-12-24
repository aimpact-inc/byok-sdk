import { McpStdioClient, MCP_OBSERVATION_MAX_STDOUT_BYTES } from '../mcp/client.js';
import { validatePreparedAgentMemoryObservation } from '../agent-memory/prepared-capability.js';
import type { PreparedAgentMemoryHelper, PreparedAgentMemoryState } from '../agent-memory/prepared-agent-memory.js';

/** Spawn the task-free descriptor helper and read its tools/list answer. */
export async function observePreparedMemory(
  describe: PreparedAgentMemoryHelper,
  env: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<PreparedAgentMemoryState> {
  const client = new McpStdioClient({ command: describe.command, args: [...describe.args] }, {
    env, maxStdoutBytes: MCP_OBSERVATION_MAX_STDOUT_BYTES, timeoutMs: 10_000,
  });
  try {
    await client.connect(signal);
    const observation = validatePreparedAgentMemoryObservation({
      serverInfo: client.serverInfo(), protocolVersion: client.protocolVersion(), tools: await client.listTools(signal),
    });
    return Object.freeze({ observation });
  } finally { await client.close(); }
}
