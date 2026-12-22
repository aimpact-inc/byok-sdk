import type { BridgeDomain } from '../domain.ts';
import type {
  PluginsAddFolderParams,
  PluginsAddFolderResult,
  PluginsListView,
  PluginsPrepareServerParams,
  PluginsPrepareServerResult,
  PluginsRemoveParams,
  PluginsRemoveResult,
  PluginsSetEnabledParams,
  PluginsSetEnabledResult,
} from '../../host/plugins/types.ts';

export type {
  PluginBusyBot,
  PluginInstallProblem,
  PluginProblemComponent,
  PluginServerAuth,
  PluginServerState,
  PluginServerView,
  PluginSkillView,
  PluginState,
  PluginView,
  PluginsAddFolderParams,
  PluginsAddFolderResult,
  PluginsListView,
  PluginsPrepareServerParams,
  PluginsPrepareServerRefusal,
  PluginsPrepareServerResult,
  PluginsRemoveParams,
  PluginsRemoveResult,
  PluginsSetEnabledParams,
  PluginsSetEnabledResult,
} from '../../host/plugins/types.ts';

/** Settings › Plugins (#3400): install, update, toggle, remove, and prepare MCP servers from Agent Plugins packages. */
export interface PluginsMethods {
  'plugins.list': { params: undefined; result: PluginsListView };
  'plugins.addFolder': { params: PluginsAddFolderParams; result: PluginsAddFolderResult };
  'plugins.setEnabled': { params: PluginsSetEnabledParams; result: PluginsSetEnabledResult };
  'plugins.remove': { params: PluginsRemoveParams; result: PluginsRemoveResult };
  'plugins.prepareServer': { params: PluginsPrepareServerParams; result: PluginsPrepareServerResult };
}

export const PLUGINS_DOMAIN = {
  renderer: ['plugins.list', 'plugins.addFolder', 'plugins.setEnabled', 'plugins.remove', 'plugins.prepareServer'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<PluginsMethods>;
