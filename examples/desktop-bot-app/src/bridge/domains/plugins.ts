import type { BridgeDomain } from '../domain.ts';
import type {
  PluginApproveParams, PluginReviewResult, PluginsMutationResult, PluginSourceParams, PluginsView, PluginUninstallParams,
  PluginUpgradeResult,
} from '../../host/plugins/types.ts';

export type {
  InstalledPluginView, PluginApproveParams, PluginAttention, PluginBlock, PluginCard, PluginConsequence, PluginRefusal,
  PluginReviewResult, PluginsMutationResult, PluginSourceParams, PluginStatus, PluginsView, PluginUninstallParams,
  PluginUpgradeResult, PluginWriteView,
} from '../../host/plugins/types.ts';

/**
 * Settings › Plugins (#3411): install a plugin from a folder or from the plugins this app ships after reading its card,
 * update, revoke or remove it, and check writes whose outcome is unknown.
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
  /** Read an unknown write back again; it is never sent again. */
  'plugins.checkAgain': { params: { writeId: string }; result: PluginsMutationResult };
  'plugins.dismissWrite': { params: { writeId: string }; result: PluginsMutationResult };
}

export const PLUGINS_DOMAIN = {
  renderer: [
    'plugins.list', 'plugins.install', 'plugins.inspect', 'plugins.approve', 'plugins.upgrade', 'plugins.revoke', 'plugins.uninstall',
    'plugins.checkAgain', 'plugins.dismissWrite',
  ],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<PluginsMethods>;
