/**
 * Plugin http toolsets in the desktop's user-connected MCP registry (ADR-0081, manifest proposal D3).
 *
 * Each published generation's http toolsets join the registry as connection references: `toolsetId` and server
 * name are the compiled `p-<plugin ID hash>-<toolset.id>`, the reference is the compiled opaque connection ID, and
 * exposure is direct, so a task reaches the server only through its loopback gateway and `bindPluginToolset`. A
 * toolset starts on no Bot: only the Bots the person chose for it may call it, and none of its rules allows without
 * asking.
 *
 * A connection lives as long as the generation's signal for it. A candidate whose connection ID changed gets a new
 * binding; it never takes over the old one, which keeps serving the tasks that still hold it until the publisher
 * retires or revokes it. Revoking aborts the signal, and the task gateway then cancels every call in flight.
 */
import { createHash } from 'node:crypto';
import type {
  connectMcpHttp, HostMcpToolCallContext, HostMcpToolRule, McpRemoteClient, McpRemoteOAuth, McpToolsetConfig,
  McpToolsetConnection, McpToolsetConnectionResolver, ToolAuthorizationVerdict,
} from '@byok-sdk/client';
import type {
  CompiledPluginWriteBinding, CompiledUserPluginToolset, CompositionGenerationParticipant,
} from '@byok-sdk/client/plugin-profile';
import type { SecretStore } from '@byok-sdk/keys';
import type { McpToolsetsController } from '../settings/domain.ts';
import { bindPluginToolset, PluginBindingError, pluginToolRules, readBackRequest, type PluginBindingBlock } from './gateway.ts';
import { journaledClient, type PluginWriteJournal } from './reconcile.ts';

type CallToolResult = Awaited<ReturnType<McpRemoteClient['callTool']>>;
type HttpLaunch = Extract<CompiledUserPluginToolset['launchSpec'], { readonly transport: 'http' }>;
type HttpToolset = CompiledUserPluginToolset & { readonly launchSpec: HttpLaunch };

const isHttp = (toolset: CompiledUserPluginToolset): toolset is HttpToolset => toolset.launchSpec.transport === 'http';

/** The OS store namespace of plugin secrets. The Host settings page writes them; only the Host reads them. */
export function pluginSecretScope(productId: string): string {
  return 'plugin-secret-' + createHash('sha256').update(productId).digest('hex');
}

/** The entry of one declared secret of one plugin. It survives upgrades: the reference, not the version, names it. */
export function pluginSecretName(pluginId: string, secretKey: string): string {
  return createHash('sha256').update(JSON.stringify([pluginId, secretKey])).digest('hex');
}

/** Reads a plugin's secrets from the Host's own store. A manifest never carries a secret value. */
export interface PluginSecrets {
  secret(pluginId: string, secretKey: string): Promise<string | undefined>;
}

export function pluginSecrets(store: SecretStore<string>, productId: string): PluginSecrets {
  const scope = store.scope(pluginSecretScope(productId));
  return { secret: (pluginId, secretKey) => scope.get(pluginSecretName(pluginId, secretKey)) };
}

/** What the plugin's page shows for one toolset: not yet bound, bound, or blocked and why. */
export type PluginToolsetStatus =
  | { readonly state: 'unchecked' | 'ready' }
  | { readonly state: 'blocked'; readonly reason: PluginBindingBlock; readonly missingTools?: readonly string[] };

export interface PluginToolsetPorts {
  /** The Host's remote MCP OAuth: Settings signs in, a binding only uses an existing grant. */
  readonly oauth: Pick<McpRemoteOAuth, 'status' | 'connect'>;
  readonly connectHttp: typeof connectMcpHttp;
  readonly secrets: PluginSecrets;
  readonly shutdown: AbortSignal;
  /** Records each write before it is sent, so one whose outcome is unknown is read back, never sent again. */
  readonly journal: PluginWriteJournal;
  /**
   * Holds the generation a bound client belongs to until the task gateway closes the client, so a publish drains the
   * task instead of cutting its connection. Returns the release.
   */
  readonly pin: (connectionId: string, generationSignal: AbortSignal) => () => void;
}

class Binding {
  status: PluginToolsetStatus = { state: 'unchecked' };
  readonly connection: McpToolsetConnection;

  constructor(
    readonly toolset: HttpToolset,
    readonly writes: readonly CompiledPluginWriteBinding[],
    /** The generation's signal for this connection; the publisher aborts it on retirement or revocation. */
    readonly generationSignal: AbortSignal,
    private readonly ports: Pick<PluginToolsetPorts, 'shutdown' | 'journal' | 'pin'>,
    private readonly open: (toolset: HttpToolset, signal: AbortSignal) => Promise<McpRemoteClient>,
  ) {
    const signal = AbortSignal.any([ports.shutdown, generationSignal]);
    this.connection = { signal, connect: task => this.bind(AbortSignal.any([task, signal])) };
  }

  /**
   * Open the server and check it against the manifest; the status records the outcome. The client records its writes
   * and holds its generation until it is closed.
   */
  async bind(signal: AbortSignal): Promise<McpRemoteClient> {
    let upstream: McpRemoteClient | undefined;
    try {
      signal.throwIfAborted();
      upstream = await this.open(this.toolset, signal);
      const client = journaledClient(await bindPluginToolset(this.toolset, upstream, signal), this.writes, this.ports.journal);
      this.status = { state: 'ready' };
      let release: (() => void) | undefined = this.ports.pin(this.toolset.connectionId, this.generationSignal);
      return {
        ...client,
        close: () => {
          release?.();
          release = undefined;
          return client.close();
        },
      };
    } catch (error) {
      await upstream?.close().catch(() => {});
      if (signal.aborted) throw error;
      const blocked = error instanceof PluginBindingError ? error : new PluginBindingError('unreachable', [], { cause: error });
      this.status = {
        state: 'blocked', reason: blocked.reason, ...(blocked.missingTools.length > 0 ? { missingTools: blocked.missingTools } : {}),
      };
      throw blocked;
    }
  }
}

interface Committed {
  /** The current generation's bindings by toolset ID. */
  readonly toolsets: ReadonlyMap<string, Binding>;
  readonly rules: readonly HostMcpToolRule[];
  readonly configs: Readonly<Record<string, McpToolsetConfig>>;
}

const NONE: Committed = { toolsets: new Map(), rules: [], configs: {} };

export class PluginHttpToolsets {
  /** Every live binding by connection ID: the current generation's and those older tasks still hold. */
  readonly #bindings = new Map<string, Binding>();
  #committed: Committed = NONE;

  constructor(private readonly ports: PluginToolsetPorts) {}

  /** The daemon's resolver for plugin connections. It knows only connections a generation published and has not closed. */
  readonly resolve: McpToolsetConnectionResolver = ({ toolsetId, serverName, connectionId }) => {
    const binding = this.#bindings.get(connectionId);
    if (binding === undefined || binding.toolset.toolsetId !== toolsetId || serverName !== toolsetId
      || binding.connection.signal.aborted) return undefined;
    return binding.connection;
  };

  /** The status of one toolset in the current generation. */
  status(toolsetId: string): PluginToolsetStatus | undefined {
    return this.#committed.toolsets.get(toolsetId)?.status;
  }

  /** The current generation's rules, for `resolveOfferOptions().mcpToolRules`. None of them allows without asking. */
  mcpToolRules(): readonly HostMcpToolRule[] {
    return this.#committed.rules;
  }

  /**
   * A `HostMcpToolAuthorizer` that refuses a plugin tool to every Bot the person did not choose for it. The current
   * generation's choice decides, so a Bot added there is not refused while an older generation drains and a Bot removed
   * there is refused at once. A toolset the current generation dropped needs the Bot in every connection still open
   * for it. Other servers are left to the other checks.
   */
  readonly authorizeMcpToolCall = (call: HostMcpToolCallContext): ToolAuthorizationVerdict | undefined => {
    const current = this.#committed.toolsets.get(call.server);
    const owners = current === undefined
      ? [...this.#bindings.values()].filter(binding => binding.toolset.toolsetId === call.server)
      : [current];
    if (owners.every(binding => binding.toolset.bots.includes(call.agentRef.agentId))) return undefined;
    return { decision: 'deny', code: 'tool_authorization_denied', reason: 'This Bot was not chosen for this plugin tool' };
  };

  /**
   * Read back one write through the connection it used, with its idempotency key. When that connection has closed,
   * the result can no longer be checked under the same account and target, so a person checks it instead.
   */
  async readBack(write: CompiledPluginWriteBinding, writeArguments: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<CallToolResult> {
    const binding = this.#bindings.get(write.connectionId);
    if (binding === undefined || binding.connection.signal.aborted
      || !binding.writes.some(known => known.action === write.action && known.tool === write.tool)) {
      throw new Error('The connection this write used has closed. Check the result with the service.');
    }
    const request = readBackRequest(binding.toolset, write, writeArguments);
    const client = await binding.bind(AbortSignal.any([signal, binding.connection.signal]));
    try {
      return await client.callTool(request.tool, request.arguments, { signal });
    } finally {
      await client.close();
    }
  }

  /**
   * A checked client for a Creator preview's live reads (#3410): the same opener and gateway an installed toolset's
   * binding uses, outside any generation. The toolset holds only reads the person allowed for now, so nothing is
   * journaled, and no Bot can reach the connection: `resolve` never knows it. `signal` ends every call it forwards.
   */
  async connectPreview(toolset: CompiledUserPluginToolset, signal: AbortSignal): Promise<McpRemoteClient> {
    if (!isHttp(toolset) || toolset.bots.length > 0 || toolset.tools.some(tool => tool.effect !== 'read')) {
      throw new TypeError('A preview connects only an http toolset of reads that no Bot holds');
    }
    const upstream = await this.#open(toolset, signal);
    try {
      return await bindPluginToolset(toolset, upstream, signal);
    } catch (error) {
      await upstream.close().catch(() => {});
      throw error;
    }
  }

  async #open(toolset: HttpToolset, signal: AbortSignal): Promise<McpRemoteClient> {
    const { url, auth } = toolset.launchSpec;
    if (auth.kind === 'oauth-dcr') {
      if (await this.ports.oauth.status(url) !== 'connected') throw new PluginBindingError('sign_in_required');
      return this.ports.oauth.connect(url, signal);
    }
    if (auth.kind === 'bearer-secret') {
      const secret = auth.secretKey === undefined ? undefined : await this.ports.secrets.secret(toolset.pluginId, auth.secretKey);
      if (!secret) throw new PluginBindingError('secret_missing');
      return this.ports.connectHttp({ url, headers: { authorization: `Bearer ${secret}` } }, signal);
    }
    return this.ports.connectHttp({ url }, signal);
  }

  /** Make staged bindings resolvable. Each leaves the map when its generation signal aborts. */
  #adopt(staged: ReadonlyMap<string, Binding>): void {
    for (const [connectionId, binding] of staged) {
      if (binding.generationSignal.aborted) continue;
      this.#bindings.set(connectionId, binding);
      binding.generationSignal.addEventListener('abort', () => {
        if (this.#bindings.get(connectionId) === binding) this.#bindings.delete(connectionId);
      }, { once: true });
    }
  }

  #drop(staged: ReadonlyMap<string, Binding>): void {
    for (const [connectionId, binding] of staged) {
      if (this.#bindings.get(connectionId) === binding) this.#bindings.delete(connectionId);
    }
  }

  /** The participant that switches the registry's plugin toolsets with each generation. */
  participant(registry: Pick<McpToolsetsController, 'replacePluginToolsets'>): CompositionGenerationParticipant {
    return {
      name: 'plugin-http-toolsets',
      prepare: async next => {
        const staged = new Map<string, Binding>();
        const toolsets = new Map<string, Binding>();
        const rules: HostMcpToolRule[] = [];
        for (const toolset of next.profile.connectedToolsets.filter(isHttp)) {
          rules.push(...pluginToolRules(toolset, next.profile));
          const signal = next.connectionSignal(toolset.connectionId);
          if (signal === undefined || signal.aborted) throw new Error(`The connection of plugin toolset ${toolset.toolsetId} is closed`);
          // The publisher carries a signal over only for a connection the current generation keeps: then it is the
          // same connection. Any other candidate connection is new, even under an ID an older generation still holds.
          const live = this.#bindings.get(toolset.connectionId);
          const binding = live?.generationSignal === signal ? live : new Binding(
            toolset, next.profile.writeBindings.filter(write => write.connectionId === toolset.connectionId),
            signal, this.ports, (target, opened) => this.#open(target, opened),
          );
          if (binding !== live) staged.set(toolset.connectionId, binding);
          toolsets.set(toolset.toolsetId, binding);
        }
        const configs: Record<string, McpToolsetConfig> = Object.fromEntries([...toolsets].map(([id, binding]) =>
          [id, { exposure: 'direct' as const, mcpServers: { [id]: { connectionId: binding.toolset.connectionId } } }]));
        const committed: Committed = { toolsets, rules: Object.freeze(rules), configs };
        const previous = this.#committed;
        return {
          commit: async () => {
            // The daemon checks every reference with the resolver during the reload.
            this.#adopt(staged);
            try {
              await registry.replacePluginToolsets(configs);
            } catch (error) {
              this.#drop(staged);
              throw error;
            }
            this.#committed = committed;
          },
          rollback: async () => {
            await registry.replacePluginToolsets(previous.configs);
            this.#committed = previous;
            this.#drop(staged);
          },
          discard: async () => {},
        };
      },
    };
  }
}
