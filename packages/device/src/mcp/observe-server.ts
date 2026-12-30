import { type McpServerSpec } from '@byok-sdk/runtime';
import {
  MCP_DEFAULT_REQUEST_TIMEOUT_MS,
  MCP_OBSERVATION_MAX_STDOUT_BYTES,
  McpStdioClient,
  type McpStdioClientOptions,
  McpTransportError,
} from '@byok-sdk/runtime/internal';
import { type McpServerObservation } from '@byok-sdk/runtime';
import { parseMcpToolDescriptors } from '@byok-sdk/runtime/internal';

export interface ObserveMcpServerOptions extends Omit<McpStdioClientOptions, 'maxStdoutBytes'> {
  /** Total initialize + tools/list budget, including every page; cleanup is awaited separately. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function describeMcpServer(
  serverName: string,
  client: McpStdioClient,
  tools: readonly unknown[],
  label: string,
): McpServerObservation {
  const descriptors = parseMcpToolDescriptors(label, tools);
  return Object.freeze({
    serverName,
    serverInfo: client.serverInfo(),
    protocolVersion: client.protocolVersion(),
    tools: descriptors,
  });
}

/**
 * Start the exact configured stdio server, complete `initialize` +
 * `tools/list`, and return everything it said about itself.
 *
 * No `tools/call` is ever sent, so an authenticated task binding stays unused
 * until the real runtime invokes it. The child is always gone before this
 * resolves — the observation proves the server can start and enumerate its
 * tools; whoever runs it spawns their own copy.
 */
export async function observeMcpServer(
  serverName: string,
  server: McpServerSpec,
  options: ObserveMcpServerOptions,
): Promise<McpServerObservation> {
  const label = options.label ?? `MCP server "${serverName}"`;
  const timeoutMs = options.timeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError(`${label} observation timeout must be between 0 and 2147483647ms`);
  }
  const client = new McpStdioClient(server, {
    ...options,
    label,
    maxStdoutBytes: MCP_OBSERVATION_MAX_STDOUT_BYTES,
  });
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const signal = options.signal === undefined
    ? controller.signal
    : AbortSignal.any([options.signal, controller.signal]);
  const expire = (): void => controller.abort(new McpTransportError(`${label} observation timed out after ${timeoutMs}ms`));
  const checkDeadline = (): void => {
    // Preserve an earlier caller cancellation instead of replacing its reason.
    signal.throwIfAborted();
    if (performance.now() >= deadline) expire();
    signal.throwIfAborted();
  };
  const timer = setTimeout(expire, timeoutMs);
  try {
    checkDeadline();
    await client.connect(signal, deadline);
    checkDeadline();
    const tools = await client.listTools(signal);
    checkDeadline();
    const observation = describeMcpServer(serverName, client, tools, label);
    checkDeadline();
    return observation;
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}
