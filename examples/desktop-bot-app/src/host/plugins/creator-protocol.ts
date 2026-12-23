// Node-free contract shared by Host, MCP child, K8 offer, and catalog guidance.
import type { ConfirmableSpec } from '@byok-sdk/bot-collaboration/host-kit';
import type { HostReservedToolsetConfig } from '@byok-sdk/client';
import { z } from 'zod';
import type { PluginInstallProblem } from './types.ts';

export const PLUGIN_CHECK_TOOLSET_ID = 'byok-desktop-plugins';
export const PLUGIN_CHECK_TOOLSET_AUDIENCE = 'byok-desktop-plugins' as const;
export const PLUGIN_CHECK_MCP_COMMAND = 'byok-desktop-plugins-mcp';
export const CHECK_PLUGIN_FOLDER_TOOL = 'check_plugin_folder';
export const PLUGIN_CHECK_ROUTE = '/desktop/plugins/check';
export const INSTALL_PLUGIN_ACTION = 'install_plugin' as const;
/** K8 caps a whole draft at 16,384 bytes and counts 6 per character. */
const FOLDER_MAX = 2048;
export const checkPluginFolderInputSchema = z.strictObject({ folder: z.string().min(1).max(FOLDER_MAX) });
export const CHECK_PLUGIN_FOLDER_INPUT_SCHEMA = z.toJSONSchema(checkPluginFolderInputSchema, { io: 'input' });

export interface PluginCheckServerCommand { readonly command: string; readonly args: readonly string[] }
export interface InstallPluginDraft { readonly folder: string; readonly digest: string }
/** What an installed card keeps for its thread and tells the Bot; `problems` are the parts that were not installed. */
export interface InstallPluginResult {
  readonly name: string; readonly version?: string; readonly skills: readonly string[];
  readonly servers: readonly { readonly name: string; readonly host: string }[];
  readonly updated: boolean; readonly problems: readonly Pick<PluginInstallProblem, 'component' | 'id' | 'code'>[];
}
export interface PluginCheckValue {
  readonly ok: boolean; readonly name: string | null; readonly version: string | null;
  readonly skills: readonly string[]; readonly servers: readonly { readonly name: string; readonly url: string }[];
  readonly problems: readonly PluginInstallProblem[]; readonly digest: string | null;
}
export type PluginCheckOutcome =
  | { readonly ok: true; readonly value: PluginCheckValue }
  | { readonly ok: false; readonly failure: { readonly error: string; readonly message: string } };

export const pluginCheckToolset = ({ command, args }: PluginCheckServerCommand, serverUrl: string): HostReservedToolsetConfig => ({
  exposure: 'direct',
  mcpServers: { [PLUGIN_CHECK_TOOLSET_ID]: { command, args: [...args, serverUrl], taskContext: true, approveTools: [CHECK_PLUGIN_FOLDER_TOOL] } },
});

export const INSTALL_PLUGIN_BRANCH: ConfirmableSpec = {
  // Each server that needs no sign-in is probed for up to 30 s, one after the other.
  action: INSTALL_PLUGIN_ACTION, runDeadlineMs: 300_000,
  draft: { type: 'object', additionalProperties: false, required: ['folder', 'digest'], properties: { folder: { type: 'string', minLength: 1, maxLength: FOLDER_MAX }, digest: { type: 'string', minLength: 1, maxLength: 128 } } },
};

export const INSTALL_PLUGIN_GUIDANCE = `Creating plugins: on main, when the owner asks to create, package, or install a plugin, open a thread with open_thread. In a thread, build the plugin folder in your run directory (not inside .byok-resource-worktrees), check it with ${CHECK_PLUGIN_FOLDER_TOOL}, and propose the card by calling the submit_result tool with { confirmable_action: [{ action: "${INSTALL_PLUGIN_ACTION}", summary, draft: { folder, digest } }] } using folder and digest from the check (do not write the card as text in your reply). Never say the plugin is installed before the card succeeds, and name any problems in its result.`;
