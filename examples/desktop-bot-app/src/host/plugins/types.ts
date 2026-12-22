import type { ToolConnection, ToolsPrepareAddressRefusal } from '../tools/types.ts';

export type PluginProblemComponent = 'manifest' | 'skills' | 'mcp';
export interface PluginInstallProblem {
  readonly component: PluginProblemComponent;
  readonly id: string | null;
  readonly code: string;
  readonly message: string;
}

export type PluginServerAuth = 'none' | 'oauth' | 'token';
export type PluginServerState = 'usable' | 'needs_sign_in' | 'needs_key' | 'error';
export type PluginState = PluginServerState;
export interface PluginBusyBot { readonly id: string; readonly name: string }

export interface PluginSkillView {
  readonly id: string;
  readonly status: 'verified' | 'missing' | 'invalid' | 'disabled';
  readonly notAddedTo?: readonly string[];
}

export interface PluginServerView {
  readonly name: string;
  readonly toolsetId: string | null;
  readonly state: PluginServerState;
  readonly notAddedTo?: readonly string[];
}

export interface PluginView {
  readonly name: string;
  readonly displayName?: string;
  readonly version?: string;
  readonly description?: string;
  readonly enabled: boolean;
  readonly state: PluginState;
  readonly skills: readonly PluginSkillView[];
  readonly servers: readonly PluginServerView[];
  readonly problems: readonly PluginInstallProblem[];
}

export interface PluginsListView { readonly plugins: readonly PluginView[] }
export interface PluginsAddFolderParams { readonly path: string }
export type PluginsAddFolderResult =
  | { readonly ok: true; readonly plugin: PluginView; readonly updated: boolean }
  | { readonly ok: false; readonly code: 'invalid_package' | 'in_use' | 'plugin_changed'; readonly message: string; readonly problems?: readonly PluginInstallProblem[]; readonly bots?: readonly PluginBusyBot[] };

export interface PluginsSetEnabledParams { readonly name: string; readonly enabled: boolean }
export type PluginsSetEnabledResult =
  | { readonly ok: true; readonly plugin: PluginView }
  | { readonly ok: false; readonly code: 'plugin_not_installed'; readonly message: string };

export interface PluginsRemoveParams { readonly name: string }
export type PluginsRemoveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'plugin_not_installed'; readonly message: string }
  | { readonly ok: false; readonly code: 'mcp_toolset_in_use' | 'skill_in_use'; readonly message: string; readonly bots: readonly PluginBusyBot[] };

export interface PluginsPrepareServerParams { readonly name: string; readonly server: string }
export type PluginsPrepareServerRefusal =
  | ToolsPrepareAddressRefusal | 'plugin_not_installed' | 'plugin_disabled' | 'server_not_found' | 'mcp_unsupported_headers';
export type PluginsPrepareServerResult =
  | { readonly ok: true; readonly connection: ToolConnection }
  | { readonly ok: false; readonly code: PluginsPrepareServerRefusal };
