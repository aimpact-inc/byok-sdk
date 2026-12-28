/**
 * Shared contract between the Host and its Outlook MCP child (ADR-0087). Plain Node loads the child in tests,
 * so neither this file nor `mcp-server.ts` imports Host composition code.
 */
import type { HostReservedToolsetConfig } from '@byok-sdk/runtime';
import { z } from 'zod';

/** Single task-assertion audience that the desktop Host mints and verifies for its Outlook toolset. */
export const OUTLOOK_TOOLSET_AUDIENCE = 'byok-desktop-outlook' as const;
/** Reserved toolset id and server name. No user or product toolset may take either. */
export const OUTLOOK_TOOLSET_ID = 'byok-desktop-outlook';
export const OUTLOOK_CREATE_DRAFT_TOOL = 'outlook_create_draft';
export const OUTLOOK_AGENDA_TOOL = 'outlook_agenda';
/** Argv command under which the Host executable re-enters as the Outlook MCP server. */
export const OUTLOOK_MCP_COMMAND = 'byok-desktop-outlook-mcp';

export const OUTLOOK_CREATE_DRAFT_ROUTE = '/desktop/outlook/create-draft';
export const OUTLOOK_AGENDA_ROUTE = '/desktop/outlook/agenda';

export const OUTLOOK_TOOL_ROUTES = {
  [OUTLOOK_CREATE_DRAFT_TOOL]: OUTLOOK_CREATE_DRAFT_ROUTE,
  [OUTLOOK_AGENDA_TOOL]: OUTLOOK_AGENDA_ROUTE,
} as const;
export type OutlookToolRoute = (typeof OUTLOOK_TOOL_ROUTES)[keyof typeof OUTLOOK_TOOL_ROUTES];

export const OUTLOOK_LIMITS = {
  maxRecipients: 20,
  maxSubjectChars: 200,
  maxBodyBytes: 32 * 1024,
  maxAgendaDays: 31,
} as const;

export const outlookCreateDraftInputSchema = z.strictObject({
  to: z.array(z.email()).max(OUTLOOK_LIMITS.maxRecipients).optional(),
  subject: z.string().trim().min(1).max(OUTLOOK_LIMITS.maxSubjectChars),
  body: z.string().min(1).max(OUTLOOK_LIMITS.maxBodyBytes),
});

export const outlookAgendaInputSchema = z.strictObject({
  from: z.union([z.iso.datetime({ offset: true }), z.iso.date()]),
  to: z.union([z.iso.datetime({ offset: true }), z.iso.date()]),
});

export const OUTLOOK_CREATE_DRAFT_INPUT_SCHEMA = z.toJSONSchema(outlookCreateDraftInputSchema, { io: 'input' });
export const OUTLOOK_AGENDA_INPUT_SCHEMA = z.toJSONSchema(outlookAgendaInputSchema, { io: 'input' });

export type OutlookErrorCode =
  | 'connector_off'
  | 'outlook_not_connected'
  | 'task_inactive'
  | 'invalid_arguments'
  | 'outlook_failed';

export type OutlookOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: { readonly error: OutlookErrorCode; readonly message: string } };

/** How the daemon starts the Outlook MCP server, before the Host's serverUrl and the daemon's context path. */
export interface OutlookServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/** Reserved toolset definition. The daemon appends the task context path after `serverUrl` because of `taskContext`. */
export function outlookToolset({ command, args }: OutlookServerCommand, serverUrl: string): HostReservedToolsetConfig {
  return {
    mcpServers: {
      [OUTLOOK_TOOLSET_ID]: { command, args: [...args, serverUrl], taskContext: true, approveTools: Object.keys(OUTLOOK_TOOL_ROUTES) },
    },
  };
}
