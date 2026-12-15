import { createHash } from 'node:crypto';
import {
  connectMcpStdio, type McpRemoteClient, type McpRemoteOAuth, type McpToolsetConnectionResolver, type SdkHelperHostConfig,
} from '@byok-sdk/client';
import { braveBinding, deleteToolKey, toolCustodyEnvironment, toolKeyPresent, toolLauncherArgs } from '../../custody/tool.ts';
import { openHostExternalUrl } from '../external-url.ts';
import { EXTERNAL_EFFECT_SERVER_NAMES, McpToolsetExternalEffectError } from '../settings/mcp-identify.ts';
import type { McpToolsetsController } from '../settings/domain.ts';
import type { McpToolsetsFile } from '../settings/types.ts';
import type { CatalogEntryView, ToolConnection, ToolsConnectResult } from './types.ts';

export const LINEAR_URL = 'https://mcp.linear.app/mcp';
export const LINEAR = 'linear-mcp';
export const BRAVE = 'brave-search-mcp';

interface LocalTool {
  binding(): Promise<{ command: string; revision: string } | undefined>;
  present(revision: string): Promise<boolean>;
  open(revision: string, signal: AbortSignal): Promise<McpRemoteClient>;
  remove(revision: string): Promise<boolean>;
}

/** Only the custody launcher sees the reviewed program and the OS key store. */
export function localTool(secretServicePrefix: string | undefined, helper?: SdkHelperHostConfig, nativeAssetRoot?: string): LocalTool | undefined {
  if (!helper?.executable) return undefined;
  const command = helper.executable;
  return {
    binding: braveBinding,
    present: revision => toolKeyPresent(revision, helper),
    remove: revision => deleteToolKey(revision, secretServicePrefix, nativeAssetRoot),
    open: (revision, signal) => connectMcpStdio({
      command, args: [...(helper.entry ? [helper.entry] : []), ...toolLauncherArgs(revision)],
      env: toolCustodyEnvironment(),
    }, signal),
  };
}

interface ConnectionPorts {
  productId: string;
  oauth: Pick<McpRemoteOAuth, 'authorize' | 'status' | 'connect' | 'disconnect'>;
  local?: LocalTool;
  shutdown: AbortSignal;
}

type Binding = { revision: string; lifetime: AbortController };

/** Each reviewed definition owns its id, server name and credential. No endpoint or argv is accepted from the bridge. */
export class ToolConnections {
  private readonly bindings = new Map<string, Binding>();
  private readonly linearRevision: string;
  private reviewedEmptyKey?: string;
  private pending?: { key: string; revision: string; controller: AbortController; saving?: boolean };

  cancel({ key, revision }: { key: string; revision: string }): boolean {
    if (!this.pending || this.pending.saving || this.pending.key !== key || this.pending.revision !== revision) return false;
    this.pending.controller.abort();
    return true;
  }

  constructor(private readonly ports: ConnectionPorts, initial: McpToolsetsFile) {
    this.linearRevision = createHash('sha256').update(JSON.stringify([ports.productId, LINEAR, LINEAR_URL])).digest('hex');
    for (const id of [LINEAR, BRAVE]) {
      const server = initial.toolsets[id]?.config?.mcpServers?.[id];
      if (!server || typeof server !== 'object' || !('connectionId' in server)) continue;
      if (id === LINEAR ? server.connectionId !== this.linearRevision : !/^[0-9a-f]{64}$/.test(server.connectionId)) continue;
      this.bindings.set(id, { revision: server.connectionId, lifetime: new AbortController() });
    }
  }

  readonly resolve: McpToolsetConnectionResolver = ({ toolsetId, serverName, connectionId }) => {
    const binding = this.bindings.get(toolsetId);
    if (!binding || toolsetId !== serverName || binding.revision !== connectionId) return undefined;
    const signal = AbortSignal.any([this.ports.shutdown, binding.lifetime.signal]);
    return { signal, connect: task => this.open(toolsetId, connectionId, AbortSignal.any([task, signal])) };
  };

  private async open(id: string, revision: string, signal: AbortSignal): Promise<McpRemoteClient> {
    signal.throwIfAborted();
    let client: McpRemoteClient;
    if (id === LINEAR && revision === this.linearRevision) {
      client = await this.ports.oauth.connect(LINEAR_URL, signal);
    } else {
      const local = this.ports.local;
      if (id !== BRAVE || !local || (await local.binding())?.revision !== revision) throw new Error('Tool program changed');
      client = await local.open(revision, signal);
    }
    try {
      signal.throwIfAborted();
      const { name } = client.serverInfo();
      if (!name || EXTERNAL_EFFECT_SERVER_NAMES.some(blocked => name === blocked)) {
        throw new McpToolsetExternalEffectError(id, id, name);
      }
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  /** Called after a successful registry removal. A failed persistence attempt must leave the old connection usable. */
  readonly disconnect = async (id: string, revision: string): Promise<void> => {
    const binding = this.bindings.get(id);
    if (binding?.revision !== revision) return;
    binding.lifetime.abort();
    this.bindings.delete(id);
    try {
      if (id === LINEAR) await this.ports.oauth.disconnect(LINEAR_URL);
      else if (id === BRAVE) await this.ports.local?.remove(revision);
    } catch {
      throw new Error(id === LINEAR
        ? 'Removed the tool locally. Could not confirm account revocation. Check your Linear account.'
        : 'Removed the tool locally. Could not confirm key removal. Check your system key store.');
    }
  };

  async catalog(): Promise<CatalogEntryView[]> {
    const { local, oauth } = this.ports;
    const binding = await local?.binding().catch(() => undefined);
    const rows: CatalogEntryView[] = [];
    for (const id of [LINEAR, BRAVE]) {
      const remote = id === LINEAR;
      const revision = remote ? this.linearRevision : binding?.revision;
      const target = remote ? LINEAR_URL : binding?.command;
      const active = this.bindings.get(id);
      const connected = remote ? await oauth.status(LINEAR_URL).catch(() => 'none') === 'connected'
        : revision && local ? await local.present(revision).catch(() => undefined) : undefined;
      // Only an explicit negative receipt permits cleanup of a newly submitted key on rollback.
      if (!remote && connected === false) this.reviewedEmptyKey = revision;
      const connection: ToolConnection | undefined = connected !== undefined && revision && target && (!active || active.revision === revision)
        ? { key: 'catalog:' + id, kind: remote ? 'oauth' : 'key', target, revision, connected } : undefined;
      rows.push({
        id, kind: 'mcp', category: remote ? 'code' : 'web', publisher: 'app', verified: false, featured: false,
        addedOn: '2026-12-12', missing: [],
        status: active && connected && connection ? 'added' : remote ? 'remote' : 'needs_key',
        ...(connection ? { connection } : {}),
        ...(active && active.revision !== revision ? { connectionChanged: true } : {}),
      });
    }
    return rows;
  }

  async connect(
    requested: { key: string; revision: string },
    lookup: () => Promise<ToolConnection | undefined>,
    controller: Pick<McpToolsetsController, 'toolsets' | 'saveToolset'>,
  ): Promise<ToolsConnectResult> {
    if (this.pending) return { ok: false, code: 'busy' };
    const attempt = new AbortController();
    this.pending = { ...requested, controller: attempt };
    const shutdown = AbortSignal.any([this.ports.shutdown, attempt.signal]);
    const submittedKey = this.reviewedEmptyKey === requested.revision;
    let committed = false;
    try {
      const connection = await lookup();
      if (!connection || connection.key !== requested.key || connection.revision !== requested.revision) {
        return { ok: false, code: 'tool_changed' };
      }
      shutdown.throwIfAborted();
      const { oauth } = this.ports;
      const { revision } = connection;
      const id = connection.kind === 'oauth' ? LINEAR : BRAVE;
      const registry = await controller.toolsets();
      const previous = this.bindings.get(id);
      if (!previous && registry.toolsets.some(row => row.id === id)) return { ok: false, code: 'tool_id_taken' };
      let authorized = false;
      if (previous && previous.revision !== revision) return { ok: false, code: 'tool_changed' };
      try {
        if (id === LINEAR && await oauth.status(LINEAR_URL) !== 'connected') {
          const result = await oauth.authorize({
            serverUrl: LINEAR_URL, signal: shutdown,
            openUrl: url => openHostExternalUrl(url, ['https://mcp.linear.app', 'https://linear.app', 'https://api.linear.app']),
          });
          if (result.state !== 'succeeded') return { ok: false, code: result.state === 'cancelled' ? 'cancelled' : 'sign_in_failed' };
          authorized = true;
        }
        const signal = AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]);
        const client = await this.open(id, revision, signal);
        try {
          if (!(await client.listTools(signal)).length) return { ok: false, code: 'no_tools' };
        } finally { await client.close(); }
        const current = await lookup();
        if (!current || current.key !== requested.key || current.revision !== revision || !current.connected) {
          return { ok: false, code: 'tool_changed' };
        }
        signal.throwIfAborted();
        if (previous && this.bindings.get(id) !== previous) return { ok: false, code: 'tool_changed' };
        this.pending.saving = true; // Registry commits cannot be cancelled half-way.
        this.bindings.set(id, previous ?? { revision, lifetime: new AbortController() });
        const saved = await controller.saveToolset({
          id, expectedRevision: registry.revision, config: { mcpServers: { [id]: { connectionId: revision } } },
        });
        if (!saved.ok) return { ok: false, code: saved.code };
        committed = saved.registry.toolsets.some(row => row.id === id && row.connection);
        return committed ? { ok: true, id } : { ok: false, code: 'tool_changed' };
      } finally {
        if (!committed && !previous) {
          this.bindings.get(id)?.lifetime.abort();
          this.bindings.delete(id);
        }
        if (!committed && authorized) await oauth.disconnect(LINEAR_URL);
      }
    } catch (error) {
      if (shutdown.aborted) return { ok: false, code: 'cancelled' };
      return { ok: false, code: error instanceof McpToolsetExternalEffectError ? error.code : 'connection_failed' };
    } finally {
      try {
        if (submittedKey) {
          this.reviewedEmptyKey = undefined;
          if (!committed) await this.ports.local?.remove(requested.revision);
        }
      } finally { this.pending = undefined; }
    }
  }
}
