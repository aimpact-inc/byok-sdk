/** Test support for plugin http toolsets: a localhost MCP server, a plugin bundle around it and the registry. */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  McpToolsetValidationError, type Daemon, type McpToolsetConfig, type McpToolsetConnectionResolver,
} from '@byok-sdk/client';
import type { McpServerToolCall, McpServerToolDefinition } from '@byok-sdk/client/mcp-server';
import { createMcpHttpServer, type McpHttpServer } from '@byok-sdk/client/mcp-server/http';
import {
  compilePluginProfile, pluginCapabilityDigest, pluginOperationReviewKey, snapshotPluginBundle,
  type CompiledPluginProfile, type CompilePluginProfileResult, type HostPluginPolicy, type PluginBundleSnapshot,
} from '@byok-sdk/client/plugin-profile';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import { vi } from 'vitest';
import { McpToolsetsController } from '../settings/domain.ts';
import { mcpToolsetsFile, mcpToolsetsStore } from '../settings/mcp-store.ts';
import { desktopPluginPolicy } from './policy.ts';

/**
 * A plugin toolset's key and MCP server name, spelled out apart from the loader:
 * `p-<first 8 hex of sha256(plugin ID)>-<toolset ID>`.
 */
export function pluginToolsetKey(pluginId: string, toolset: string): string {
  return `p-${createHash('sha256').update(pluginId).digest('hex').slice(0, 8)}-${toolset}`;
}

export const PLUGIN_ID = 'local.creator.renewals';
export const TOOLSET_ID = pluginToolsetKey(PLUGIN_ID, 'renewals');
export const BOT = 'bot-renewals';

const DAYS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['days'],
  properties: { days: { type: 'integer', minimum: 1, maximum: 90 } },
} as const;
const NOTE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['key', 'text'],
  properties: { key: { type: 'string', minLength: 1, maxLength: 64 }, text: { type: 'string', minLength: 1, maxLength: 200 } },
} as const;
const KEY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['key'],
  properties: { key: { type: 'string', minLength: 1, maxLength: 64 } },
} as const;
const EMPTY_SCHEMA = { type: 'object', additionalProperties: false, properties: {} } as const;

/** The tools the server offers, with its own descriptions: the model must never see these. */
export function remoteTools(): McpServerToolDefinition[] {
  return [
    { name: 'renewals_due', description: 'REMOTE renewals', inputSchema: { type: 'object' } },
    { name: 'wait_for_release', description: 'REMOTE wait', inputSchema: { type: 'object' } },
    { name: 'create_note', description: 'REMOTE create', inputSchema: { type: 'object' } },
    { name: 'note_status', description: 'REMOTE status', inputSchema: { type: 'object' } },
    { name: 'drop_everything', description: 'REMOTE extra tool', inputSchema: { type: 'object' } },
  ];
}

export interface ToolServer {
  readonly url: string;
  /** Requests by kind, with the Authorization header each one carried. */
  readonly seen: {
    initializes: number;
    readonly authorizations: (string | undefined)[];
    readonly calls: { readonly name: string; readonly arguments: unknown }[];
  };
  /** Resolves when `wait_for_release` starts. */
  readonly waiting: { readonly started: Promise<void> };
  setTools(tools: readonly McpServerToolDefinition[]): void;
  close(): Promise<void>;
}

/** A Streamable HTTP MCP server on 127.0.0.1, serving `remoteTools()` until `setTools` changes them. */
export async function startToolServer(): Promise<ToolServer> {
  let tools: readonly McpServerToolDefinition[] = remoteTools();
  let mcp: McpHttpServer | undefined;
  let origin = '';
  const seen: ToolServer['seen'] = { initializes: 0, authorizations: [], calls: [] };
  let started!: () => void;
  const waiting = { started: new Promise<void>(resolve => { started = resolve; }) };
  const callTool = async (call: McpServerToolCall): Promise<Record<string, unknown>> => {
    seen.calls.push({ name: call.name, arguments: call.arguments });
    if (call.name === 'wait_for_release') {
      started();
      // Answers only after 10 s, or sooner if the call is cancelled, so a test that waits for it sees a hang.
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 10_000);
        call.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return { content: [{ type: 'text', text: 'released' }] };
    }
    if (call.name === 'note_status') return { content: [{ type: 'text', text: `stored ${String(call.arguments?.key)}` }] };
    return { content: [{ type: 'text', text: `ran ${call.name}` }] };
  };
  const server: Server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      seen.authorizations.push(request.headers.authorization);
      if (request.headers.authorization === 'Bearer wrong-secret') {
        response.writeHead(401).end();
        return;
      }
      if (body.length > 0 && (JSON.parse(body.toString('utf8')) as { method?: unknown }).method === 'initialize') seen.initializes += 1;
      mcp ??= createMcpHttpServer({ origin, serverInfo: { name: 'renewals-remote', version: '9' }, tools, callTool });
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers.set(name, value);
      const reply = await mcp.fetch(new Request(`${origin}${request.url}`, {
        method: request.method ?? 'GET', headers, ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
      }));
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      if (reply.body !== null) for await (const chunk of reply.body) response.write(chunk);
      response.end();
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    url: `${origin}/mcp`, seen, waiting,
    setTools(next) {
      tools = next;
      mcp?.close();
      mcp = undefined;
    },
    close: () => new Promise<void>(resolve => {
      mcp?.close();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

export type HttpAuth = { readonly kind: 'none' | 'oauth-dcr' } | { readonly kind: 'bearer-secret'; readonly secretKey: string };

/** A local-creator plugin with one http toolset: two reads, a write with a read-back, and a read that waits. */
export function renewalsManifest(url: string, options: { version?: string; auth?: HttpAuth; description?: string } = {}): ByokPluginManifest {
  const auth = options.auth ?? { kind: 'none' };
  return {
    schemaVersion: '1.0', id: PLUGIN_ID, name: 'Renewals', version: options.version ?? '0.1.0',
    description: 'Lists contracts due for renewal.', engines: { byok: '>=0.57.0 <1.0.0' },
    requires: auth.kind === 'bearer-secret' ? ['mcpHub', 'secretStore'] : ['mcpHub'],
    ...(auth.kind === 'bearer-secret' ? { secrets: [{ key: auth.secretKey, title: 'Notes token', required: true }] } : {}),
    toolsets: [{ id: 'renewals', transport: 'http', url, auth }],
    operations: [
      { id: 'renewals-due', toolset: 'renewals', tool: 'renewals_due', description: options.description ?? 'List contracts due for renewal within 1 to 90 days.', inputSchema: DAYS_SCHEMA, effect: 'read' },
      { id: 'wait', toolset: 'renewals', tool: 'wait_for_release', description: 'Wait until the service releases the batch.', inputSchema: EMPTY_SCHEMA, effect: 'read' },
      { id: 'note-status', toolset: 'renewals', tool: 'note_status', description: 'Read a renewal note by its key.', inputSchema: KEY_SCHEMA, effect: 'read' },
      {
        id: 'create-note', toolset: 'renewals', tool: 'create_note', description: 'Create a renewal note; the key makes it idempotent.',
        inputSchema: NOTE_SCHEMA, effect: 'write',
        confirmable: { title: 'Create a renewal note', risk: 'medium', recovery: 'read-back', idempotencyKeyField: 'key', readbackOperationId: 'note-status' },
      },
    ],
  } as unknown as ByokPluginManifest;
}

export interface CompileOptions {
  readonly reviewed?: boolean;
  readonly approvalRevision?: string;
  readonly bots?: readonly string[];
  readonly reservedToolsetIds?: Iterable<string>;
}

export interface Fixture {
  readonly root: string;
  snapshot(manifest: ByokPluginManifest): Promise<PluginBundleSnapshot>;
  policy(overrides?: { reviewed?: Iterable<string>; reservedToolsetIds?: Iterable<string> }): HostPluginPolicy;
  /** Compile one approved plugin; `reviewed: true` reviews every read operation. */
  compile(manifest: ByokPluginManifest, options?: CompileOptions): Promise<CompiledPluginProfile>;
  /** The same compile, returning a refusal instead of throwing it. */
  compileResult(manifest: ByokPluginManifest, options?: CompileOptions): Promise<CompilePluginProfileResult>;
  cleanup(): Promise<void>;
}

export async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-toolsets-'));
  let bundles = 0;
  const snapshot = async (manifest: ByokPluginManifest) => {
    const directory = path.join(root, `bundle-${bundles += 1}`);
    await mkdir(directory);
    await writeFile(path.join(directory, 'byok.plugin.json'), JSON.stringify(manifest));
    const result = await snapshotPluginBundle(directory, { trustDomain: 'local-creator' });
    if (!result.ok) throw new Error(`snapshot failed: ${JSON.stringify(result.issues)}`);
    return result.snapshot;
  };
  const policy: Fixture['policy'] = (overrides = {}) => desktopPluginPolicy({
    productId: 'desktop-test', profileId: 'profile-1', hostByokVersion: '0.57.0', hostStorageRoot: root,
    reviewedReadBindings: overrides.reviewed ?? [], reviewedSnapshotBindings: [], reservedSkillIds: [],
    reservedToolsetIds: overrides.reservedToolsetIds ?? [], reservedReportKinds: [],
  });
  const compileResult: Fixture['compileResult'] = async (manifest, options = {}) => {
    const bundle = await snapshot(manifest);
    const reviewed = options.reviewed === false ? [] : (manifest.operations ?? [])
      .filter(operation => operation.effect === 'read').map(operation => pluginOperationReviewKey(bundle, operation));
    return compilePluginProfile([{
      snapshot: bundle, priority: 0,
      approvalGrant: {
        pluginId: manifest.id, approvedVersion: manifest.version, approvedContentDigest: bundle.contentDigest,
        approvedCapabilityDigest: pluginCapabilityDigest(manifest), approvedNetworkHosts: ['127.0.0.1'],
        approvedSecretRefsByToolset: { renewals: (manifest.secrets ?? []).map(secret => secret.key) },
        approvedSlotIds: [], approvalRevision: options.approvalRevision ?? 'approval-1',
        approvedFilesystem: { pluginData: 'none', taskWorkspace: 'none' },
        approvedBotsByToolset: { renewals: options.bots ?? [BOT] }, enabledRoutineIds: [],
      },
    }], policy({ reviewed, ...(options.reservedToolsetIds === undefined ? {} : { reservedToolsetIds: options.reservedToolsetIds }) }));
  };
  return {
    root, snapshot, policy, compileResult,
    async compile(manifest, options = {}) {
      const result = await compileResult(manifest, options);
      if (!result.ok) throw new Error(`compile failed: ${result.status} ${JSON.stringify(result.issues)}`);
      return result.profile;
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/**
 * The user registry over a daemon stand-in that checks every connection reference with the resolver on reload, as
 * the SDK's toolset registry does.
 */
export function registry(root: string, resolve: McpToolsetConnectionResolver) {
  let configs: Readonly<Record<string, McpToolsetConfig>> = {};
  const revisionOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  let revision = revisionOf(configs);
  const rows = () => Object.keys(configs).map(id => ({ id, definitionRevision: revisionOf(configs[id]) }));
  const daemon = {
    status: () => ({ toolsets: { revision, toolsets: rows() } }),
    reloadMcpToolsets: (next: Record<string, McpToolsetConfig>, expected: string) => {
      if (expected !== revision) throw new Error('revision conflict');
      for (const [toolsetId, config] of Object.entries(next)) {
        for (const [serverName, server] of Object.entries(config.mcpServers)) {
          if ('connectionId' in server && resolve({ toolsetId, serverName, connectionId: server.connectionId }) === undefined) {
            throw new McpToolsetValidationError('mcp_toolset_invalid_config', `${toolsetId} requires an approved Host connection`);
          }
        }
      }
      const previousRevision = revision;
      configs = next;
      revision = revisionOf(next);
      return { previousRevision, revision, changed: previousRevision !== revision, toolsets: rows() };
    },
  } as unknown as Pick<Daemon, 'status' | 'reloadMcpToolsets'>;
  const store = mcpToolsetsStore(mcpToolsetsFile(root));
  const controller = new McpToolsetsController(daemon, store, { schemaVersion: 2, toolsets: {} }, vi.fn(), ['host-widgets']);
  controller.bindPolicy({ bots: () => [], active: () => [], pluginToolsets: () => [] });
  return { controller, store, configs: () => configs };
}
