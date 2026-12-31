/** The Host side of the settings bridge domain (`src/bridge/domains/settings.ts`). Owned by A5 #1809. */
import { isDeepStrictEqual } from 'node:util';
import {
  BadToolset,
  type OpenedDevice,
} from '@byok-sdk/device';
import type {
  McpToolsetConfig,
  McpToolsetRegistryStatus,
  McpToolsetReloadReceipt,
} from '@byok-sdk/runtime';
import {
  MODEL_CAPABILITIES,
  MODEL_FAMILIES,
  MODEL_RELATIVE_COSTS,
  MODEL_RELATIVE_SPEEDS,
  MODEL_TIERS,
  type ModelCapability,
  type ModelClassification,
  type ModelFamily,
  type ModelProfileOverlay,
  type ModelRelativeCost,
  type ModelRelativeSpeed,
  type ModelTier,
  QUOTA_ACCOUNTS,
  type QuotaAccount,
} from '../keys/model-profiles.ts';
import { collidingMcpToolsetServerName } from '@byok-sdk/wire';
import { BridgeError } from '../../bridge/protocol.ts';
import type { BotToolsetRefusal } from '../../bridge/domains/bot.ts';
import {
  type ClearProviderExhaustionParams, type DeviceParams, type ProviderConfiguration, type BotProviderSettings, type ThreadModelPick,
  type RemoveSkillParams, type RemoveToolsetParams, type SetProvidersParams,
  type SettingsMethods, type SkillFolderParams, type ToolsetMutationResult, type ToolsetRegistryView,
} from '../../bridge/domains/settings.ts';
import type { HostDomain, HostContext } from '../domains.ts';
import { deviceSettings, exportDiagnostics, type ReportHostState } from './device.ts';
import { changedToolsets, externalEffectRefusal, McpToolsetExternalEffectError } from './mcp-identify.ts';
import { daemonToolsets, isRecord, MCP_TOOLSETS_SCHEMA_VERSION, McpToolsetsDamagedError, mcpToolsetsStore } from './mcp-store.ts';
import type { DesktopMcpToolsetEntry, McpToolsetsFile, PluginEntrySource, SaveToolsetParams, ToolsetBot, ToolsetReferenceRefusal } from './types.ts';
import { DAMAGED_SKILLS_MESSAGE } from './skills-controller.ts';
import { SkillsDamagedError } from './skills-store.ts';
import type { OpenedPluginsStore } from '../plugins/store.ts';
import type { PermissionsController } from '../permissions/domain.ts';
import type { ConnectedServer } from '../permissions/tool-rules.ts';
import type { ToolConnections } from '../tools/connections.ts';
import { settingsFile, settingsStore, type DreamingSetting, type HostSettings, type NextPromptSetting } from './store.ts';

/** Validates optional `settings.device` params once at the Host boundary (`null` arrives from FFI when omitted). */
function deviceParams(params: unknown): DeviceParams {
  if (params === undefined || params === null) return {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new BridgeError('invalid_params', 'settings.device takes optional { checkAuth?: boolean }');
  }
  const value = params as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.some(key => key !== 'checkAuth') || (value.checkAuth !== undefined && typeof value.checkAuth !== 'boolean')) {
    throw new BridgeError('invalid_params', 'settings.device takes optional { checkAuth?: boolean }');
  }
  return value.checkAuth === undefined ? {} : { checkAuth: value.checkAuth };
}

/** The renderer's params are the untrusted boundary: validate once here and pass the typed value on. */
function dreamingParams(params: unknown): DreamingSetting {
  const value = params as { models?: unknown } | null;
  if (!Array.isArray(value?.models)
    || value.models.some(model => typeof model !== 'string' || model === '')
    || new Set(value.models).size !== value.models.length) {
    throw new BridgeError('invalid_params', 'settings.setDreaming needs { models: unique non-empty strings }');
  }
  return { models: value.models as string[] };
}

function nextPromptParams(params: unknown): NextPromptSetting {
  const value = params as { enabled?: unknown } | null;
  if (typeof value?.enabled !== 'boolean') throw new BridgeError('invalid_params', 'settings.setNextPrompt needs { enabled: boolean }');
  return { enabled: value.enabled };
}

function removeToolsetParams(params: unknown): RemoveToolsetParams {
  if (!isRecord(params) || typeof params.id !== 'string' || typeof params.expectedRevision !== 'string') {
    throw new BridgeError('invalid_params', 'Toolset mutations need { id: string, expectedRevision: string }');
  }
  return { id: params.id, expectedRevision: params.expectedRevision };
}

function noParams(params: unknown, method: string): void {
  if (params != null) throw new BridgeError('invalid_params', `${method} takes no params`);
}

function removeSkillParams(params: unknown): RemoveSkillParams {
  if (!isRecord(params) || typeof params.id !== 'string' || typeof params.expectedRevision !== 'string') {
    throw new BridgeError('invalid_params', 'Skill mutations need { id: string, expectedRevision: string }');
  }
  return { id: params.id, expectedRevision: params.expectedRevision };
}

function skillFolderParams(method: string, params: unknown): SkillFolderParams {
  const envelope = removeSkillParams(params);
  const { path } = params as Record<string, unknown>;
  if (typeof path !== 'string') {
    throw new BridgeError('invalid_params', `${method} needs { id: string, path: string, expectedRevision: string }`);
  }
  return { ...envelope, path };
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const methodFailed = (error: unknown): BridgeError => new BridgeError('method_failed', errorMessage(error));

function isEnumValue<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function checkKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new BridgeError('invalid_params', `${label} has unknown field ${JSON.stringify(key)}`);
  }
}

function capabilityList(value: unknown, label: string): ModelCapability[] {
  if (!Array.isArray(value) || !value.every(item => isEnumValue(MODEL_CAPABILITIES, item))) {
    throw new BridgeError('invalid_params', `${label} must be an array of valid model capabilities`);
  }
  return [...new Set(value)];
}

function parseClassification(value: unknown, label: string): ModelClassification {
  if (!isRecord(value)) throw new BridgeError('invalid_params', `${label} must be an object`);
  checkKeys(value, ['tier', 'capabilities', 'bestFor', 'family', 'quotaAccount', 'relativeSpeed', 'relativeCost'], label);
  if (!isEnumValue(MODEL_TIERS, value.tier)) throw new BridgeError('invalid_params', `${label}.tier must be "fast" or "deep"`);
  const capabilities = capabilityList(value.capabilities, `${label}.capabilities`);
  if (value.bestFor !== undefined && typeof value.bestFor !== 'string') throw new BridgeError('invalid_params', `${label}.bestFor must be a string`);
  if (value.family !== undefined && !isEnumValue(MODEL_FAMILIES, value.family)) throw new BridgeError('invalid_params', `${label}.family is invalid`);
  if (value.quotaAccount !== undefined && !isEnumValue(QUOTA_ACCOUNTS, value.quotaAccount)) throw new BridgeError('invalid_params', `${label}.quotaAccount is invalid`);
  if (value.relativeSpeed !== undefined && !isEnumValue(MODEL_RELATIVE_SPEEDS, value.relativeSpeed)) throw new BridgeError('invalid_params', `${label}.relativeSpeed is invalid`);
  if (value.relativeCost !== undefined && !isEnumValue(MODEL_RELATIVE_COSTS, value.relativeCost)) throw new BridgeError('invalid_params', `${label}.relativeCost is invalid`);
  return {
    tier: value.tier,
    capabilities,
    ...(value.bestFor === undefined ? {} : { bestFor: value.bestFor }),
    ...(value.family === undefined ? {} : { family: value.family as ModelFamily }),
    ...(value.quotaAccount === undefined ? {} : { quotaAccount: value.quotaAccount as QuotaAccount }),
    ...(value.relativeSpeed === undefined ? {} : { relativeSpeed: value.relativeSpeed as ModelRelativeSpeed }),
    ...(value.relativeCost === undefined ? {} : { relativeCost: value.relativeCost as ModelRelativeCost }),
  };
}

function parseOverlay(value: unknown, label: string): ModelProfileOverlay {
  if (!isRecord(value)) throw new BridgeError('invalid_params', `${label} must be an object`);
  checkKeys(value, ['enabled', 'priority', 'tier', 'addCapabilities', 'removeCapabilities', 'note', 'classification', 'unavailable'], label);
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new BridgeError('invalid_params', `${label}.enabled must be a boolean`);
  if (value.priority !== undefined && (typeof value.priority !== 'number' || !Number.isFinite(value.priority))) {
    throw new BridgeError('invalid_params', `${label}.priority must be a finite number`);
  }
  if (value.tier !== undefined && !isEnumValue(MODEL_TIERS, value.tier)) throw new BridgeError('invalid_params', `${label}.tier must be "fast" or "deep"`);
  const addCapabilities = value.addCapabilities === undefined ? undefined : capabilityList(value.addCapabilities, `${label}.addCapabilities`);
  const removeCapabilities = value.removeCapabilities === undefined ? undefined : capabilityList(value.removeCapabilities, `${label}.removeCapabilities`);
  if (value.note !== undefined && typeof value.note !== 'string') throw new BridgeError('invalid_params', `${label}.note must be a string`);
  if (value.unavailable !== undefined && typeof value.unavailable !== 'boolean') throw new BridgeError('invalid_params', `${label}.unavailable must be a boolean`);
  const classification = value.classification === undefined ? undefined : parseClassification(value.classification, `${label}.classification`);
  return {
    ...(value.enabled === undefined ? {} : { enabled: value.enabled }),
    ...(value.priority === undefined ? {} : { priority: value.priority }),
    ...(value.tier === undefined ? {} : { tier: value.tier as ModelTier }),
    ...(addCapabilities === undefined ? {} : { addCapabilities }),
    ...(removeCapabilities === undefined ? {} : { removeCapabilities }),
    ...(value.note === undefined ? {} : { note: value.note }),
    ...(classification === undefined ? {} : { classification }),
    ...(value.unavailable === undefined ? {} : { unavailable: value.unavailable }),
  };
}

function parseThreadModel(value: unknown, label: string): ThreadModelPick {
  if (!isRecord(value)) throw new BridgeError('invalid_params', `${label} must be an object`);
  checkKeys(value, ['model', 'effort'], label);
  if (typeof value.model !== 'string' || value.model === '') throw new BridgeError('invalid_params', `${label}.model must be a non-empty string`);
  if (value.effort !== undefined && (typeof value.effort !== 'string' || value.effort === '')) {
    throw new BridgeError('invalid_params', `${label}.effort must be a non-empty string`);
  }
  return { model: value.model, ...(value.effort === undefined ? {} : { effort: value.effort }) };
}

/** App defaults (`bots` allowed) or one Bot's override (`threadModel` allowed: the composer pick is per conversation). */
function parseProviderSettings(value: unknown, label: string, allowBots: boolean): ProviderConfiguration | BotProviderSettings {
  if (!isRecord(value)) throw new BridgeError('invalid_params', `${label} must be an object`);
  checkKeys(value, allowBots ? ['coordinator', 'overlays', 'bots'] : ['coordinator', 'overlays', 'threadModel'], label);
  if (value.coordinator !== undefined && (typeof value.coordinator !== 'string' || value.coordinator === '')) {
    throw new BridgeError('invalid_params', `${label}.coordinator must be a non-empty string`);
  }
  let overlays: Record<string, ModelProfileOverlay> | undefined;
  if (value.overlays !== undefined) {
    if (!isRecord(value.overlays)) throw new BridgeError('invalid_params', `${label}.overlays must be an object`);
    overlays = {};
    for (const [key, entry] of Object.entries(value.overlays)) {
      if (key === '') throw new BridgeError('invalid_params', `${label}.overlays keys must be non-empty`);
      overlays[key] = parseOverlay(entry, `${label}.overlays[${JSON.stringify(key)}]`);
    }
  }
  const threadModel = allowBots || value.threadModel === undefined ? undefined : parseThreadModel(value.threadModel, `${label}.threadModel`);
  let bots: Record<string, BotProviderSettings> | undefined;
  if (allowBots && value.bots !== undefined) {
    if (!isRecord(value.bots)) throw new BridgeError('invalid_params', `${label}.bots must be an object`);
    bots = {};
    for (const [botId, entry] of Object.entries(value.bots)) {
      if (botId === '') throw new BridgeError('invalid_params', `${label}.bots keys must be non-empty`);
      bots[botId] = parseProviderSettings(entry, `${label}.bots[${JSON.stringify(botId)}]`, false);
    }
  }
  return {
    ...(value.coordinator === undefined ? {} : { coordinator: value.coordinator }),
    ...(overlays === undefined ? {} : { overlays }),
    ...(bots === undefined ? {} : { bots }),
    ...(threadModel === undefined ? {} : { threadModel }),
  };
}

/** @throws {BridgeError} */
export const providerConfiguration = (value: unknown): ProviderConfiguration =>
  parseProviderSettings(value, 'configuration', true) as ProviderConfiguration;

function setProvidersParams(params: unknown): SetProvidersParams {
  if (!isRecord(params) || Object.keys(params).length !== 1 || !Object.hasOwn(params, 'configuration')) {
    throw new BridgeError('invalid_params', 'settings.setProviders needs { configuration: ProviderConfiguration }');
  }
  return { configuration: providerConfiguration(params.configuration) };
}

function clearProviderExhaustionParams(params: unknown): ClearProviderExhaustionParams {
  if (!isRecord(params) || Object.keys(params).length !== 2
    || typeof params.deviceId !== 'string' || params.deviceId === ''
    || typeof params.provider !== 'string' || params.provider === '') {
    throw new BridgeError('invalid_params', 'settings.clearProviderExhaustion needs { deviceId: string, provider: string }');
  }
  return { deviceId: params.deviceId, provider: params.provider };
}

type PolicyBot = ToolsetBot & { readonly archived: boolean; readonly toolsets?: readonly string[] };

export interface ToolsetUsePolicy {
  bots(): readonly PolicyBot[];
  /** The turns that run now, each with the toolsets that it started with. */
  running(): Promise<readonly { readonly botId: string; readonly toolsets: readonly string[] }[]>;
}

class ToolsetReferenceError extends Error {
  constructor(readonly code: ToolsetReferenceRefusal['code'], readonly bots: readonly ToolsetBot[], reason: string) {
    super(`${reason}: ${bots.map(({ name }) => name).join(', ')}`);
    this.name = 'ToolsetReferenceError';
  }
}

function hasConnection(config: unknown): boolean {
  return isRecord(config) && isRecord(config.mcpServers)
    && Object.values(config.mcpServers).some(server => isRecord(server) && 'connectionId' in server);
}

/** The server names of a stored config that the SDK may not have validated yet. */
function serverNames(config: unknown): string[] {
  return isRecord(config) && isRecord(config.mcpServers) ? Object.keys(config.mcpServers) : [];
}

/**
 * The first user toolset that uses a reserved id or server name. It compares one toolset at a time, because two user
 * toolsets may share a server name while no Bot selects both.
 */
export function reservedToolsetConflict({ toolsets }: McpToolsetsFile, reserved: readonly string[]): string | undefined {
  return Object.entries(toolsets).find(([id, { config }]) =>
    reserved.includes(id) || collidingMcpToolsetServerName([reserved, serverNames(config)]) !== undefined)?.[0];
}

function registryCollision(registry: McpToolsetsFile, ids: readonly string[]): string | undefined {
  return collidingMcpToolsetServerName(ids.map(id => serverNames(registry.toolsets[id]?.config)));
}

class ToolsetReservedError extends Error {
  readonly code = 'mcp_toolset_reserved_server' as const;
}

/** Owns the Host registry file and serializes registry and roster mutations. */
export class McpToolsetsController {
  private pending: Promise<void> = Promise.resolve();
  private committedStatus: McpToolsetRegistryStatus;
  private policy?: ToolsetUsePolicy;

  constructor(
    private readonly daemon: Pick<OpenedDevice, 'status' | 'reloadMcpToolsets'>,
    private readonly store: ReturnType<typeof mcpToolsetsStore>,
    private current: McpToolsetsFile,
    private readonly changed: () => void,
    private readonly plugins: Pick<OpenedPluginsStore, 'isDisabled' | 'hasPluginServer' | 'serverUrl'>,
    /** The ids of `DeviceEngineOptions.hostReservedToolsets`, which every model template requires. They are never in the file. */
    readonly reservedIds: readonly string[],
    private readonly selectableProducts: readonly { id: string; label: string; description?: string }[] = [],
    private readonly lockedNames: readonly string[] = reservedIds,
    readonly defaultToolsetIds: readonly string[] = [],
    /** Owns every entry with a `connectionId`; without it the library holds none. */
    private readonly connections?: Pick<ToolConnections, 'disconnect' | 'revisionOf'>,
    /** Owns the decisions on the library's tools, which end when a toolset leaves the library. */
    private readonly permissions?: Pick<PermissionsController, 'forgetToolsets'>,
  ) {
    this.committedStatus = daemon.status().toolsets;
  }

  private isEntryDisabled(entry: DesktopMcpToolsetEntry | undefined): boolean {
    return entry?.source !== undefined && this.plugins.isDisabled(entry.source.plugin);
  }
  hasToolset(id: string): boolean { return Object.hasOwn(this.current.toolsets, id); }
  isLockedName(name: string): boolean { return this.lockedNames.includes(name); }
  /** True when `id` is in the library under `plugin` with a `connectionId` matching `url` (defaults to the plugin record). */
  isPluginToolsetCurrent(plugin: string, id: string, url = this.plugins.serverUrl(plugin, id)): boolean {
    if (url === undefined) return false;
    const entry = this.current.toolsets[id];
    if (entry?.source?.plugin !== plugin) return false;
    const server = entry.config.mcpServers[id];
    return server !== undefined && 'connectionId' in server && server.connectionId === this.connections?.revisionOf(id, url);
  }
  /** True when `id` belongs to a plugin that is off, has a stale connectionId, or names an installed plugin's server not in the library. */
  isPluginToolsetUnavailable(id: string): boolean {
    const entry = this.current.toolsets[id];
    return entry !== undefined
      ? (this.isEntryDisabled(entry) || (entry.source !== undefined && !this.isPluginToolsetCurrent(entry.source.plugin, id)))
      : this.plugins.hasPluginServer(id);
  }

  ownedByPlugin(plugin: string): readonly { readonly id: string; readonly connectionId?: string }[] {
    return Object.entries(this.current.toolsets)
      .filter(([, entry]) => entry.source?.plugin === plugin)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, { config }]) => {
        const server = config.mcpServers[id];
        return server && 'connectionId' in server ? { id, connectionId: server.connectionId } : { id };
      });
  }

  async runningUsersOfLocked(ids: readonly string[]): Promise<ToolsetBot[]> {
    const target = new Set(ids);
    if (target.size === 0) return [];
    const policy = this.usePolicy();
    const names = new Map(policy.bots().map(({ id, name }) => [id, name]));
    const users = new Set((await policy.running()).filter(({ toolsets }) => toolsets.some(id => target.has(id))).map(({ botId }) => botId));
    return [...users].map(id => ({ id, name: names.get(id) ?? id }));
  }

  syncDisabledPluginsLocked(): void {
    const receipt = this.daemon.reloadMcpToolsets(daemonToolsets(this.current, this.plugins.isDisabled), this.daemon.status().toolsets.revision);
    this.publish(this.current, receipt);
  }

  async removePluginToolsetsLocked(plugin: string, onlyIds?: readonly string[]): Promise<void> {
    const filter = onlyIds ? new Set(onlyIds) : undefined;
    const entries = Object.entries(this.current.toolsets).filter(([id, entry]) => !(entry.source?.plugin === plugin && (!filter || filter.has(id))));
    if (entries.length === Object.keys(this.current.toolsets).length) return;
    await this.install({ schemaVersion: MCP_TOOLSETS_SCHEMA_VERSION, toolsets: Object.fromEntries(entries) }, this.daemon.status().toolsets.revision, true, { skipUnusedCheck: true });
  }

  bindPolicy(policy: ToolsetUsePolicy): void {
    if (this.policy) throw new Error('MCP toolset policy is already bound');
    this.policy = policy;
  }

  private usePolicy(): ToolsetUsePolicy {
    if (!this.policy) throw new Error('MCP toolset policy is not bound');
    return this.policy;
  }

  /** Keep the registry fixed while a Bot selection is admitted and its roster is committed. */
  exclusive<T>(run: () => T | Promise<T>): Promise<T> {
    const result = this.pending.then(run);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private revisionConflict(expectedRevision: string | undefined, sdkRevision: string):
    (BotToolsetRefusal & { readonly code: 'mcp_toolset_revision_conflict' }) | undefined {
    if ((expectedRevision === undefined || expectedRevision === this.committedStatus.revision) && sdkRevision === this.committedStatus.revision) return undefined;
    return { ok: false, code: 'mcp_toolset_revision_conflict', message: 'The MCP toolset registry changed. Reload it and try again.' };
  }

  get selectableProductIds(): readonly string[] {
    return this.selectableProducts.map(({ id }) => id);
  }

  /** Selectable toolset ids currently committed for Bots: product selectable ids first, then enabled saved custom toolsets. */
  botToolsetIds(): readonly string[] {
    return [
      ...this.selectableProductIds,
      ...Object.keys(this.current.toolsets).filter(id => !this.isEntryDisabled(this.current.toolsets[id])).sort(),
    ];
  }

  /** Committed custom user MCP toolsets for binding-digest and dry-run evaluation. */
  savedToolsets(): Readonly<Record<string, McpToolsetConfig>> {
    return daemonToolsets(this.current, this.plugins.isDisabled);
  }

  /** Validate the effective selection while holding the registry mutex. */
  checkBotToolsets(ids: readonly string[], expectedRevision?: string): BotToolsetRefusal | undefined {
    const conflict = this.revisionConflict(expectedRevision, this.daemon.status().toolsets.revision);
    if (conflict) return conflict;
    for (const id of ids) {
      if (!this.selectableProducts.some(product => product.id === id)
        && !Object.hasOwn(this.current.toolsets, id)
        && !this.isPluginToolsetUnavailable(id)) {
        throw new Error(`MCP toolset ${id} is not available for Bots`);
      }
    }
    const collision = registryCollision(this.current, ids);
    if (collision !== undefined) {
      return { ok: false, code: 'mcp_toolset_server_name_collision', message: `Selected toolsets share server name ${JSON.stringify(collision)}` };
    }
    return undefined;
  }

  private async assertUnused(next: McpToolsetsFile, bots: readonly PolicyBot[]): Promise<void> {
    const withdrawn = new Set(Object.keys(this.current.toolsets).filter(id => !Object.hasOwn(next.toolsets, id)));
    if (withdrawn.size === 0) return;
    const usesWithdrawn = (ids: readonly string[]) => ids.some(id => withdrawn.has(id));
    const users = new Set(bots.filter(bot => !bot.archived && usesWithdrawn(bot.toolsets ?? [])).map(bot => bot.id));
    for (const { botId, toolsets } of await this.usePolicy().running()) {
      if (usesWithdrawn(toolsets)) users.add(botId);
    }
    if (users.size > 0) {
      const names = new Map(bots.map(({ id, name }) => [id, name]));
      const referenced = [...users].map(id => ({ id, name: names.get(id) ?? id }));
      throw new ToolsetReferenceError('mcp_toolset_in_use', referenced, 'MCP toolsets are in use by these Bots');
    }
  }

  private assertSavedSelections(next: McpToolsetsFile, bots: readonly PolicyBot[]): void {
    const affected = bots.filter(bot => !bot.archived && registryCollision(next, bot.toolsets ?? []) !== undefined)
      .map(({ id, name }) => ({ id, name }));
    if (affected.length > 0) {
      throw new ToolsetReferenceError('mcp_toolset_server_name_collision', affected, 'MCP toolset server names collide for these Bots');
    }
  }

  /** Mirrors live observations only while the daemon is on the committed definitions. */
  private status(): McpToolsetRegistryStatus {
    const live = this.daemon.status().toolsets;
    if (live.revision === this.committedStatus.revision) this.committedStatus = live;
    return this.committedStatus;
  }

  /** The library's servers by name. A name that two toolsets use stands for neither, so its tools keep asking. */
  connectedServers(): ConnectedServer[] {
    const servers = this.status().toolsets.flatMap(({ id, definitionRevision, observedTools }) =>
      serverNames(this.current.toolsets[id]?.config).map(server =>
        ({ toolsetId: id, server, definitionRevision, tools: observedTools?.servers[server] ?? [] })));
    return servers.filter(({ server }) => servers.filter(other => other.server === server).length === 1);
  }

  private view(): ToolsetRegistryView {
    const bots = this.usePolicy().bots().filter(bot => !bot.archived);
    const status = this.status();
    return {
      revision: status.revision,
      ...(this.selectableProducts.length ? { productToolsets: this.selectableProducts.map(({ id, label, description }) => ({
        id, label, ...(description === undefined ? {} : { description })
      })) } : {}),
      toolsets: status.toolsets.map(({ id, definitionRevision, observation, observedTools }) => {
        const { config, source } = this.current.toolsets[id]!;
        const { state, ...details } = observation ?? { state: 'unobserved' as const };
        return {
          id, definitionRevision, lifecycle: state, ...details,
          ...(hasConnection(config) ? { connection: true } : {}),
          ...(source === undefined ? {} : { source }),
          servers: Object.entries(config.mcpServers).map(([name, server]) => 'connectionId' in server
            ? { name, command: '', args: [], approveTools: [] }
            : { name, command: server.command, args: server.args ?? [], approveTools: server.approveTools ?? [] }),
          observedTools: observedTools ?? null,
          usedByBots: bots.filter(bot => bot.toolsets?.includes(id)).map(({ id, name }) => ({ id, name })),
        };
      }),
    };
  }

  private publish(next: McpToolsetsFile, receipt: McpToolsetReloadReceipt): ToolsetRegistryView {
    const changed = receipt.changed || !isDeepStrictEqual(this.current, next);
    this.current = next;
    this.committedStatus = { revision: receipt.revision, toolsets: receipt.toolsets };
    if (changed) this.changed();
    return this.view();
  }

  toolsets(): Promise<ToolsetRegistryView> {
    // A read cannot observe an SDK revision whose file commit is still in flight.
    return this.exclusive(() => this.view());
  }

  saveToolset({ id, config, source, expectedRevision }: SaveToolsetParams): Promise<ToolsetMutationResult> {
    return this.exclusive(() => {
      const existingOwner = this.current.toolsets[id]?.source;
      if (existingOwner !== undefined && existingOwner.plugin !== source?.plugin) {
        return {
          ok: false, code: 'mcp_toolset_owned_by_plugin',
          message: `MCP toolset ${JSON.stringify(id)} is managed by plugin ${JSON.stringify(existingOwner.plugin)}`,
        };
      }
      // A new non-plugin toolset cannot take the name of an installed plugin's server (prevents id reuse onto Bots).
      if (source === undefined && !Object.hasOwn(this.current.toolsets, id) && this.plugins.hasPluginServer(id)) {
        return {
          ok: false, code: 'mcp_toolset_reserved_server',
          message: `MCP toolset ${JSON.stringify(id)} uses a server name reserved by an installed plugin`,
        };
      }
      // Its plugin can be turned off or removed while a sign-in is being saved.
      if (source !== undefined && this.plugins.isDisabled(source.plugin)) {
        return { ok: false, code: 'mcp_toolset_owned_by_plugin', message: `Plugin ${JSON.stringify(source.plugin)} is off or not installed` };
      }
      const entry: DesktopMcpToolsetEntry = source === undefined ? { config } : { config, source };
      const toolsets = { ...this.current.toolsets, [id]: entry };
      return this.commit({ schemaVersion: MCP_TOOLSETS_SCHEMA_VERSION, toolsets }, expectedRevision);
    });
  }

  removeToolset({ id, expectedRevision }: RemoveToolsetParams): Promise<ToolsetMutationResult> {
    return this.exclusive(() => {
      if (this.lockedNames.includes(id)) {
        return { ok: false, code: 'mcp_toolset_reserved_server', message: 'This app reserves that MCP toolset id or server name' };
      }
      const owner = this.current.toolsets[id]?.source;
      if (owner !== undefined) {
        return {
          ok: false, code: 'mcp_toolset_owned_by_plugin',
          message: `MCP toolset ${JSON.stringify(id)} is managed by plugin ${JSON.stringify(owner.plugin)}`,
        };
      }
      const toolsets = { ...this.current.toolsets };
      delete toolsets[id];
      return this.commit({ schemaVersion: MCP_TOOLSETS_SCHEMA_VERSION, toolsets }, expectedRevision);
    });
  }

  private async commit(next: McpToolsetsFile, expectedRevision: string): Promise<ToolsetMutationResult> {
    const sdkRevision = this.daemon.status().toolsets.revision;
    const conflict = this.revisionConflict(expectedRevision, sdkRevision);
    if (conflict) return conflict;
    try {
      return { ok: true, registry: await this.install(next, sdkRevision, true) };
    } catch (error) {
      if (error instanceof ToolsetReferenceError) {
        return { ok: false, code: error.code, message: error.message, bots: error.bots };
      }
      if (error instanceof ToolsetReservedError || error instanceof BadToolset || error instanceof McpToolsetExternalEffectError) {
        return { ok: false, code: error.code, message: error.message };
      }
      if (error instanceof Error && (
        error.name === 'McpToolsetValidationError'
        || error.name === 'McpToolsetRevisionConflictError'
        || error.name === 'McpToolsetDefinitionRevisionConflictError'
      ) && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
        return { ok: false, code: (error as { code: string }).code, message: error.message };
      }
      throw methodFailed(error);
    }
  }

  private async install(
    next: McpToolsetsFile,
    sdkRevision: string,
    persist: boolean,
    options?: { readonly skipUnusedCheck?: boolean },
  ): Promise<ToolsetRegistryView> {
    const conflict = reservedToolsetConflict(next, this.lockedNames);
    if (conflict !== undefined) {
      throw new ToolsetReservedError(`MCP toolset ${JSON.stringify(conflict)} uses an id or a server name that this app reserves`);
    }
    const policy = this.usePolicy();
    const bots = policy.bots();
    if (!options?.skipUnusedCheck) await this.assertUnused(next, bots);
    this.assertSavedSelections(next, bots);
    // A reviewed connection cannot be silently replaced by a command or attached to an existing Bot by id reuse.
    const changed = changedToolsets(this.current, next);
    for (const [id, entry] of Object.entries(changed)) {
      const prior = this.current.toolsets[id];
      if (prior && (hasConnection(prior.config) || hasConnection(entry.config))) {
        throw new ToolsetReservedError('Remove the existing toolset before replacing it');
      }
    }
    // Identify only what changed: every toolset already installed passed this check at start or when it was saved.
    const externalEffect = await externalEffectRefusal(changed);
    if (externalEffect) throw externalEffect;
    // Before the removal: a crash may leave a toolset that asks again, never the decisions of one that is gone. Only the
    // daemon can still refuse from here on, for a file edited by hand; then the tools it dropped ask again.
    const withdrawn = Object.keys(this.current.toolsets).filter(id => !Object.hasOwn(next.toolsets, id));
    if (withdrawn.length > 0) await this.permissions?.forgetToolsets(withdrawn);
    const receipt = this.daemon.reloadMcpToolsets(daemonToolsets(next, this.plugins.isDisabled), sdkRevision);
    try {
      if (persist) await this.store.write(next);
    } catch (error) {
      try {
        this.daemon.reloadMcpToolsets(daemonToolsets(this.current, this.plugins.isDisabled), receipt.revision);
      } catch (rollbackError) {
        throw methodFailed(`MCP toolsets commit failed: ${errorMessage(error)}. Rollback failed: ${errorMessage(rollbackError)}`);
      }
      throw error;
    }
    const previous = this.current;
    const view = this.publish(next, receipt);
    let firstError: unknown;
    for (const [id, { config }] of Object.entries(previous.toolsets)) {
      if (Object.hasOwn(next.toolsets, id)) continue;
      for (const server of Object.values(config.mcpServers)) {
        if (!('connectionId' in server)) continue;
        try { await this.connections?.disconnect(id, server.connectionId); }
        catch (error) { firstError ??= error; }
      }
    }
    if (firstError !== undefined) throw firstError;
    return view;
  }

  reloadToolsets(): Promise<ToolsetRegistryView> {
    return this.exclusive(async () => {
      try {
        const next = await this.store.read();
        return await this.install(next, this.daemon.status().toolsets.revision, false);
      } catch (error) {
        // A file over a limit, or one that uses a reserved name, is not damaged.
        if (error instanceof Error && error.name === 'McpToolsetValidationError' && 'code' in error) {
          const code = (error as { code?: unknown }).code;
          if (code !== 'mcp_toolset_limit_exceeded' && code !== 'mcp_toolset_reserved_server') {
            throw methodFailed(new McpToolsetsDamagedError(this.store.file, error.message, error));
          }
        }
        throw methodFailed(error);
      }
    });
  }
}

export async function createSettingsDomain(context: HostContext): Promise<HostDomain<SettingsMethods>> {
  const store = settingsStore(settingsFile(context.hostStorageRoot));
  // A damaged settings file stops the Host at start, not at the first read.
  await store.read();
  const device = deviceSettings(context.daemon, context.daemonConfig, context.adapters, {
    ...(context.shutdownSignal === undefined ? {} : { shutdownSignal: context.shutdownSignal }),
  });
  const applied = async (settings: HostSettings): Promise<HostSettings> => {
    await context.bots.applySettings(settings);
    return settings;
  };
  return {
    handlers: {
      'settings.device': async params => device.device(deviceParams(params)),
      'settings.get': () => store.read(),
      'settings.setDreaming': async params => applied(await store.setDreaming(dreamingParams(params))),
      'settings.setNextPrompt': async params => applied(await store.setNextPrompt(nextPromptParams(params))),
      'settings.exportDiagnostics': () => {
        // A daemon that halted after the Host composed keeps these handlers: the report says so, with the halt reason.
        const lifecycle = context.daemon.status().lifecycle;
        const host: ReportHostState = lifecycle.phase === 'halted'
          ? { state: 'stopped', reason: `Daemon halted: ${lifecycle.reason}`, storeRefused: false }
          : { state: 'running' };
        return exportDiagnostics(context.hostStorageRoot, context.daemonConfig, { reportsDir: context.reportsDir, host });
      },
      'settings.toolsets': () => context.mcpToolsets.toolsets(),
      'settings.removeToolset': async params => context.mcpToolsets.removeToolset(removeToolsetParams(params)),
      'settings.reloadToolsets': () => context.mcpToolsets.reloadToolsets(),
      'settings.skills': async params => {
        noParams(params, 'settings.skills');
        return context.skills.list();
      },
      'settings.addSkillFolder': async params => context.skills.add(skillFolderParams('settings.addSkillFolder', params)),
      'settings.locateSkill': async params => context.skills.locate(skillFolderParams('settings.locateSkill', params)),
      'settings.removeSkill': async params => context.skills.remove(removeSkillParams(params)),
      'settings.reloadSkills': async params => {
        noParams(params, 'settings.reloadSkills');
        try {
          return await context.skills.reload();
        } catch (error) {
          if (error instanceof SkillsDamagedError) throw new Error(DAMAGED_SKILLS_MESSAGE, { cause: error });
          throw error;
        }
      },
      'settings.providers': params => {
        noParams(params, 'settings.providers');
        return context.bots.providers.view();
      },
      'settings.setProviders': async params => {
        const { configuration } = setProvidersParams(params);
        return context.bots.providers.setConfiguration(configuration);
      },
      'settings.clearProviderExhaustion': async params => {
        const { deviceId, provider } = clearProviderExhaustionParams(params);
        return context.bots.providers.clearExhaustion(deviceId, provider);
      },
    },
  };
}
