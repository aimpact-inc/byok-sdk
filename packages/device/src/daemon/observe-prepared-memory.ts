import { MCP_OBSERVATION_MAX_STDOUT_BYTES, McpStdioClient } from '@byok-sdk/runtime/internal';
import { validatePreparedAgentMemoryObservation } from '@byok-sdk/runtime/internal';
import type { PreparedAgentMemoryState } from '@byok-sdk/runtime';
import type { PreparedAgentMemoryHelper } from '@byok-sdk/runtime/internal';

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
