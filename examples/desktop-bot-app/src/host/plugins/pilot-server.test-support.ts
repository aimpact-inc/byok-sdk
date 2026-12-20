/**
 * Test infrastructure only (#3407): the pilot plugin packages under `plugins/`
 * and a loopback MCP server that serves their http toolsets from their
 * tool-level fixtures. No Host module imports this file; `pilots.test.ts`
 * keeps it that way.
 */
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { McpServerToolError, type McpServerToolDefinition } from '@byok-sdk/client/mcp-server';
import { createMcpHttpServer, type McpHttpServer } from '@byok-sdk/client/mcp-server/http';
import {
  PLUGIN_MANIFEST_FILE, PLUGIN_TOOL_FIXTURES_DIR, pluginCapabilityDigest, snapshotPluginBundle, type PluginBundleSnapshot,
  type UserPluginApprovalGrant,
} from '@byok-sdk/client/plugin-profile';
import { parsePluginManifest, type ByokPluginManifest, type PluginTrustDomain } from '@byok-sdk/protocol/plugin-manifest';

export const PILOTS_ROOT = fileURLToPath(new URL('../../../plugins/', import.meta.url));

/** Each pilot package and the trust domain it is installed from. */
export const PILOTS = Object.freeze({
  'cn-equity-research': 'official-index',
  'cn-equity-research-local': 'local-creator',
  'contract-renewals': 'local-creator',
} as const satisfies Record<string, PluginTrustDomain>);
export type PilotName = keyof typeof PILOTS;
export const PILOT_NAMES = Object.freeze(Object.keys(PILOTS) as PilotName[]);

/** Stage 1 and the Stage 3 capture of a pilot package: the repository's own, or a copy such as {@link installPilot} makes. */
export async function snapshotPilot(name: PilotName, directory = path.join(PILOTS_ROOT, name)): Promise<PluginBundleSnapshot> {
  const result = await snapshotPluginBundle(directory, { trustDomain: PILOTS[name] });
  if (!result.ok) throw new Error(`The ${name} pilot does not load: ${JSON.stringify(result.issues)}`);
  return result.snapshot;
}

export interface PilotMcpServer {
  /** `http://127.0.0.1:<ephemeral port>` */
  readonly origin: string;
  /** The MCP endpoint of one plugin http toolset. Throws for a toolset this server does not serve. */
  endpoint(pluginId: string, toolsetId: string): string;
  /** Idempotent. */
  close(): Promise<void>;
}

/**
 * Copy a pilot package to `into/<name>` with each loopback http toolset
 * pointed at `server`: a package the Host installs as it would a real one,
 * whose data comes from the fixtures. Other toolsets keep their addresses.
 */
export function installPilot(name: PilotName, into: string, server: PilotMcpServer): string {
  const target = path.join(into, name);
  cpSync(path.join(PILOTS_ROOT, name), target, { recursive: true, errorOnExist: true, force: false });
  const file = path.join(target, PLUGIN_MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
    id: string;
    toolsets?: { id: string; transport: string; url?: string }[];
  };
  for (const toolset of manifest.toolsets ?? []) {
    if (toolset.url !== undefined && ['127.0.0.1', 'localhost'].includes(new URL(toolset.url).hostname)) {
      toolset.url = server.endpoint(manifest.id, toolset.id);
    }
  }
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return target;
}

interface FixtureCase {
  readonly input: Readonly<Record<string, unknown>>;
  readonly result: Record<string, unknown>;
}

interface Endpoint {
  /** The name the server gives itself; the Host shows the model its own. */
  readonly name: string;
  readonly tools: readonly McpServerToolDefinition[];
  /** By tool name; a declared tool without a fixture file has no cases. */
  readonly cases: ReadonlyMap<string, readonly FixtureCase[]>;
  server?: McpHttpServer;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const routeOf = (pluginId: string, toolsetId: string) => `/${pluginId}/${toolsetId}/mcp`;

function manifestOf(snapshot: PluginBundleSnapshot): Readonly<ByokPluginManifest> {
  const bytes = snapshot.files.find(file => file.path === PLUGIN_MANIFEST_FILE)?.bytes;
  const parsed = parsePluginManifest(bytes === undefined ? undefined : JSON.parse(decoder.decode(bytes)), { trustDomain: snapshot.trustDomain });
  if (!parsed.ok) throw new Error(`${snapshot.pluginId} has no valid manifest: ${JSON.stringify(parsed.issues)}`);
  return parsed.manifest;
}

/** A person's approval of everything the plugin asks for, for one Bot. */
export function approvePilot(snapshot: PluginBundleSnapshot): UserPluginApprovalGrant {
  const manifest = manifestOf(snapshot);
  const toolsets = manifest.toolsets ?? [];
  return {
    pluginId: manifest.id,
    approvedVersion: manifest.version,
    approvedContentDigest: snapshot.contentDigest,
    approvedCapabilityDigest: pluginCapabilityDigest(manifest),
    approvedNetworkHosts: toolsets.flatMap(toolset => (toolset.transport === 'http'
      ? [new URL(toolset.url).hostname]
      : [...(toolset.permissions?.network?.hosts ?? [])])),
    approvedSecretRefsByToolset: Object.fromEntries(toolsets.map(toolset => [toolset.id, toolset.transport === 'http'
      ? (toolset.auth.secretKey === undefined ? [] : [toolset.auth.secretKey])
      : (toolset.credentials ?? []).map(credential => credential.secret)])),
    approvedSlotIds: (manifest.ui?.slots ?? []).map(slot => slot.id),
    approvalRevision: 'revision-1',
    approvedFilesystem: { pluginData: 'none', taskWorkspace: 'none' },
    approvedBotsByToolset: Object.fromEntries(toolsets.map(toolset => [toolset.id, ['bot-1']])),
    enabledRoutineIds: (manifest.routines ?? []).map(routine => routine.id),
  };
}

/** Compile Stage 3 checks each fixture against its operation; this only reads the cases out. */
function fixtureCases(snapshot: PluginBundleSnapshot, toolset: string, tool: string): FixtureCase[] {
  const file = `${PLUGIN_TOOL_FIXTURES_DIR}/${toolset}/${tool}.json`;
  const bytes = snapshot.files.find(entry => entry.path === file)?.bytes;
  if (bytes === undefined) return [];
  const { cases } = JSON.parse(decoder.decode(bytes)) as { cases: FixtureCase[] };
  return cases;
}

function endpointsOf(snapshots: readonly PluginBundleSnapshot[]): Map<string, Endpoint> {
  const endpoints = new Map<string, Endpoint>();
  for (const snapshot of snapshots) {
    const manifest = manifestOf(snapshot);
    for (const toolset of manifest.toolsets ?? []) {
      if (toolset.transport !== 'http') continue;
      const operations = (manifest.operations ?? []).filter(operation => operation.toolset === toolset.id);
      if (operations.length === 0) continue;
      const route = routeOf(manifest.id, toolset.id);
      if (endpoints.has(route)) throw new Error(`${manifest.id} is served twice`);
      endpoints.set(route, {
        name: `${manifest.id}/${toolset.id}`,
        // The tool list a remote server publishes; the Host projects the manifest's own definitions.
        tools: operations.map(operation => ({
          name: operation.tool, description: operation.description, inputSchema: { ...operation.inputSchema },
          ...(operation.effect === 'read' ? { annotations: { readOnlyHint: true } } : {}),
        })),
        cases: new Map(operations.map(operation => [operation.tool, fixtureCases(snapshot, toolset.id, operation.tool)])),
      });
    }
  }
  return endpoints;
}

/** Replays the case whose input equals the arguments; anything else is refused. */
function replay(endpoint: Endpoint, name: string, args: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const cases = endpoint.cases.get(name);
  if (cases === undefined) throw new McpServerToolError(-32602, `No tool is named ${name}.`);
  const match = cases.find(item => isDeepStrictEqual(item.input, args ?? {}));
  if (match === undefined) throw new McpServerToolError(-32602, 'No fixture matches this input.');
  return structuredClone(match.result);
}

/** Bridges one Node request to the endpoint's Web `fetch`. */
async function forward(server: McpHttpServer, incoming: IncomingMessage, outgoing: ServerResponse, origin: string): Promise<void> {
  const abort = new AbortController();
  outgoing.on('close', () => abort.abort());
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of [value ?? []].flat()) headers.append(name, item);
  }
  const request = new Request(new URL(incoming.url ?? '/', origin), {
    method: incoming.method ?? 'GET', headers, signal: abort.signal,
    ...(incoming.method === 'POST' ? { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>, duplex: 'half' as const } : {}),
  });
  const response = await server.fetch(request);
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) {
    outgoing.end();
    return;
  }
  const body = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>);
  outgoing.on('close', () => body.destroy());
  body.on('error', () => outgoing.destroy());
  body.pipe(outgoing);
}

/**
 * Serve every http toolset of `snapshots` at `http://127.0.0.1:<port>/<plugin
 * id>/<toolset id>/mcp`, on an ephemeral loopback port. Each declared tool
 * replays the case of `fixtures/tools/<toolset>/<tool>.json` whose input equals
 * the call's arguments, and refuses any other input with -32602.
 */
export async function startPilotMcpServer(snapshots: readonly PluginBundleSnapshot[]): Promise<PilotMcpServer> {
  const endpoints = endpointsOf(snapshots);
  let origin = '';
  const http = createServer((incoming, outgoing) => {
    const route = new URL(incoming.url ?? '/', origin).pathname;
    const server = endpoints.get(route)?.server;
    if (server === undefined) {
      outgoing.writeHead(404).end();
      return;
    }
    forward(server, incoming, outgoing, origin).catch(() => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  const address = http.address();
  if (address === null || typeof address === 'string') throw new Error('The pilot server has no TCP address');
  origin = `http://127.0.0.1:${address.port}`;
  for (const endpoint of endpoints.values()) {
    endpoint.server = createMcpHttpServer({
      origin, serverInfo: { name: endpoint.name, version: '1' }, tools: endpoint.tools,
      callTool: async call => replay(endpoint, call.name, call.arguments),
    });
  }

  let closing: Promise<void> | undefined;
  return {
    origin,
    endpoint(pluginId, toolsetId) {
      const route = routeOf(pluginId, toolsetId);
      if (!endpoints.has(route)) throw new Error(`The pilot server does not serve ${pluginId} ${toolsetId}`);
      return `${origin}${route}`;
    },
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const endpoint of endpoints.values()) endpoint.server?.close();
        http.closeAllConnections();
        http.close(error => (error === undefined ? resolve() : reject(error)));
      });
      return closing;
    },
  };
}
