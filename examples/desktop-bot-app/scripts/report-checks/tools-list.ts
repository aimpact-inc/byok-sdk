/**
 * The `tools/list` bytes of the widget toolset (ADR-056 D14.4), measured the way an engine receives them: the widget
 * MCP server's own `tools/list` response line, after `initialize`, from a probe child with no task context (the
 * daemon's admission probe and Claude's and Codex's own listing see the same answer). Each engine then re-encodes the
 * tools for its model API, so these are the bytes on the MCP wire, not the bytes of a model request.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { WidgetServerCommand } from '../../src/host/widgets/protocol.ts';

export interface ToolBytes {
  readonly name: string;
  /** The tool's whole entry in the response: name, description and inputSchema. */
  readonly toolBytes: number;
  readonly inputSchemaBytes: number;
  readonly descriptionBytes: number;
}

export interface ToolsListMeasurement {
  /** UTF-8 bytes of the JSON-RPC response line, without its newline. */
  readonly responseBytes: number;
  readonly tools: readonly ToolBytes[];
}

/**
 * The budget of each tool's entry: 1.1 times its initial measurement, rounded up, the rule the repository uses for
 * API surface budgets (`api-surface/entries.json`, ADR-056 D2). A schema change that grows an entry past it must
 * update this number, the test and `docs/researches/2026-12-04-d13-real-model-checks.md` together.
 */
export const TOOL_ENTRY_BUDGET_BYTES: Readonly<Record<string, number>> = {
  render_widget: 23_000,
  compose_report: 8_800,
  patch_report: 10_200,
  read_report: 520,
};

const bytes = (value: unknown) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');

/**
 * Starts the widget MCP server as a probe (Host URL only, no context path), sends `initialize` and `tools/list`, and
 * measures the raw response line. Throws unless re-serializing the parsed line gives the same text, which makes every
 * per-tool number an exact slice of what the server sent.
 */
export async function measureToolsList(server: WidgetServerCommand, signal = AbortSignal.timeout(30_000)): Promise<ToolsListMeasurement> {
  const child = spawn(server.command, [...server.args, 'http://127.0.0.1:9'], { stdio: ['pipe', 'pipe', 'pipe'], signal });
  child.on('error', () => undefined);
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  try {
    const lines = createInterface({ input: child.stdout });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'report-checks', version: '1' } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    for await (const line of lines) {
      const reply = JSON.parse(line) as { id?: number; result?: { tools?: { name: string; description?: string; inputSchema: unknown }[] }; error?: unknown };
      if (reply.id !== 2) continue;
      if (reply.result?.tools === undefined) throw new Error(`tools/list failed: ${JSON.stringify(reply.error)}`);
      if (JSON.stringify(reply) !== line) throw new Error('The tools/list line is not compact JSON; per-tool bytes would not be exact');
      return {
        responseBytes: bytes(line),
        tools: reply.result.tools.map(tool => ({
          name: tool.name, toolBytes: bytes(tool), inputSchemaBytes: bytes(tool.inputSchema), descriptionBytes: bytes(tool.description ?? ''),
        })),
      };
    }
    throw new Error(`The widget MCP server closed before tools/list: ${stderr}`);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 2_000))]);
    child.kill();
  }
}
