/**
 * Settings › MCP refuses external-effect servers (ADR-058 D1, D3, D4). Browser (`agent-browser`) and desktop
 * (`cua-driver`) control are provided by the Host's isolated effects runner with per-tool authorization and per-Bot
 * browser isolation, so the Host does not admit `agent-browser`, `cua-driver`, legacy `agent-desktop`, or its own
 * effects proxies run outside the Host as a user-configured MCP toolset. Before it admits a toolset, the Host starts
 * each server once, sends an MCP `initialize`, and reads the name the server reports in `serverInfo`.
 *
 * The check catches a misconfiguration. It does not catch a server wrapped to report another name.
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { McpToolsetConfig } from '@byok-sdk/runtime';
import { BROWSER_TOOLSET_ID, DESKTOP_TOOLSET_ID } from '../../effects/protocol.ts';
import { isRecord } from './mcp-store.ts';
import type { ExternalEffectRefusalCode, McpToolsetsFile } from './types.ts';

/**
 * The `serverInfo.name` of each external-effect server refused in Settings › MCP, read from its MCP `initialize` result:
 * - agent-browser: `cli/src/mcp.rs` at vercel-labs/agent-browser v0.45.0;
 * - agent-desktop (legacy): `server_info()` in `src/mcp/mod.rs` at vercel-labs/agent-desktop v1.4.0;
 * - Cua Driver: `initialize_result()` in `libs/cua-driver/rust/crates/cua-driver-core/src/protocol.rs` at
 *   trycua/cua `cua-driver-rs-v0.73.0`;
 * - the Host's own effects proxies: `runEffectsMcpProxy` in `src/effects/runner/mcp-proxy.ts`.
 */
export const EXTERNAL_EFFECT_SERVER_NAMES = ['agent-browser', 'agent-desktop', 'cua-driver', BROWSER_TOOLSET_ID, DESKTOP_TOOLSET_ID] as const;

/** How long one server has to answer `initialize`. A server that has not answered by then is not identified. */
export const IDENTIFY_TIMEOUT_MS = 10_000;
const STDOUT_MAX_BYTES = 1024 * 1024;
const PROTOCOL_VERSION = '2025-06-18';
/** The only variables the server sees: enough for a native executable to start, nothing of the Host's own. */
const ENVIRONMENT = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP', 'LANG'] as const;

export const EXTERNAL_EFFECT_REFUSAL_CODE: ExternalEffectRefusalCode = 'mcp_toolset_external_effect_server';

export class McpToolsetExternalEffectError extends Error {
  readonly code = EXTERNAL_EFFECT_REFUSAL_CODE;
  constructor(readonly toolsetId: string, readonly serverName: string, readonly identifiedAs: string) {
    super(`MCP toolset ${JSON.stringify(toolsetId)} server ${JSON.stringify(serverName)} is ${identifiedAs}. `
      + 'Bots use browser and desktop control through the Host\'s isolated external-operations runner: turn them on or off in Settings › Browser and computer.');
    this.name = 'McpToolsetExternalEffectError';
  }
}

function environment(): Record<string, string> {
  return Object.fromEntries(ENVIRONMENT.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
}

/**
 * Start one stdio server exactly as configured, without a shell, send `initialize`, and return the `serverInfo.name`
 * it reports. Returns undefined when the server cannot be identified: it does not start, exits, answers with an error
 * or a malformed result, or does not answer within the timeout. The server is always ended before this resolves.
 */
export function identifyMcpServer(server: { readonly command: string; readonly args?: readonly string[] },
  timeoutMs = IDENTIFY_TIMEOUT_MS): Promise<string | undefined> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(server.command, [...(server.args ?? [])], {
        shell: false, env: environment(), cwd: tmpdir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
    } catch {
      resolve(undefined);
      return;
    }
    let settled = false;
    const finish = (name: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.destroy();
      child.stdout?.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve(name);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    child.once('error', () => finish(undefined));
    // `close`, not `exit`: an answer written just before the server exits is still read.
    child.once('close', () => finish(undefined));
    child.stdin?.on('error', () => finish(undefined));
    let buffered = '';
    let bytes = 0;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > STDOUT_MAX_BYTES) return finish(undefined);
      buffered += chunk;
      let newline: number;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        const answer = initializeAnswer(line);
        if (answer !== null) return finish(answer);
      }
    });
    child.stdin?.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'byok-desktop-host', version: '1' } },
    })}\n`);
  });
}

/** The reported name for the reply to request 1, undefined for a reply without one, null for any other line. */
function initializeAnswer(line: string): string | undefined | null {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof message !== 'object' || message === null || (message as { id?: unknown }).id !== 1) return null;
  const name = (message as { result?: { serverInfo?: { name?: unknown } } }).result?.serverInfo?.name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * The first server of these toolsets that identifies as an external-effect server, as a refusal. The configs may not
 * be validated yet, so only a server with an absolute command and string args is started; the SDK's own validation
 * refuses every other shape before anything runs it.
 */
export async function externalEffectRefusal(
  toolsets: Readonly<Record<string, { readonly config: McpToolsetConfig }>>,
  timeoutMs = IDENTIFY_TIMEOUT_MS,
): Promise<McpToolsetExternalEffectError | undefined> {
  const servers = Object.entries(toolsets).flatMap(([toolsetId, { config }]) =>
    Object.entries(isRecord(config) && isRecord(config.mcpServers) ? config.mcpServers : {}).flatMap(([serverName, server]) =>
      isRecord(server) && typeof server.command === 'string' && path.isAbsolute(server.command)
        && (server.args === undefined || (Array.isArray(server.args) && server.args.every(arg => typeof arg === 'string')))
        ? [{ toolsetId, serverName, server: server as { readonly command: string; readonly args?: readonly string[] } }] : []));
  const names = await Promise.all(servers.map(({ server }) => identifyMcpServer(server, timeoutMs)));
  const index = names.findIndex(name => name !== undefined && (EXTERNAL_EFFECT_SERVER_NAMES as readonly string[]).includes(name));
  if (index < 0) return undefined;
  const { toolsetId, serverName } = servers[index]!;
  return new McpToolsetExternalEffectError(toolsetId, serverName, names[index]!);
}

/** The toolsets of `next` that are new or whose config changed since `current`: only these need identifying. */
export function changedToolsets(current: McpToolsetsFile, next: McpToolsetsFile): McpToolsetsFile['toolsets'] {
  return Object.fromEntries(Object.entries(next.toolsets).filter(([id, { config }]) =>
    !isDeepStrictEqual(current.toolsets[id]?.config, config)));
}
