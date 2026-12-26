/**
 * Shared contract between the Host and its pages MCP child (ADR-0070 D3). Plain Node loads the child in tests,
 * so neither this file nor `mcp-server.ts` imports Host composition code.
 */
import type { HostReservedToolsetConfig } from '@byok-sdk/runtime';
import { z } from 'zod';
import { createPageInputSchema, readPageInputSchema, updatePageInputSchema } from '../../pages/spec.ts';

/** Single task-assertion audience that the desktop Host mints and verifies for its pages toolset. */
export const PAGE_TOOLSET_AUDIENCE = 'byok-desktop-pages' as const;
/** Reserved toolset id and server name. No user or product toolset may take either. */
export const PAGE_TOOLSET_ID = 'byok-desktop-pages';
export const CREATE_PAGE_TOOL = 'create_page';
export const UPDATE_PAGE_TOOL = 'update_page';
export const READ_PAGE_TOOL = 'read_page';
/** Argv command under which the Host executable re-enters as the pages MCP server. */
export const PAGE_MCP_COMMAND = 'byok-desktop-pages-mcp';

export const PAGE_CREATE_ROUTE = '/desktop/pages/create';
export const PAGE_UPDATE_ROUTE = '/desktop/pages/update';
export const PAGE_READ_ROUTE = '/desktop/pages/read';

export const PAGE_TOOL_ROUTES = {
  [CREATE_PAGE_TOOL]: PAGE_CREATE_ROUTE,
  [UPDATE_PAGE_TOOL]: PAGE_UPDATE_ROUTE,
  [READ_PAGE_TOOL]: PAGE_READ_ROUTE,
} as const;
export type PageToolRoute = (typeof PAGE_TOOL_ROUTES)[keyof typeof PAGE_TOOL_ROUTES];

export const CREATE_PAGE_INPUT_SCHEMA = z.toJSONSchema(createPageInputSchema, { io: 'input' });
export const UPDATE_PAGE_INPUT_SCHEMA = z.toJSONSchema(updatePageInputSchema, { io: 'input' });
export const READ_PAGE_INPUT_SCHEMA = z.toJSONSchema(readPageInputSchema, { io: 'input' });

/** How the daemon starts the pages MCP server, before the Host's serverUrl and the daemon's context path. */
export interface PageServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/** Reserved toolset definition. The daemon appends the task context path after `serverUrl` because of `taskContext`. */
export function pageToolset({ command, args }: PageServerCommand, serverUrl: string): HostReservedToolsetConfig {
  return {
    mcpServers: {
      [PAGE_TOOLSET_ID]: { command, args: [...args, serverUrl], taskContext: true, approveTools: Object.keys(PAGE_TOOL_ROUTES) },
    },
  };
}
