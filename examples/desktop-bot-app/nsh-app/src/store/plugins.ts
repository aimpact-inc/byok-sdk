import type {
  PluginApproveParams,
  PluginReviewResult,
  PluginsMutationResult,
  PluginSourceParams,
  PluginsView,
  PluginUninstallParams,
  PluginUpgradeResult,
} from "../../../src/bridge/domains/plugins.ts";
import { bridge } from "../bridge.ts";

/** Settings › Plugins (#3411): the installed plugins, the ones this app ships, and writes whose outcome is unknown. */
export function readPlugins(): Promise<PluginsView> {
  return bridge.call("plugins.list", undefined);
}

/** Reads a plugin and returns its card; nothing is installed until the person approves the card. */
export function installPlugin(source: PluginSourceParams): Promise<PluginReviewResult> {
  return bridge.call("plugins.install", source);
}

/** The card of an installed plugin, shown before it is turned back on. */
export function inspectPlugin(pluginId: string): Promise<PluginReviewResult> {
  return bridge.call("plugins.inspect", { pluginId });
}

export function approvePlugin(params: PluginApproveParams): Promise<PluginsMutationResult> {
  return bridge.call("plugins.approve", params);
}

export function upgradePlugin(pluginId: string): Promise<PluginUpgradeResult> {
  return bridge.call("plugins.upgrade", { pluginId });
}

export function revokePlugin(pluginId: string): Promise<PluginsMutationResult> {
  return bridge.call("plugins.revoke", { pluginId });
}

export function uninstallPlugin(params: PluginUninstallParams): Promise<PluginsMutationResult> {
  return bridge.call("plugins.uninstall", params);
}

/** Opens the plugin's connections once after a key was saved, and returns what they need now. */
export function checkPluginKeys(pluginId: string): Promise<PluginsMutationResult> {
  return bridge.call("plugins.checkKeys", { pluginId });
}

export function removePluginKey(pluginId: string, entry: string): Promise<PluginsMutationResult> {
  return bridge.call("plugins.removeKey", { pluginId, entry });
}

/** Reads an unknown write back again. The write itself is never sent again. */
export function checkPluginWrite(writeId: string): Promise<PluginsMutationResult> {
  return bridge.call("plugins.checkAgain", { writeId });
}

export function dismissPluginWrite(writeId: string): Promise<PluginsMutationResult> {
  return bridge.call("plugins.dismissWrite", { writeId });
}
