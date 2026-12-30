import path from 'node:path';
import {
  AGENT_MEMORY_MCP_SERVER_NAME,
  AGENT_MESSAGE_MCP_SERVER_NAME,
  AGENT_RESULT_MCP_SERVER_NAME,
  compareCodeUnits,
  isReservedMcpServerName,
} from '@byok-sdk/runtime';
import { CONFIGURED_TOOLSETS_MAX_ITEMS, ToolsetIdSchema, type ToolsetId } from '@byok-sdk/wire';
import { TASK_CONTEXT_CAPABILITY } from '@byok-sdk/wire/internal';
import {
  type Listed,
  type RemoteApprover,
  type RemoteMcpStore,
  type ToolGateLike,
  validateMcpServerName,
} from './gateway.js';
import {
  stagePluginPackage,
  type StagePluginOptions,
  type StagePluginResult,
} from './plugins/stage.js';

export { TASK_CONTEXT_CAPABILITY };

const BYOK_WEB_SEARCH_SERVER = 'byokwebsearch';
const MAX_ENV_ENTRIES = 256;
const MAX_ENV_KEY_CHARS = 256;
const MAX_ENV_VALUE_CHARS = 4096;

export type BadToolsetCode =
  | 'id'
  | 'server'
  | 'audience'
  | 'path'
  | 'absolute'
  | 'stdio_not_enabled'
  | 'remote';

export class BadToolset extends Error {
  readonly code: BadToolsetCode;
  readonly value: string | undefined;

  constructor(code: BadToolsetCode, message: string, options: { readonly value?: string; readonly cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'BadToolset';
    this.code = code;
    this.value = options.value;
  }
}

/** Static Host-owned toolset definition registered by the embedding product. */
export interface Toolset {
  readonly id: ToolsetId;
  readonly listed: Listed;
  readonly audience: string;
  readonly path: string;
}

/** Local stdio MCP server registered on this device for tasks requesting its `id`. */
export interface StdioToolset {
  readonly id: ToolsetId;
  readonly server: string;
  readonly program: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly gate?: ToolGateLike;
}

/** Remote `streamable-http` MCP server backed by `RemoteMcpStore`. */
export interface RemoteToolset {
  readonly id: ToolsetId;
  readonly approver?: RemoteApprover;
  readonly gate?: ToolGateLike;
}

/** Structural contract satisfied by `Assertions` without coupling Wave 1 modules. */
export interface ToolsetsAssertionsLike {
  knows(audience: string): boolean;
}

/** Structural contract satisfied by `Homes` without coupling Wave 1 modules. */
export interface ToolsetsHomesLike {
  readonly rootDir?: string;
}

/** Structural contract for installed plugin remote MCP registries. */
export interface ToolsetsPluginsLike {
  readonly remoteMcp: RemoteMcpStore;
  remoteServerIds(): readonly ToolsetId[];
  hasRemoteServer(id: string): string | undefined;
  reserveToolset(id: string, mcpServerName: string): void;
  unreserveToolset(id: string, mcpServerName: string): void;
}

/** Opaque handle representing one Host toolset bound to a single task execution. */
export class HostTools {
  readonly toolsetId: ToolsetId;
  readonly server: string;
  readonly audience: string;
  readonly path: string;
  private closed = false;
  private readonly onClose: (() => Promise<void> | void) | undefined;

  constructor(
    spec: {
      readonly toolsetId: ToolsetId;
      readonly server: string;
      readonly audience: string;
      readonly path: string;
      readonly onClose?: () => Promise<void> | void;
    },
  ) {
    this.toolsetId = spec.toolsetId;
    this.server = spec.server;
    this.audience = spec.audience;
    this.path = spec.path;
    this.onClose = spec.onClose;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.onClose?.();
  }
}

type ToolsetEntry =
  | { readonly kind: 'host'; readonly toolset: Toolset; readonly mcpName: string }
  | { readonly kind: 'stdio'; readonly toolset: StdioToolset; readonly mcpName: string }
  | { readonly kind: 'remote'; readonly store: RemoteMcpStore; readonly toolset: RemoteToolset; readonly mcpName: string };

interface PluginAttachment {
  readonly plugins: ToolsetsPluginsLike;
  readonly approver: RemoteApprover | undefined;
  readonly gate: ToolGateLike | undefined;
}

function normalizeServerName(name: string): string {
  return name.replaceAll('-', '_').toLowerCase();
}

function initialReservedServers(): Set<string> {
  return new Set([
    normalizeServerName(AGENT_RESULT_MCP_SERVER_NAME),
    normalizeServerName(AGENT_MESSAGE_MCP_SERVER_NAME),
    normalizeServerName(AGENT_MEMORY_MCP_SERVER_NAME),
    normalizeServerName(BYOK_WEB_SEARCH_SERVER),
  ]);
}

function assertToolsetId(raw: string): ToolsetId {
  const parsed = ToolsetIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BadToolset('id', `invalid toolset id ${JSON.stringify(raw)}`, { value: raw });
  }
  return parsed.data;
}

function assertServerNameAvailable(name: string, taken: Set<string>): string {
  try {
    validateMcpServerName(name);
  } catch (cause) {
    throw new BadToolset('server', `invalid MCP server name ${JSON.stringify(name)}`, { value: name, cause });
  }
  const normalized = normalizeServerName(name);
  if (isReservedMcpServerName(name) || isReservedMcpServerName(normalized) || taken.has(normalized)) {
    throw new BadToolset(
      'server',
      `the name of the server ${name} belongs to another one, or differs only in - and _`,
      { value: name },
    );
  }
  taken.add(normalized);
  return name;
}

function assertAbsolutePath(value: string, label: string, rejectLeadingDash = false): void {
  if (value.length === 0 || value.includes('\0') || (rejectLeadingDash && value.startsWith('-')) || !path.isAbsolute(value)) {
    throw new BadToolset('absolute', `${label} (${value}) is not an absolute path`, { value });
  }
}

function validateExplicitEnv(env: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> {
  if (env === undefined) return Object.freeze({});
  const entries = Object.entries(env);
  if (entries.length > MAX_ENV_ENTRIES) {
    throw new BadToolset('absolute', `stdio env exceeds ${MAX_ENV_ENTRIES} entries`);
  }
  const frozen: Record<string, string> = {};
  for (const [key, value] of entries.sort(([a], [b]) => compareCodeUnits(a, b))) {
    if (
      key.trim().length === 0
      || key.length > MAX_ENV_KEY_CHARS
      || /[\u0000\r\n=]/u.test(key)
      || ['__proto__', 'prototype', 'constructor'].includes(key)
      || typeof value !== 'string'
      || value.length > MAX_ENV_VALUE_CHARS
      || /[\u0000\r\n]/u.test(value)
    ) {
      throw new BadToolset('absolute', `stdio env contains invalid entry ${JSON.stringify(key)}`, { value: key });
    }
    frozen[key] = value;
  }
  return Object.freeze(frozen);
}

/**
 * Registry of Host, local stdio, remote `streamable-http`, and plugin MCP
 * toolsets for one device. Preserves the `0.57.1` `CONFIGURED_TOOLSETS_MAX_ITEMS`
 * bound and plugin staging format via `stagePluginPackage`.
 */
export class Toolsets {
  private readonly entries = new Map<string, ToolsetEntry>();
  private readonly servers = initialReservedServers();
  private idList: ToolsetId[] = [];
  private assertions: ToolsetsAssertionsLike | undefined;
  private stdioEnabled = false;
  private pluginAttachment: PluginAttachment | undefined;

  private constructor() {}

  /** Creates a registry initialized with static product Host toolsets. */
  static create(assertions: ToolsetsAssertionsLike, toolsets: readonly Toolset[]): Toolsets {
    const registry = new Toolsets();
    registry.assertions = assertions;
    const seen = new Set<string>();
    const nextIds: ToolsetId[] = [];
    const staged: Array<{ readonly id: ToolsetId; readonly entry: ToolsetEntry }> = [];

    for (const toolset of toolsets) {
      const id = assertToolsetId(toolset.id);
      if (seen.has(id)) {
        throw new BadToolset('id', `there are two toolsets with the id ${id}, or too many`, { value: id });
      }
      assertServerNameAvailable(toolset.listed.server, registry.servers);
      if (!assertions.knows(toolset.audience)) {
        throw new BadToolset('audience', `the device makes no assertion for ${toolset.audience}`, { value: toolset.audience });
      }
      if (!toolset.path.startsWith('/') || toolset.path.includes('?') || toolset.path.includes('#')) {
        throw new BadToolset('path', `${toolset.path} is not a path from the root, without a query`, { value: toolset.path });
      }
      seen.add(id);
      nextIds.push(id);
      staged.push({
        id,
        entry: {
          kind: 'host',
          toolset: Object.freeze({ ...toolset, id }),
          mcpName: toolset.listed.server,
        },
      });
    }

    if (nextIds.length > CONFIGURED_TOOLSETS_MAX_ITEMS) {
      const last = nextIds.at(-1) ?? '';
      throw new BadToolset('id', `there are two toolsets with the id ${last}, or too many`, { value: last });
    }
    for (const { id, entry } of staged) registry.entries.set(id, entry);
    registry.idList = nextIds;
    return registry;
  }

  /** Creates a registry containing local stdio MCP servers supervised under `homes`. */
  static stdio(homes: ToolsetsHomesLike, toolsets: readonly StdioToolset[]): Toolsets {
    return new Toolsets().withStdio(homes, toolsets);
  }

  /** Creates a registry containing remote `streamable-http` MCP servers backed by `store`. */
  static remote(store: RemoteMcpStore, toolsets: readonly RemoteToolset[]): Toolsets {
    return new Toolsets().withRemote(store, toolsets);
  }

  /** Creates a registry backed by installed plugins' remote `streamable-http` MCP servers. */
  static plugins(plugins: ToolsetsPluginsLike, approver?: RemoteApprover, gate?: ToolGateLike): Toolsets {
    return new Toolsets().withPlugins(plugins, approver, gate);
  }

  /** Enables stdio supervision via `homes` and atomically registers `toolsets`. */
  withStdio(homes: ToolsetsHomesLike, toolsets: readonly StdioToolset[]): this {
    void homes;
    this.insertStdio(true, toolsets);
    return this;
  }

  /** Dynamically registers one local stdio MCP server without restarting the device. */
  addStdio(toolset: StdioToolset): readonly ToolsetId[] {
    return this.insertStdio(false, [toolset]);
  }

  /** Atomically registers remote `streamable-http` MCP servers backed by `store`. */
  withRemote(store: RemoteMcpStore, toolsets: readonly RemoteToolset[]): this {
    this.insertRemote(store, toolsets);
    return this;
  }

  /** Dynamically registers one remote `streamable-http` MCP server backed by `store`. */
  addRemote(store: RemoteMcpStore, toolset: RemoteToolset): readonly ToolsetId[] {
    return this.insertRemote(store, [toolset]);
  }

  /** Attaches installed plugins and reserves every configured toolset name against plugin collisions. */
  withPlugins(plugins: ToolsetsPluginsLike, approver?: RemoteApprover, gate?: ToolGateLike): this {
    for (const [id, entry] of this.entries) {
      plugins.reserveToolset(id, entry.mcpName);
    }
    this.pluginAttachment = { plugins, approver, gate };
    return this;
  }

  /**
   * Removes a dynamically registered stdio or remote toolset by `id`.
   * Static Host toolsets cannot be removed and throw `BadToolset('id', ...)`.
   */
  remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (entry === undefined) return false;
    if (entry.kind === 'host') {
      throw new BadToolset('id', `cannot remove static host toolset ${id}`, { value: id });
    }
    this.entries.delete(id);
    this.servers.delete(normalizeServerName(entry.mcpName));
    this.idList = this.idList.filter((existing) => existing !== id);
    this.pluginAttachment?.plugins.unreserveToolset(id, entry.mcpName);
    return true;
  }

  /** Non-plugin toolset IDs currently configured on this registry. */
  ids(): readonly ToolsetId[] {
    return Object.freeze([...this.idList]);
  }

  /** All active toolset IDs, combining configured toolsets with non-colliding installed plugin servers. */
  activeIds(): readonly ToolsetId[] {
    const combined: ToolsetId[] = [...this.idList];
    if (this.pluginAttachment !== undefined) {
      const seen = new Set<string>(combined);
      for (const rawId of this.pluginAttachment.plugins.remoteServerIds()) {
        if (!seen.has(rawId) && !this.servers.has(normalizeServerName(rawId))) {
          const id = assertToolsetId(rawId);
          seen.add(id);
          combined.push(id);
        }
      }
    }
    if (combined.length > CONFIGURED_TOOLSETS_MAX_ITEMS) {
      const last = combined.at(-1) ?? '';
      throw new BadToolset('id', `there are two toolsets with the id ${last}, or too many`, { value: last });
    }
    return Object.freeze(combined);
  }

  /** Stages a plugin folder using `stagePluginPackage`, reserving all server names already held by this registry. */
  stagePlugin(
    folderPath: string,
    createCopyDir: (pluginName: string) => string | Promise<string>,
    options?: StagePluginOptions,
  ): Promise<StagePluginResult> {
    const reserved = new Set<string>(this.servers);
    for (const entry of this.entries.values()) {
      reserved.add(entry.mcpName);
    }
    if (options?.reservedServerNames !== undefined) {
      for (const name of options.reservedServerNames) reserved.add(name);
    }
    return stagePluginPackage(folderPath, createCopyDir, { reservedServerNames: reserved });
  }

  /** Returns whether this registry owns static Host toolsets backed by `Assertions`. */
  hasHostToolsets(): boolean {
    return this.assertions !== undefined;
  }

  private insertStdio(enableSupervision: boolean, toolsets: readonly StdioToolset[]): readonly ToolsetId[] {
    if (!enableSupervision && !this.stdioEnabled) {
      throw new BadToolset(
        'stdio_not_enabled',
        'stdio toolsets require initializing process supervision via Toolsets.withStdio',
      );
    }
    const nextServers = new Set(this.servers);
    const nextIds = [...this.idList];
    const staged: Array<{ readonly id: ToolsetId; readonly entry: ToolsetEntry }> = [];
    const seenNew = new Set<string>();

    for (const toolset of toolsets) {
      const id = assertToolsetId(toolset.id);
      if (this.entries.has(id) || seenNew.has(id)) {
        throw new BadToolset('id', `there are two toolsets with the id ${id}, or too many`, { value: id });
      }
      assertServerNameAvailable(toolset.server, nextServers);
      assertAbsolutePath(toolset.program, 'stdio program', true);
      if (toolset.cwd !== undefined) assertAbsolutePath(toolset.cwd, 'stdio cwd');
      const frozenEnv = validateExplicitEnv(toolset.env);
      const frozenArgs = Object.freeze([...(toolset.args ?? [])]);
      seenNew.add(id);
      nextIds.push(id);
      staged.push({
        id,
        entry: {
          kind: 'stdio',
          toolset: Object.freeze({
            id,
            server: toolset.server,
            program: toolset.program,
            args: frozenArgs,
            env: frozenEnv,
            ...(toolset.cwd === undefined ? {} : { cwd: toolset.cwd }),
            ...(toolset.gate === undefined ? {} : { gate: toolset.gate }),
          }),
          mcpName: toolset.server,
        },
      });
    }

    if (nextIds.length > CONFIGURED_TOOLSETS_MAX_ITEMS) {
      const last = nextIds.at(-1) ?? '';
      throw new BadToolset('id', `there are two toolsets with the id ${last}, or too many`, { value: last });
    }
    this.servers.clear();
    for (const server of nextServers) this.servers.add(server);
    this.idList = nextIds;
    if (enableSupervision) this.stdioEnabled = true;
    for (const { id, entry } of staged) {
      this.pluginAttachment?.plugins.reserveToolset(id, entry.mcpName);
      this.entries.set(id, entry);
    }
    return this.activeIds();
  }

  private insertRemote(store: RemoteMcpStore, toolsets: readonly RemoteToolset[]): readonly ToolsetId[] {
    const nextServers = new Set(this.servers);
    const nextIds = [...this.idList];
    const staged: Array<{ readonly id: ToolsetId; readonly entry: ToolsetEntry }> = [];
    const seenNew = new Set<string>();

    for (const toolset of toolsets) {
      const id = assertToolsetId(toolset.id);
      if (this.entries.has(id) || seenNew.has(id)) {
        throw new BadToolset('id', `there are two toolsets with the id ${id}, or too many`, { value: id });
      }
      let identity: { readonly name: string; readonly url: string } | undefined;
      try {
        identity = store.getServerIdentity(id);
      } catch (cause) {
        throw new BadToolset(
          'remote',
          `remote MCP toolset error: ${cause instanceof Error ? cause.message : String(cause)}`,
          { value: id, cause },
        );
      }
      if (identity === undefined) {
        throw new BadToolset('remote', `remote MCP server \`${id}\` is not registered in the store`, { value: id });
      }
      assertServerNameAvailable(identity.name, nextServers);
      seenNew.add(id);
      nextIds.push(id);
      staged.push({
        id,
        entry: {
          kind: 'remote',
          store,
          toolset: Object.freeze({ ...toolset, id }),
          mcpName: identity.name,
        },
      });
    }

    if (nextIds.length > CONFIGURED_TOOLSETS_MAX_ITEMS) {
      const last = nextIds.at(-1) ?? '';
      throw new BadToolset('id', `there are two toolsets with the id ${last}, or too many`, { value: last });
    }
    this.servers.clear();
    for (const server of nextServers) this.servers.add(server);
    this.idList = nextIds;
    for (const { id, entry } of staged) {
      this.pluginAttachment?.plugins.reserveToolset(id, entry.mcpName);
      this.entries.set(id, entry);
    }
    return this.activeIds();
  }
}
