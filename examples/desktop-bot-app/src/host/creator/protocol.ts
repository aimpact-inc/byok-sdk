/**
 * Shared contract between the Host and its Creator MCP children (#3408, #3409). Plain Node loads the children in
 * tests, so neither this file nor `mcp-server.ts` imports Host composition code.
 *
 * Each role is a thin stdio child of the Host executable: it takes a single-use task assertion for its own audience and
 * posts one call to its Host loopback route, which answers from the Host's own definitions.
 */
import type { HostReservedToolsetConfig } from '@byok-sdk/client';

/**
 * The Host toolset that gives a Bot the Creator tools. Creator has no home of its own yet, so a person selects it on
 * a Bot; it starts on no Bot. No user, product or plugin toolset may take this id or a role's server name.
 */
export const CREATOR_TOOLSET_ID = 'byok_creator';

/** One Creator tool as the model sees it, with the access class the Host's tool rules give it. */
export interface CreatorTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** `read` tools change nothing; `write` tools change only the calling conversation's Creator drafts and previews. */
  readonly access: 'read' | 'write';
}

/** One Creator MCP server: its own process, audience, route and tools. */
export interface CreatorRole {
  /** The server name in the Creator toolset. */
  readonly server: string;
  /** The single task-assertion audience the Host mints and verifies for this server. */
  readonly audience: string;
  /** Argv command under which the Host executable re-enters as this server. */
  readonly command: string;
  /** The Host loopback route that answers this server's calls. */
  readonly route: string;
  readonly tools: readonly CreatorTool[];
}

const NO_ARGUMENTS = { type: 'object', additionalProperties: false, properties: {} } as const;

/** The most characters a catalog search takes. */
export const CATALOG_QUERY_MAX_LENGTH = 128;

/**
 * Read-only introspection (`byok_creator_inspect`, PRD §6.1): what this Host mounts, renders and runs, from the same
 * definitions its plugin loader enforces. Its tools take no file path and write nothing.
 */
export const CREATOR_INSPECT_ROLE: CreatorRole = {
  server: 'byok_creator_inspect',
  audience: 'byok-creator-inspect',
  command: 'byok-creator-inspect-mcp',
  route: '/desktop/creator/inspect',
  tools: [{
    name: 'list_ui_slots',
    description: 'Lists every UI slot a plugin manifest can bind (ui.slots[].slot): whether this Host shows it now, which binding modes it takes and whether this Host can load each, the binding fields as JSON Schema, and the field that triggers it. Call it before writing ui.slots.',
    inputSchema: NO_ARGUMENTS,
    access: 'read',
  }, {
    name: 'search_nsh_catalog',
    description: 'Searches the UI components this Host renders (the gen-ui standard catalog, the data catalog, the dev-ui leaf catalog and, when this build has it, the fin-ui finance catalog) by words in their catalog, name or description. Returns each match with its props JSON Schema, exactly as the Host checks it, and whether a plugin can show it from its own tool result (a leaf) or only inside ui/surfaces.a2ui.json. Results are capped; refine the query to see more schemas.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: { query: { type: 'string', minLength: 1, maxLength: CATALOG_QUERY_MAX_LENGTH, description: 'Words to look for, such as "metric cards" or "table".' } },
    },
    access: 'read',
  }, {
    name: 'inspect_runtime_capabilities',
    description: 'Lists the Host capabilities a plugin manifest can require and whether this Host offers each, then pre-checks offline how a plugin tool would run here for each toolset kind (an http toolset, and a stdio toolset per logical runtime), with what blocks it. Nothing runs and nothing is contacted.',
    inputSchema: NO_ARGUMENTS,
    access: 'read',
  }, {
    name: 'describe_tool_runtime',
    description: 'Says whether this Host can run plugin tool scripts (stdio toolsets) and, when it cannot, what to use instead.',
    inputSchema: NO_ARGUMENTS,
    access: 'read',
  }],
};

/** The most characters a draft file path takes. */
export const DRAFT_PATH_MAX_LENGTH = 256;

const DRAFT_PLUGIN_ID = {
  type: 'string',
  description: 'The draft\'s plugin ID: local.creator.<name>, the same as the "id" in its byok.plugin.json.',
} as const;
const DRAFT_PATH = {
  type: 'string',
  minLength: 1,
  maxLength: DRAFT_PATH_MAX_LENGTH,
  description: 'The file inside the draft: byok.plugin.json, ui/surfaces.a2ui.json, a file under skills/, or fixtures/tools/<toolset>/<tool>.json.',
} as const;
const DRAFT_ANSWER = 'Returns the draft\'s lineageId (kept across every edit), the contentDigest and capabilityDigest the Host computes, its files, the files no manifest entry uses, and every problem as { code, pointer, reason }. No diagnostics means the draft passes the static checks.';

/**
 * Creator drafts (`byok_creator_drafts`, PRD §6.2 steps 1–2): writes plugin drafts in this conversation's own
 * workspace and checks each one as the plugin loader would. Its tools change only that workspace.
 */
export const CREATOR_DRAFTS_ROLE: CreatorRole = {
  server: 'byok_creator_drafts',
  audience: 'byok-creator-drafts',
  command: 'byok-creator-drafts-mcp',
  route: '/desktop/creator/drafts',
  tools: [{
    name: 'write_draft_file',
    description: `Writes one file of a plugin draft in this conversation's Creator workspace, replacing the file at that path, then checks the whole draft as this Host's plugin loader would (manifest, Skills, A2UI surfaces, leaf props and fixtures). A draft holds byok.plugin.json, ui/surfaces.a2ui.json, files under skills/ and fixtures/tools/<toolset>/<tool>.json. Toolsets are http only: this Host runs no plugin scripts. ${DRAFT_ANSWER}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['pluginId', 'path', 'content'],
      properties: { pluginId: DRAFT_PLUGIN_ID, path: DRAFT_PATH, content: { type: 'string', description: 'The whole file as UTF-8 text.' } },
    },
    access: 'write',
  }, {
    name: 'delete_draft_file',
    description: `Deletes one file of a plugin draft in this conversation, then checks the draft again. ${DRAFT_ANSWER}`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['pluginId', 'path'], properties: { pluginId: DRAFT_PLUGIN_ID, path: DRAFT_PATH },
    },
    access: 'write',
  }, {
    name: 'read_draft_file',
    description: 'Returns the text of one file of a plugin draft in this conversation.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['pluginId', 'path'], properties: { pluginId: DRAFT_PLUGIN_ID, path: DRAFT_PATH },
    },
    access: 'read',
  }, {
    name: 'check_draft',
    description: `Checks a plugin draft in this conversation without changing it. ${DRAFT_ANSWER}`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['pluginId'], properties: { pluginId: DRAFT_PLUGIN_ID } },
    access: 'read',
  }, {
    name: 'list_drafts',
    description: 'Lists the plugin drafts in this conversation with their lineage IDs.',
    inputSchema: NO_ARGUMENTS,
    access: 'read',
  }],
};

/** The longest a preview may read live data on one permission, in minutes. */
export const PREVIEW_LIVE_MINUTES_MAX = 60;

/** The most read operations one permission names: its card stays short enough to read, and fits K8's draft bound. */
export const PREVIEW_LIVE_OPERATIONS_MAX = 8;

const PREVIEW_PLUGIN = { type: 'object', additionalProperties: false, required: ['pluginId'], properties: { pluginId: DRAFT_PLUGIN_ID } } as const;
const PREVIEW_ANSWER = 'Returns each toolset\'s read tools with how many fixture cases each has, the live reads the person allows now and until when, the write operations and routines a preview never runs, and when the preview ends.';

/**
 * Session preview (`byok_creator_preview`, PRD §6.2 steps 3–4): runs a draft of this conversation for this conversation
 * only. Reads answer from the draft's fixtures unless the person allows live reads for a while; writes and routines
 * never run, and nothing a preview returns is kept as evidence. Once the draft is right, it asks the person to install
 * it (#3412); only the person installs it, on the install card in Settings › Plugins.
 */
export const CREATOR_PREVIEW_ROLE: CreatorRole = {
  server: 'byok_creator_preview',
  audience: 'byok-creator-preview',
  command: 'byok-creator-preview-mcp',
  route: '/desktop/creator/preview',
  tools: [{
    name: 'start_preview',
    description: `Starts, or starts again, a preview of a plugin draft in this conversation. The draft must pass check_draft. The preview answers the draft's read tools from fixtures/tools/<toolset>/<tool>.json and reaches nothing outside this device until the person allows live reads. Later edits that keep the draft's hosts, secrets, operations, routines and slots keep the preview and its live reads; any other edit ends both. ${PREVIEW_ANSWER}`,
    inputSchema: PREVIEW_PLUGIN,
    access: 'write',
  }, {
    name: 'call_draft_tool',
    description: 'Calls one read tool of a previewed draft and says where the answer came from. By default the answer is simulated: the fixture case whose input equals arguments exactly, in any key order. With live: true it is read from the real service, only while the person\'s permission covers this tool. A write tool never runs in a preview. Nothing a preview returns is kept: it never becomes report evidence or a tool card.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['pluginId', 'toolset', 'tool', 'arguments'],
      properties: {
        pluginId: DRAFT_PLUGIN_ID,
        toolset: { type: 'string', minLength: 1, maxLength: 64, description: 'The toolset\'s id in the manifest.' },
        tool: { type: 'string', minLength: 1, maxLength: 128, description: 'The tool\'s name in the manifest (operations[].tool).' },
        arguments: { type: 'object', description: 'The tool\'s input, matching its inputSchema.' },
        live: { type: 'boolean', description: 'Read from the real service instead of the fixtures. Needs the person\'s permission first (request_live_reads).' },
      },
    },
    access: 'read',
  }, {
    name: 'request_live_reads',
    description: `Prepares the person's permission for the preview to read live data: the named read operations of one toolset, for 1 to ${PREVIEW_LIVE_MINUTES_MAX} minutes. Returns the action and draft of a confirmable_action: end this Turn with exactly that card, and the person decides on it. Nothing is allowed until they confirm, and only in this conversation. Not available on the main thread: open a thread first.`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['pluginId', 'operations', 'minutes'],
      properties: {
        pluginId: DRAFT_PLUGIN_ID,
        operations: {
          type: 'array', minItems: 1, maxItems: PREVIEW_LIVE_OPERATIONS_MAX,
          items: { type: 'string', minLength: 1, maxLength: 32 },
          description: 'Ids of read operations (operations[].id) of one toolset.',
        },
        minutes: { type: 'integer', minimum: 1, maximum: PREVIEW_LIVE_MINUTES_MAX, description: 'How long the live reads may run once the person allows them.' },
      },
    },
    access: 'read',
  }, {
    name: 'preview_status',
    description: `Shows the preview of a plugin draft in this conversation without changing it. ${PREVIEW_ANSWER}`,
    inputSchema: PREVIEW_PLUGIN,
    access: 'read',
  }, {
    name: 'end_preview',
    description: 'Ends the preview of a plugin draft in this conversation, with any live reads the person allowed. The draft stays.',
    inputSchema: PREVIEW_PLUGIN,
    access: 'write',
  }, {
    name: 'request_install',
    description: 'Asks the person to install a draft of this conversation as it is now, or to update the version of the same draft they installed before. The draft must pass check_draft. This call installs nothing: the draft appears in Settings › Plugins, where the person reads its card, chooses the Bots that may use its tools and approves it; tell them to look there. An update that asks for nothing new keeps what they approved. A plugin ID already installed from another source stays with that plugin: make the draft under another ID.',
    inputSchema: PREVIEW_PLUGIN,
    access: 'write',
  }],
};

/** Every Creator role this Host runs. */
export const CREATOR_ROLES: readonly CreatorRole[] = [CREATOR_INSPECT_ROLE, CREATOR_DRAFTS_ROLE, CREATOR_PREVIEW_ROLE];

/** What the Host answers one Creator call with. A failure's message reaches the model; it never carries a secret. */
export type CreatorOutcome<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: { readonly code: CreatorFailureCode; readonly message: string } };

/** `not_allowed`: the preview never does this, or the person has not allowed it now. `unavailable`: a live service failed. */
export type CreatorFailureCode = 'invalid_arguments' | 'not_found' | 'limit_exceeded' | 'task_inactive' | 'not_allowed' | 'unavailable';

/** How the daemon starts this Host's executable for a Creator role, before the role's command. */
export interface CreatorServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * The Creator toolset definition: one server per role. The daemon appends each task's context path after `serverUrl`
 * because of `taskContext`.
 */
export function creatorToolset({ command, args }: CreatorServerCommand, serverUrl: string): HostReservedToolsetConfig {
  return {
    exposure: 'direct',
    mcpServers: Object.fromEntries(CREATOR_ROLES.map(role => [role.server, {
      command, args: [...args, role.command, serverUrl], taskContext: true, approveTools: role.tools.map(tool => tool.name),
    }])),
  };
}
