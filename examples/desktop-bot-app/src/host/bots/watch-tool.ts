/**
 * The tool with which a Bot looks at its watches: what the Host and its MCP child have to agree on. It is not in
 * `watch/`, because a product can leave that folder out, and the rest of the Host has to build without it.
 */
import type { HostReservedToolsetConfig } from '@byok-sdk/runtime';

/** The audience of the task assertion that the child asks for. */
export const WATCH_TOOLSET_AUDIENCE = 'byok-desktop-watch' as const;
/** Id of the toolset and name of its server. No other toolset can take it. */
export const WATCH_TOOLSET_ID = 'byok-desktop-watch';
export const WATCH_LIST_TOOL = 'list_watches';
/** The Host executable starts again with this argument as the MCP server. */
export const WATCH_MCP_COMMAND = 'byok-desktop-watch-mcp';
export const WATCH_LIST_ROUTE = '/desktop/watch/list';

/** `value` has the connection, the sources with their params, and the watches of the Bot that asks. */
export type WatchListOutcome =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly failure: { readonly error: 'connector_off' | 'task_inactive' | 'invalid_arguments'; readonly message: string } };

/** How the daemon starts the MCP server. The URL of the Host and then the path of the task context follow. */
export interface WatchServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/** The tool only reads what the Host already knows, so it runs without asking. */
export function watchToolset({ command, args }: WatchServerCommand, serverUrl: string): HostReservedToolsetConfig {
  return {
    mcpServers: {
      [WATCH_TOOLSET_ID]: { command, args: [...args, serverUrl], taskContext: true, approveTools: [WATCH_LIST_TOOL] },
    },
  };
}

export type WatchListHandler = (request: Request) => Promise<Response>;

/** The route of the tool. Until `bind` it answers 503 at once, so that a call never holds up a start that fails. */
export function lateWatchRoute(): {
  matches(request: Request): boolean;
  handle(request: Request): Promise<Response>;
  bind(handler: WatchListHandler): void;
} {
  let bound: WatchListHandler | undefined;
  return {
    matches: request => request.method === 'POST' && new URL(request.url).pathname === WATCH_LIST_ROUTE,
    handle: async request => bound === undefined ? Response.json({ error: 'unavailable' }, { status: 503 }) : bound(request),
    bind: handler => { bound = handler; },
  };
}
