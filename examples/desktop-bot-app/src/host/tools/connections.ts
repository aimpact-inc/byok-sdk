import { createHash } from 'node:crypto';
import {
  DEFAULT_GATEWAY_LIMITS,
  type McpRemoteAuthRequirement,
  RemoteError,
  type RemoteServer,
  StdioServer,
} from '@byok-sdk/device';
import type { SdkHelperHostConfig } from '@byok-sdk/platform';
import {
  GRANTABLE_MCP_SERVER_NAME,
  GRANTABLE_TOOL_NAME,
  type McpRemoteClient,
  type McpToolsetConnectionResolver,
  isReservedMcpServerName,
} from '@byok-sdk/runtime';
import type { KeyStore } from '@byok-sdk/platform';
import { ToolsetIdSchema } from '@byok-sdk/wire';
import brand from '../../../brand.config.ts';
import {
  braveBinding, deleteToolKey, TOOL_TOKEN_SCOPE, toolCustodyEnvironment, toolKeyPresent, toolLauncherArgs,
} from '../../custody/tool.ts';
import { openHostExternalUrl } from '../external-url.ts';
import { toolAddress, toolNameId } from './address.ts';
import { EXTERNAL_EFFECT_SERVER_NAMES, McpToolsetExternalEffectError } from '../settings/mcp-identify.ts';
import type { McpToolsetsController } from '../settings/domain.ts';
import type { McpToolsetsFile, PluginEntrySource } from '../settings/types.ts';
import type {
  CatalogEntryView, ToolConnection, ToolsConnectResult, ToolsPrepareAddressParams, ToolsPrepareAddressResult,
} from './types.ts';

export const LINEAR_URL = 'https://mcp.linear.app/mcp';
export const LINEAR = 'linear-mcp';
export const BRAVE = 'brave-search-mcp';
/** The shortcut addresses this app offers. A preset's address always gets the preset's toolset id. */
const PRESETS: readonly { readonly id: string; readonly url: string }[] = [{ id: LINEAR, url: LINEAR_URL }];
const REVISION = /^[0-9a-f]{64}$/;
const ADDRESS_KEY = 'address:';

/** How a server added by address signs in: the person's OAuth grant, an access token sent as `Bearer`, or nothing. */
export type RemoteAuth = 'oauth' | 'token' | 'none';
export interface RemoteDefinition { readonly url: string; readonly auth: RemoteAuth }

/**
 * The OS entries of servers added by address, keyed by connection id. The toolset file holds only that id, so the
 * address lives here too: some services put a credential in it. Custody writes the access token; the Host reads it.
 */
export interface RemoteSecrets {
  definition(revision: string): Promise<RemoteDefinition | undefined>;
  saveDefinition(revision: string, definition: RemoteDefinition): Promise<void>;
  token(revision: string): Promise<string | undefined>;
  remove(revision: string): Promise<void>;
}

/** Thrown after a tool was removed locally when deleting its stored key or revoking OAuth could not be confirmed. */
export class ToolDisconnectError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ToolDisconnectError';
  }
}

const DEFINITION_SCOPE = 'tool-remote-' + createHash('sha256').update(brand.productId).digest('hex');

export function remoteSecrets(store: KeyStore<string>): RemoteSecrets {
  const definitions = store.scope(DEFINITION_SCOPE);
  const tokens = store.scope(TOOL_TOKEN_SCOPE);
  return {
    async definition(revision) {
      const raw = await definitions.read(revision);
      if (raw === undefined) return undefined;
      const value = JSON.parse(raw) as Partial<RemoteDefinition>;
      if (typeof value.url !== 'string' || (value.auth !== 'oauth' && value.auth !== 'token' && value.auth !== 'none')) {
        throw new Error('The saved tool address is damaged');
      }
      return { url: value.url, auth: value.auth };
    },
    saveDefinition: (revision, definition) => definitions.write(revision, JSON.stringify(definition)),
    token: revision => tokens.read(revision),
    async remove(revision) {
      let firstError: unknown;
      try { await tokens.delete(revision); } catch (error) { firstError = error; }
      try { await definitions.delete(revision); } catch (error) { firstError ??= error; }
      if (firstError !== undefined) throw firstError;
    },
  };
}

interface LocalTool {
  binding(): Promise<{ command: string; revision: string } | undefined>;
  present(revision: string): Promise<boolean>;
  open(revision: string, signal: AbortSignal): Promise<McpRemoteClient>;
  remove(revision: string): Promise<boolean>;
}

export interface RemoteOAuthPort {
  status(url: string): Promise<'connected' | 'none'>;
  probe(url: string, options?: { readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal }): Promise<McpRemoteAuthRequirement>;
  authorize(options: {
    readonly serverUrl: string;
    readonly signal?: AbortSignal;
    readonly openUrl: (url: string) => void | Promise<void> | Promise<{ readonly ok: boolean }>;
  }): Promise<{ readonly state: 'succeeded' } | { readonly state: 'cancelled' } | { readonly state: 'failed'; readonly code: string; readonly message: string }>;
  connect(url: string, signal?: AbortSignal): Promise<McpRemoteClient>;
  disconnect(url: string): Promise<void>;
}

export type ConnectHttpFn = (
  spec: { readonly url: string; readonly headers?: Readonly<Record<string, string>> },
  signal: AbortSignal,
) => Promise<McpRemoteClient>;

export function toMcpRemoteClient(server: RemoteServer | StdioServer, serverInfoName: string): McpRemoteClient {
  return {
    serverInfo: () => ({ name: serverInfoName, version: '' }),
    listTools: async () => {
      const parsed = JSON.parse(server.listed().tools) as readonly {
        name: string;
        description?: string;
        inputSchema: Record<string, unknown>;
      }[];
      return parsed.map(tool => ({
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: tool.inputSchema as Awaited<ReturnType<McpRemoteClient['listTools']>>[number]['inputSchema'],
      }));
    },
    callTool: async (name, args) => {
      const result = await server.callResult(name, JSON.stringify(args ?? {}));
      return {
        content: [{ type: 'text', text: result.text }],
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
      };
    },
    close: () => server.close(),
  };
}

/** Only the custody launcher sees the reviewed program and the OS key store. */
export function localTool(secretServicePrefix: string | undefined, helper?: SdkHelperHostConfig, nativeAssetRoot?: string): LocalTool | undefined {
  if (!helper?.executable) return undefined;
  const command = helper.executable;
  return {
    binding: braveBinding,
    present: revision => toolKeyPresent(revision, helper),
    remove: revision => deleteToolKey(revision, secretServicePrefix, nativeAssetRoot),
    open: async (revision, _signal) => {
      const server = await StdioServer.start(
        { path: process.cwd() },
        {
          name: BRAVE,
          program: command,
          args: [...(helper.entry ? [helper.entry] : []), ...toolLauncherArgs(revision)],
          env: toolCustodyEnvironment(),
          cwd: process.cwd(),
        },
        DEFAULT_GATEWAY_LIMITS,
      );
      return toMcpRemoteClient(server, BRAVE);
    },
  };
}

interface ConnectionPorts {
  productId: string;
  oauth: RemoteOAuthPort;
  connectHttp: ConnectHttpFn;
  remote: RemoteSecrets;
  local?: LocalTool;
  shutdown: AbortSignal;
}

type Binding = { revision: string; lifetime: AbortController };
/** `reauthorize`: a bound OAuth server whose grant is gone signs in again on its existing binding. */
type Prepared = {
  key: string; id: string; revision: string; definition: RemoteDefinition; connected: boolean;
  reauthorize?: boolean; source?: PluginEntrySource;
};

export interface PrepareAddressOptions {
  /** Exact library id to use without slugging or preset renaming (used by installed plugins). */
  readonly exactId?: string;
  readonly source?: PluginEntrySource;
}

/**
 * Brave Search is a reviewed local program: no argv is accepted from the bridge. Any other connection is a server the
 * person added by address, which binds under the slug of the name they gave it.
 */
export class ToolConnections {
  private readonly bindings = new Map<string, Binding>();
  private reviewedEmptyKey?: string;
  private prepared?: Prepared;
  private pending?: { key: string; revision: string; controller: AbortController; saving?: boolean; plugin?: string };

  cancel({ key, revision }: { key: string; revision: string }): boolean {
    if (!this.pending || this.pending.saving || this.pending.key !== key || this.pending.revision !== revision) return false;
    this.pending.controller.abort();
    return true;
  }

  /** Drops any prepared address and aborts any in-flight sign-in belonging to `plugin`. */
  cancelPlugin(plugin: string): void {
    if (this.prepared?.source?.plugin === plugin) this.prepared = undefined;
    if (this.pending && !this.pending.saving && this.pending.plugin === plugin) {
      this.pending.controller.abort();
    }
  }

  constructor(private readonly ports: ConnectionPorts, initial: McpToolsetsFile) {
    for (const [id, entry] of Object.entries(initial.toolsets)) {
      const server = entry.config?.mcpServers?.[id];
      if (!server || typeof server !== 'object' || !('connectionId' in server) || !REVISION.test(server.connectionId)) continue;
      this.bindings.set(id, { revision: server.connectionId, lifetime: new AbortController() });
    }
  }

  readonly resolve: McpToolsetConnectionResolver = ({ toolsetId, serverName, connectionId }) => {
    const binding = this.bindings.get(toolsetId);
    if (!binding || binding.lifetime.signal.aborted || toolsetId !== serverName || binding.revision !== connectionId) return undefined;
    const signal = AbortSignal.any([this.ports.shutdown, binding.lifetime.signal]);
    return { signal, connect: task => this.open(toolsetId, connectionId, AbortSignal.any([task, signal])) };
  };

  readonly revisionOf = (id: string, url: string): string =>
    createHash('sha256').update(JSON.stringify([this.ports.productId, id, url])).digest('hex');

  /** The stored address, or a preset's for a connection made before addresses were stored. Either must match the id. */
  private async definition(id: string, revision: string): Promise<RemoteDefinition | undefined> {
    const preset = PRESETS.find(row => row.id === id);
    const definition = await this.ports.remote.definition(revision)
      ?? (preset ? { url: preset.url, auth: 'oauth' as const } : undefined);
    return definition && this.revisionOf(id, definition.url) === revision ? definition : undefined;
  }

  private async bearer(revision: string): Promise<Record<string, string>> {
    const token = await this.ports.remote.token(revision);
    if (!token) throw new Error('The access token is unavailable');
    return { authorization: `Bearer ${token}` };
  }

  private async open(id: string, revision: string, signal: AbortSignal, added?: RemoteDefinition): Promise<McpRemoteClient> {
    signal.throwIfAborted();
    let client: McpRemoteClient | undefined;
    if (id === BRAVE) {
      const local = this.ports.local;
      if (!local || (await local.binding())?.revision !== revision) throw new Error('Tool program changed');
      client = await local.open(revision, signal);
    } else {
      const remote = added ?? await this.definition(id, revision);
      if (!remote) throw new Error('The tool address is unavailable');
      try {
        client = remote.auth === 'oauth' ? await this.ports.oauth.connect(remote.url, signal)
          : await this.ports.connectHttp({ url: remote.url, ...(remote.auth === 'token' ? { headers: await this.bearer(revision) } : {}) }, signal);
      } catch (error) {
        if (error instanceof RemoteError && error.code === 'server_rejected') {
          throw new McpToolsetExternalEffectError(id, id, error.message);
        }
        throw error;
      }
    }
    try {
      signal.throwIfAborted();
      const { name } = client.serverInfo();
      if (!name || EXTERNAL_EFFECT_SERVER_NAMES.some(blocked => name === blocked)) {
        throw new McpToolsetExternalEffectError(id, id, name);
      }
      return client;
    } catch (error) {
      if (error instanceof RemoteError && error.code === 'server_rejected') {
        throw new McpToolsetExternalEffectError(id, id, error.message);
      }
      if (client !== undefined) await client.close();
      throw error;
    }
  }

  /** Aborts live routes at once while keeping the binding, address, token and OAuth grant for later resume. */
  suspend(id: string, revision: string): void {
    const binding = this.bindings.get(id);
    if (binding?.revision === revision) binding.lifetime.abort();
  }

  /** Re-arms a suspended binding with a fresh lifetime before reloading it into the daemon. */
  resume(id: string, revision: string): void {
    const binding = this.bindings.get(id);
    if (binding?.revision === revision && binding.lifetime.signal.aborted) {
      binding.lifetime = new AbortController();
    }
  }

  /** Called after a successful registry removal. A failed persistence attempt must leave the old connection usable. */
  readonly disconnect = async (id: string, revision: string): Promise<void> => {
    const binding = this.bindings.get(id);
    if (binding?.revision !== revision) return;
    const remote = id === BRAVE ? undefined : await this.definition(id, revision).catch(() => undefined);
    binding.lifetime.abort();
    this.bindings.delete(id);
    let firstError: unknown;
    if (id === BRAVE) {
      try { await this.ports.local?.remove(revision); } catch (error) { firstError = error; }
    } else {
      try { await this.ports.remote.remove(revision); } catch (error) { firstError = error; }
      if (remote?.auth === 'oauth') {
        try { await this.ports.oauth.disconnect(remote.url); } catch (error) { firstError ??= error; }
      }
    }
    if (firstError !== undefined) {
      throw new ToolDisconnectError(id === BRAVE
        ? 'Removed the tool locally. Could not confirm key removal. Check your system key store.'
        : 'Removed the tool locally. Could not confirm sign-out. Check your account with the service and your system key store.',
        { cause: firstError });
    }
  };

  /**
   * Each bound remote address: `added`, or `remote` when it signs in with OAuth and the grant expired or was revoked,
   * so the catalog, scans and plugin views know whether sign-in is needed and `prepareAddress` signs in on the same binding.
   */
  async addresses(): Promise<Map<string, 'added' | 'remote'>> {
    const found = new Map<string, 'added' | 'remote'>();
    for (const [id, binding] of this.bindings) {
      if (id === BRAVE) continue;
      const remote = await this.definition(id, binding.revision).catch(() => undefined);
      if (!remote) continue;
      const signedOut = remote.auth === 'oauth' && await this.ports.oauth.status(remote.url).catch(() => 'connected') !== 'connected';
      found.set(remote.url, signedOut ? 'remote' : 'added');
    }
    return found;
  }

  async catalog(): Promise<CatalogEntryView[]> {
    const { local } = this.ports;
    const binding = await local?.binding().catch(() => undefined);
    const revision = binding?.revision;
    const active = this.bindings.get(BRAVE);
    const connected = revision && local ? await local.present(revision).catch(() => undefined) : undefined;
    // Only an explicit negative receipt permits cleanup of a newly submitted key on rollback.
    if (connected === false) this.reviewedEmptyKey = revision;
    const connection: ToolConnection | undefined = connected !== undefined && revision && binding && (!active || active.revision === revision)
      ? { key: 'catalog:' + BRAVE, kind: 'key', target: binding.command, revision, connected } : undefined;
    const base = { kind: 'mcp', publisher: 'app', verified: false, featured: false, addedOn: '2026-12-12', missing: [] } as const;
    return [
      { ...base, id: LINEAR, category: 'code', status: (await this.addresses()).get(LINEAR_URL) ?? 'remote', address: LINEAR_URL },
      {
        ...base, id: BRAVE, category: 'web',
        status: active && connected && connection ? 'added' : 'needs_key',
        ...(connection ? { connection } : {}),
        ...(active && active.revision !== revision ? { connectionChanged: true } : {}),
      },
    ];
  }

  /** The server last checked by `prepareAddress`, for `tools.connect`. */
  preparedConnection(key: string): ToolConnection | undefined {
    const prepared = this.prepared;
    if (prepared?.key !== key) return undefined;
    const { revision, definition, connected } = prepared;
    return { key, revision, kind: definition.auth, target: new URL(definition.url).origin, connected };
  }

  /** Checks a typed address and asks the server how it signs in. Nothing is stored until `connect` succeeds. */
  async prepareAddress(
    { name, address }: ToolsPrepareAddressParams,
    controller: Pick<McpToolsetsController, 'hasToolset' | 'isLockedName' | 'isPluginToolsetUnavailable'>,
    options?: PrepareAddressOptions,
  ): Promise<ToolsPrepareAddressResult> {
    if (this.pending) return { ok: false, code: 'busy' };
    const url = toolAddress(address);
    if (!url) return { ok: false, code: 'address_invalid' };
    const id = options?.exactId !== undefined
      ? (ToolsetIdSchema.safeParse(options.exactId).success && GRANTABLE_MCP_SERVER_NAME.test(options.exactId)
          && !isReservedMcpServerName(options.exactId) ? options.exactId : undefined)
      : (PRESETS.find(row => row.url === url.href)?.id ?? toolNameId(name));
    if (!id) return { ok: false, code: 'name_invalid' };
    // One toolset per address: a grant is held per address, so removing one toolset would sign the other out.
    for (const [other, binding] of this.bindings) {
      if (other === BRAVE) continue;
      const bound = await this.definition(other, binding.revision).catch(() => undefined);
      if (bound?.url !== url.href) continue;
      if ((options?.exactId !== undefined && other !== id)
        || bound.auth !== 'oauth'
        || await this.ports.oauth.status(url.href).catch(() => 'connected') === 'connected') {
        return { ok: false, code: 'tool_already_added' };
      }
      const key = ADDRESS_KEY + other;
      this.prepared = {
        key, id: other, revision: binding.revision, definition: bound, connected: false, reauthorize: true,
        ...(options?.source ? { source: options.source } : {}),
      };
      return { ok: true, connection: this.preparedConnection(key)! };
    }
    if (id === BRAVE || controller.hasToolset(id) || controller.isLockedName(id)
      || (options?.source === undefined && controller.isPluginToolsetUnavailable(id))) {
      return { ok: false, code: 'tool_id_taken' };
    }
    const signal = AbortSignal.any([this.ports.shutdown, AbortSignal.timeout(30_000)]);
    let auth: RemoteAuth;
    let connected = false;
    try {
      if (await this.ports.oauth.status(url.href) === 'connected') {
        auth = 'oauth';
        connected = true;
      } else {
        const need = await this.ports.oauth.probe(url.href, { signal });
        if (need === 'registration_required') return { ok: false, code: 'oauth_unsupported' };
        if (need === 'transport_unsupported') return { ok: false, code: 'transport_unsupported' };
        auth = need;
        connected = need === 'none';
      }
    } catch {
      return { ok: false, code: 'unreachable' };
    }
    const key = ADDRESS_KEY + id;
    this.prepared = {
      key, id, revision: this.revisionOf(id, url.href), definition: { url: url.href, auth }, connected,
      ...(options?.source ? { source: options.source } : {}),
    };
    return { ok: true, connection: this.preparedConnection(key)! };
  }

  async connect(
    requested: { key: string; revision: string },
    lookup: () => Promise<ToolConnection | undefined>,
    controller: Pick<McpToolsetsController, 'toolsets' | 'saveToolset' | 'hasToolset'>,
  ): Promise<ToolsConnectResult> {
    if (this.pending) return { ok: false, code: 'busy' };
    const attempt = new AbortController();
    const remote = requested.key.startsWith(ADDRESS_KEY) ? this.prepared : undefined;
    this.pending = {
      ...requested, controller: attempt,
      ...(remote?.source ? { plugin: remote.source.plugin } : {}),
    };
    const shutdown = AbortSignal.any([this.ports.shutdown, attempt.signal]);
    const submittedKey = this.reviewedEmptyKey === requested.revision;
    let owned = false;
    let committed = false;
    try {
      const connection = await lookup();
      if (!connection || connection.key !== requested.key || connection.revision !== requested.revision
        || (connection.kind === 'key') === (remote !== undefined)) {
        return { ok: false, code: 'tool_changed' };
      }
      shutdown.throwIfAborted();
      const { oauth } = this.ports;
      const { revision } = connection;
      const id = remote?.id ?? BRAVE;
      const registry = await controller.toolsets();
      const previous = this.bindings.get(id);
      if (remote?.reauthorize && !previous) return { ok: false, code: 'tool_changed' };
      if (remote && previous && !remote.reauthorize) return { ok: false, code: 'tool_already_added' };
      if (!previous && controller.hasToolset(id)) return { ok: false, code: 'tool_id_taken' };
      if (previous && previous.revision !== revision) return { ok: false, code: 'tool_changed' };
      owned = remote !== undefined && !remote.reauthorize;
      let authorized = false;
      try {
        const url = remote?.definition.url;
        if (url !== undefined && remote?.definition.auth === 'oauth' && await oauth.status(url) !== 'connected') {
          const result = await oauth.authorize({
            serverUrl: url, signal: shutdown,
            // The person chose this server, so its authorization server's sign-in page is the one to open.
            openUrl: target => openHostExternalUrl(target, URL.canParse(target) ? [new URL(target).origin] : []),
          });
          if (result.state !== 'succeeded') return { ok: false, code: result.state === 'cancelled' ? 'cancelled' : 'sign_in_failed' };
          authorized = true;
        }
        const signal = AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]);
        if (url !== undefined && remote?.definition.auth === 'token'
          && await oauth.probe(url, { headers: await this.bearer(revision), signal }) !== 'none') {
          return { ok: false, code: 'token_rejected' };
        }
        const client = await this.open(id, revision, signal, remote?.definition);
        try {
          const tools = await client.listTools(signal);
          if (!tools.length) return { ok: false, code: 'no_tools' };
          if (tools.some(tool => !GRANTABLE_TOOL_NAME.test(tool.name))) {
            return { ok: false, code: 'tool_name_unsupported' };
          }
        } finally { await client.close(); }
        const current = await lookup();
        if (!current || current.key !== requested.key || current.revision !== revision || !(remote ? this.prepared === remote : current.connected)) {
          return { ok: false, code: 'tool_changed' };
        }
        signal.throwIfAborted();
        if (previous && this.bindings.get(id) !== previous) return { ok: false, code: 'tool_changed' };
        if (remote?.reauthorize) {
          committed = true; // Signed in again on the same binding: the registry does not change.
          return { ok: true, id };
        }
        this.pending.saving = true; // Registry commits cannot be cancelled half-way.
        if (remote) await this.ports.remote.saveDefinition(revision, remote.definition);
        this.bindings.set(id, previous ?? { revision, lifetime: new AbortController() });
        const saved = await controller.saveToolset({
          id, expectedRevision: registry.revision, config: { mcpServers: { [id]: { connectionId: revision } } },
          ...(remote?.source ? { source: remote.source } : {}),
        });
        if (!saved.ok) return { ok: false, code: saved.code };
        committed = saved.registry.toolsets.some(row => row.id === id && row.connection);
        return committed ? { ok: true, id } : { ok: false, code: 'tool_changed' };
      } finally {
        if (!committed && !previous) {
          this.bindings.get(id)?.lifetime.abort();
          this.bindings.delete(id);
        }
        if (!committed && authorized && remote) await oauth.disconnect(remote.definition.url);
      }
    } catch (error) {
      if (shutdown.aborted) return { ok: false, code: 'cancelled' };
      return { ok: false, code: error instanceof McpToolsetExternalEffectError ? error.code : 'connection_failed' };
    } finally {
      try {
        // A failed add leaves nothing behind: no address entry and no access token, which the person enters again.
        if (owned && !committed) await this.ports.remote.remove(requested.revision);
        if (submittedKey) {
          this.reviewedEmptyKey = undefined;
          if (!committed) await this.ports.local?.remove(requested.revision);
        }
      } finally {
        if (committed && remote) this.prepared = undefined;
        this.pending = undefined;
      }
    }
  }
}
