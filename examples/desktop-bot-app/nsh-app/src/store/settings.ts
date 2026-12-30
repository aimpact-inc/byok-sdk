import { resource, signal } from "nsh";
import type {
  LoginItemView,
  RemoveSkillParams,
  RemoveToolsetParams,
  SkillFolderParams,
  SkillsLibraryView,
  SkillsMutationResult,
  ToolsetMutationResult,
  ToolsetRegistryView,
} from "../../../src/bridge/domains/settings.ts";
import type {
  CatalogInstallItem,
  CatalogInstallKind,
  ToolsAddResult,
  ToolsCatalogView,
  ToolsConnectParams,
  ToolsConnectResult,
  ToolsImportResult,
  ToolsPrepareAddressParams,
  ToolsPrepareAddressResult,
  ToolsScanView,
} from "../../../src/bridge/domains/tools.ts";
import type { BotMemory } from "../../../src/host/conversation/types.ts";
import type {
  DeviceParams,
  DeviceView,
  DreamingSetting,
  HostSettings,
  NextPromptSetting,
  ProviderConfiguration,
  ProvidersView,
} from "../../../src/host/settings/types.ts";
import type {
  PluginsAddFolderResult, PluginsListView, PluginsPrepareServerParams, PluginsPrepareServerResult, PluginsRemoveResult,
  PluginsSetEnabledParams, PluginsSetEnabledResult,
} from "../../../src/bridge/domains/plugins.ts";
import { bridge } from "../bridge.ts";
import { t } from "../i18n.ts";
import { botMemory } from "./bot.ts";
import { hostReady, stateHintCount } from "./host.ts";
import { route } from "./navigation.ts";

const providersReloadSignal = signal(0);
const dreamingSavingSignal = signal(false);

let dreamingSaveInFlight: Promise<HostSettings> | null = null;

/**
 * The AIs this computer can give a Bot's tasks to (ADR-064 D3–D6): each model's name, the owner's order and choices, and
 * which are out of quota. Loaded once the Host is ready, again on `reloadProvidersView`, and on each state hint while
 * Settings shows. Thread rows read the names from it. Null where the Host answers none.
 */
export const providersView = resource(
  () => (hostReady() ? { tick: providersReloadSignal() + (route().mode === "settings" ? stateHintCount() : 0) } : false),
  async (): Promise<ProvidersView | null> => await bridge.call("settings.providers", undefined),
);

/** Reads `settings.providers` again (Retry). */
export function reloadProvidersView(): void {
  providersReloadSignal.update((n) => n + 1);
}

/** Saves the owner's AI order and choices (`settings.setProviders`); the Host answers the new view. */
export async function saveProviders(configuration: ProviderConfiguration): Promise<void> {
  providersView.mutate(await bridge.call("settings.setProviders", { configuration }));
}

/**
 * The composer's model pick for `botId`'s new threads (ADR-064 D6): a model inside the harness of the Bot's coordinator,
 * with an optional effort, or null for "auto". The Host refuses a model in another harness, so main's own session and
 * cache never move.
 */
export async function setThreadModel(botId: string, pick: { model: string; effort?: string } | null): Promise<void> {
  const view = providersView();
  if (!view) throw new Error("The AI list is not loaded yet");
  const { threadModel: _old, ...rest } = view.configuration.bots?.[botId] ?? {};
  const bot = pick === null ? rest : { ...rest, threadModel: pick };
  await saveProviders({ ...view.configuration, bots: { ...view.configuration.bots, [botId]: bot } });
}

/** The composer's current pick for `botId`'s new threads; undefined means "auto". */
export function threadModel(botId: string): { model: string; effort?: string } | undefined {
  return providersView()?.configuration.bots?.[botId]?.threadModel;
}

/** Lets an AI that ran out of quota take tasks again before its reset (`settings.clearProviderExhaustion`). */
export async function clearProviderExhaustion(deviceId: string, provider: string): Promise<void> {
  providersView.mutate(await bridge.call("settings.clearProviderExhaustion", { deviceId, provider }));
}

/** An AI's name by its model key; one this computer no longer lists reads as "an AI", never its key. */
export function providerLabel(key: string): string {
  return providersView()?.models.find((model) => model.id === key)?.label ?? t("threads.ai.unknown");
}

/** Reads the daemon's status and the SDK doctor (`settings.device`). Pass `{ checkAuth: true }` to re-probe login state. */
export async function readDevice(params?: DeviceParams): Promise<DeviceView> {
  return await bridge.call("settings.device", params);
}

/** Reads the Host settings (`settings.get`). */
export async function readHostSettings(): Promise<HostSettings> {
  return await bridge.call("settings.get", undefined);
}

/** True while a dreaming save runs; kept across section switches, so a remounted Settings sees it too. */
export const dreamingSaving = () => dreamingSavingSignal();

/** Saves which AI tidies the memory of the Bots (`settings.setDreaming`). */
export async function saveDreaming(setting: DreamingSetting): Promise<HostSettings> {
  const saving = bridge.call("settings.setDreaming", setting);
  dreamingSaveInFlight = saving;
  dreamingSavingSignal.set(true);
  try {
    return await saving;
  } finally {
    dreamingSaveInFlight = null;
    dreamingSavingSignal.set(false);
  }
}

/** Whether a Bot tidies its memory each night, and when. */
export type TidyNight = BotMemory["schedule"];

/**
 * Turns the nightly tidying of a Bot's memory on or off, or changes its time (`bot.setDreaming`). The answer is the
 * Bot's memory with the new time, so the settings show it without another read.
 */
export async function setBotDreaming(botId: string, { on, hour, minute, tz }: TidyNight): Promise<void> {
  const memory = await bridge.call("bot.setDreaming", { botId, on, hour, minute, timeZone: tz });
  if (botMemory()?.botId === botId) botMemory.mutate({ botId, memory });
}

/** Turns the nightly tidying on for a Bot that was just created, at the usual time, which the Host knows. */
export async function startBotDreaming(botId: string): Promise<void> {
  const { schedule } = await bridge.call("bot.memory", { botId });
  await setBotDreaming(botId, { ...schedule, on: true });
}

/** Saves the next-message switch; the Host applies it from the next Turn on (`settings.setNextPrompt`). */
export async function saveNextPrompt(setting: NextPromptSetting): Promise<HostSettings> {
  return await bridge.call("settings.setNextPrompt", setting);
}

/**
 * Resolves once no dreaming save runs. A `settings.get` waits for it: the Host serves both at once and renames the
 * file last, so a read during a save can return the value before it, and the save's reply belongs to a form that a
 * Refresh or a section switch already replaced. The save's own outcome reaches the form that started it.
 */
export async function dreamingSaveSettled(): Promise<void> {
  if (dreamingSaveInFlight !== null) {
    await Promise.allSettled([dreamingSaveInFlight]);
  }
}

/** Export problem report (`settings.exportDiagnostics`): to the user's Downloads when it exists, else the Host's folder. */
export async function exportDiagnostics(): Promise<{ path: string; inReports: boolean }> {
  return await bridge.call("settings.exportDiagnostics", undefined);
}

export function readToolsets(): Promise<ToolsetRegistryView> {
  return bridge.call("settings.toolsets", undefined);
}

export function reloadToolsets(): Promise<ToolsetRegistryView> {
  return bridge.call("settings.reloadToolsets", undefined);
}

export function removeToolset(params: RemoveToolsetParams): Promise<ToolsetMutationResult> {
  return bridge.call("settings.removeToolset", params);
}

export function readSkills(): Promise<SkillsLibraryView> {
  return bridge.call("settings.skills", undefined);
}

/** #2896: the skills and tools the person's own Claude and Codex already have. */
export function scanAgentTools(): Promise<ToolsScanView | null> {
  return bridge.call("tools.scan", undefined);
}

export function importAgentTools(keys: readonly string[]): Promise<ToolsImportResult> {
  return bridge.call("tools.import", { keys });
}

/** Credentials travel only to custody. The Host receives the reviewed connection reference. */
export function connectTool({ key, revision }: ToolsConnectParams): Promise<ToolsConnectResult> {
  return bridge.call("tools.connect", { key, revision });
}

/** Settings › Custom tools: the Host checks the address and asks the server how it signs in. Nothing is saved yet. */
export function prepareToolAddress(params: ToolsPrepareAddressParams): Promise<ToolsPrepareAddressResult> {
  return bridge.call("tools.prepareAddress", params);
}

export function cancelToolConnection({ key, revision }: ToolsConnectParams): Promise<{ cancelled: boolean }> {
  return bridge.call("tools.cancelConnect", { key, revision });
}

/** #2896: the Tools catalog this repository maintains, with what this app already has. Null from an older Host. */
export function readToolsCatalog(): Promise<ToolsCatalogView | null> {
  return bridge.call("tools.catalog", undefined);
}

/** Downloads (checked against the catalog) and adds one catalog entry's skill. */
export function addCatalogTool(id: string): Promise<ToolsAddResult> {
  return bridge.call("tools.add", { id });
}

/** #2903: installs what a catalog entry needs into the app's own folder, then adds it. Returns once queued. */
export function installCatalogTool(id: string): Promise<{ queued: true }> {
  return bridge.call("tools.install", { id });
}

/** Stops a queued or running install for one catalog entry. */
export function cancelCatalogInstall(id: string): Promise<{ cancelled: boolean }> {
  return bridge.call("tools.installCancel", { id });
}

/** What the Tools catalog installed for Bots, with the space each takes on disk. */
export function readCatalogInstalls(): Promise<{ items: readonly CatalogInstallItem[] }> {
  return bridge.call("tools.installed", undefined);
}

/** Removes one thing the Tools catalog installed; refused while an install or any Bot task runs. */
export function removeCatalogInstall(kind: CatalogInstallKind): Promise<{ ok: true } | { ok: false; code: "busy" | "in_use" | "uninstall_failed" }> {
  return bridge.call("tools.uninstall", { kind });
}

/** Settings › Tools library: the installed plugins (#3400). */
export function readPlugins(): Promise<PluginsListView> {
  return bridge.call("plugins.list", undefined);
}

/** Installs the plugin in a picked folder, or updates the installed one of the same name. */
export function addPluginFolder(path: string): Promise<PluginsAddFolderResult> {
  return bridge.call("plugins.addFolder", { path });
}

/** On also tries again to connect each of the plugin's servers that is not connected yet. */
export function setPluginEnabled(params: PluginsSetEnabledParams): Promise<PluginsSetEnabledResult> {
  return bridge.call("plugins.setEnabled", params);
}

export function removePlugin(name: string): Promise<PluginsRemoveResult> {
  return bridge.call("plugins.remove", { name });
}

/** Asks one of a plugin's servers how it signs in; `connectTool` then finishes it. */
export function preparePluginServer(params: PluginsPrepareServerParams): Promise<PluginsPrepareServerResult> {
  return bridge.call("plugins.prepareServer", params);
}

/** Reads the saved library from disk and checks every entry again. */
export function reloadSkills(): Promise<SkillsMutationResult> {
  return bridge.call("settings.reloadSkills", undefined);
}

export function addSkillFolder(params: SkillFolderParams): Promise<SkillsMutationResult> {
  return bridge.call("settings.addSkillFolder", params);
}

/** #2704: points a saved skill whose folder moved at the folder the owner picked; the Bots that use it keep it. */
export function locateSkill(params: SkillFolderParams): Promise<SkillsMutationResult> {
  return bridge.call("settings.locateSkill", params);
}

export function removeSkill(params: RemoveSkillParams): Promise<SkillsMutationResult> {
  return bridge.call("settings.removeSkill", params);
}

/** Reads the OS login-item setting (`settings.loginItem`). */
export async function readLoginItem(): Promise<LoginItemView> {
  return await bridge.call("settings.loginItem", undefined);
}

/** Updates the OS login-item setting and returns the OS-reported state (`settings.setLoginItem`). */
export async function updateLoginItem(enabled: boolean): Promise<LoginItemView> {
  return await bridge.call("settings.setLoginItem", { enabled });
}
