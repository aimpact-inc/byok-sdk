import type { CallToolResult, Tool } from '@modelcontextprotocol/client';
import {
  McpAuthorityError,
  McpStdioClient,
  type McpServerSpec,
  type McpStdioClientOptions,
} from './client.js';
import { diffMcpObservation, type McpServerObservation } from './observation.js';

const MCP_TOOL_CALL_TIMEOUT_MS = 120_000;

interface ServerConnection {
  readonly client: McpStdioClient;
  readonly ready: Promise<void>;
}

interface ServerLaunch extends McpStdioClientOptions {
  readonly spec: McpServerSpec;
  readonly frozen?: McpServerObservation;
}

type DescribeServer = (name: string, client: McpStdioClient, tools: readonly Tool[]) => McpServerObservation;

/** Task-scoped lazy connections, each checked against the tools the task was admitted with. */
export class McpServerPool {
  private readonly connections = new Map<string, ServerConnection>();
  private readonly children = new Set<McpStdioClient>();
  private closed = false;

  constructor(
    private readonly launch: (name: string) => ServerLaunch,
    private readonly describe: DescribeServer,
  ) {}

  private async open(name: string, client: McpStdioClient, launch: ServerLaunch): Promise<void> {
    await client.connect();
    const observed = this.describe(name, client, await client.listTools());
    if (launch.frozen === undefined) return;
    const drifts = diffMcpObservation(launch.frozen, observed);
    if (drifts.length > 0) {
      throw new McpAuthorityError(
        `MCP toolset server "${name}" no longer matches the tools this task was admitted with: `
        + drifts.map((drift) => `${drift.reason} (${drift.detail})`).join('; '),
      );
    }
  }

  private connection(name: string): ServerConnection {
    if (this.closed) throw new McpAuthorityError('the MCP toolset connections for this task are closed');
    const existing = this.connections.get(name);
    if (existing !== undefined) return existing;
    const launch = this.launch(name);
    const client = new McpStdioClient(launch.spec, launch);
    this.children.add(client);
    const connection: ServerConnection = {
      client,
      ready: this.open(name, client, launch).catch(async (error: unknown) => {
        await client.close().finally(() => {
          this.connections.delete(name);
          this.children.delete(client);
        });
        throw error;
      }),
    };
    this.connections.set(name, connection);
    return connection;
  }

  async listTools(name: string): Promise<readonly Tool[]> {
    const connection = this.connection(name);
    await connection.ready;
    return connection.client.listTools();
  }

  async call(
    server: string, tool: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const connection = this.connection(server);
    await connection.ready;
    return connection.client.callTool(tool, args, { signal, timeoutMs: MCP_TOOL_CALL_TIMEOUT_MS });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connections.clear();
    await Promise.all([...this.children].map((client) => client.close()));
    this.children.clear();
  }
}
