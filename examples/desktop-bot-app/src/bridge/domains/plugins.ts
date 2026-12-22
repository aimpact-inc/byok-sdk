import type { BridgeDomain } from '../domain.ts';
import type {
  PluginApproveParams, PluginMetricsView, PluginReviewResult, PluginsMutationResult, PluginSourceParams, PluginsView,
  PluginUninstallParams, PluginUpgradeResult,
} from '../../host/plugins/types.ts';

export type {
  InstalledPluginView, PluginApproveParams, PluginAttention, PluginBlock, PluginCard, PluginConsequence, PluginDraftView,
  PluginKeyView, PluginMetricCounts, PluginMetricShare, PluginMetricsView, PluginRefusal, PluginReviewResult, PluginsMutationResult,
  PluginSourceParams, PluginStatus, PluginsView, PluginUninstallParams, PluginUpgradeResult, PluginWriteView,
} from '../../host/plugins/types.ts';

/**
 * Settings › Plugins (#3411): install a plugin from a folder, from the plugins this app ships or from a draft a Creator
 * conversation offered (#3412) after reading its card, update, revoke or remove it, enter the keys it needs, and check
 * writes whose outcome is unknown. A key's value goes only through `keys.submit` (`plugin_secret`), never here.
 * `plugins.metrics` reads the counts-only Creator metrics on this device. The remote bridge refuses every method here.
 */
export interface PluginsMethods {
  'plugins.list': { params: undefined; result: PluginsView };
  /** Read a plugin and show its card. Nothing is saved until `plugins.approve`. */
  'plugins.install': { params: PluginSourceParams; result: PluginReviewResult };
  /** The card of an installed plugin: what it does, or what turning it back on approves. */
  'plugins.inspect': { params: { pluginId: string }; result: PluginReviewResult };
  'plugins.approve': { params: PluginApproveParams; result: PluginsMutationResult };
  'plugins.upgrade': { params: { pluginId: string }; result: PluginUpgradeResult };
  'plugins.revoke': { params: { pluginId: string }; result: PluginsMutationResult };
  'plugins.uninstall': { params: PluginUninstallParams; result: PluginsMutationResult };
  /** A key was entered or replaced: open the plugin's connections once and list what they need now. */
  'plugins.checkKeys': { params: { pluginId: string }; result: PluginsMutationResult };
  /** Delete one stored key of a plugin, by the entry `plugins.list` gives. */
  'plugins.removeKey': { params: { pluginId: string; entry: string }; result: PluginsMutationResult };
  /** Read an unknown write back again; it is never sent again. */
  'plugins.checkAgain': { params: { writeId: string }; result: PluginsMutationResult };
  'plugins.dismissWrite': { params: { writeId: string }; result: PluginsMutationResult };
  /** The counts-only Creator metrics kept on this device (#3412): numbers by day, and the three shares PRD §7 names. */
  'plugins.metrics': { params: undefined; result: PluginMetricsView };
}

export const PLUGINS_DOMAIN = {
  renderer: [
    'plugins.list', 'plugins.install', 'plugins.inspect', 'plugins.approve', 'plugins.upgrade', 'plugins.revoke', 'plugins.uninstall',
    'plugins.checkKeys', 'plugins.removeKey', 'plugins.checkAgain', 'plugins.dismissWrite', 'plugins.metrics',
  ],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<PluginsMethods>;
