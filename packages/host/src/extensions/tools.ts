/** Tools that an agent calls without asking anybody, because they change nothing. */
import type { AgentId, AttemptId, RunId, TenantId } from '@byok-sdk/kernel';
import { type Connector, type Credential, readCredential } from './connector.js';
import { type Definition, digestOf, objectSchema } from './definitions.js';
import { reasonOf, unfit } from './errors.js';

/** The longest name of a tool that every vendor takes. */
const NAME_MAX = 64;
/**
 * Lower case words with `-` or `_` between them. Toolset ids of wire v10 may also have dots, which no
 * vendor takes in the name of a tool. Without `__`, the full name of a tool has one meaning.
 */
const TOOLSET_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/u;
const TOOL_NAME = /^[A-Za-z0-9_-]+$/u;

/** The session that calls a tool. Whoever serves the session knows it, and nothing of it comes from the model. */
export interface Caller {
  readonly tenant: TenantId;
  /** Also the Bot, in Bot collaboration. */
  readonly agent: AgentId;
  /** What the product asked for. The product chose this id, so it finds its own rows with it. */
  readonly run: RunId;
  readonly attempt: AttemptId;
}

/**
 * A tool that changes nothing, here or elsewhere. An agent may call it side by side with others, and
 * again when an answer was lost. What changes something is no tool.
 */
export interface Tool {
  readonly definition: Definition;
  /**
   * `input` is what the model wrote, and only the tool checks it. A tool never takes from it for whom
   * it works. The credential is there when the toolset has a connector. It throws a {@link ToolError}
   * `refused` with words for the model, which can call again with another input.
   */
  call(caller: Caller, credential: Credential | null, input: string): Promise<string>;
}

/** Why a call has no result. The model may read the message, but not the cause. */
export class ToolError extends Error {
  constructor(readonly code: 'refused' | 'failed', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ToolError';
  }
}

/** What a model reads about one toolset. It has to get exactly this text. */
export interface ListedToolset {
  /** The name of the MCP server. */
  readonly name: string;
  /** The JSON array `tools` in the answer to `tools/list`. */
  readonly tools: string;
  /** Of the name and the tools. */
  readonly digest: string;
}

export interface Toolset {
  readonly connector: Connector | null;
  readonly tools: ReadonlyMap<string, Tool>;
  readonly listed: ListedToolset;
}

export function toolsetOf(name: string, connector: Connector | null, tools: readonly Tool[]): Toolset {
  if (!TOOLSET_NAME.test(name)) throw unfit(name, 'a toolset has lower case words with - or _');
  if (tools.length === 0) throw unfit(name, 'it has no tool');
  const known = new Map<string, { readonly tool: Tool; readonly listed: string }>();
  for (const tool of tools) {
    const { definition } = tool;
    const full = `mcp__${name}__${definition.name}`;
    if (!TOOL_NAME.test(definition.name) || full.length > NAME_MAX) {
      throw unfit(full, 'its full name is not 1 to 64 letters, digits, _ and -');
    }
    const schema = objectSchema(definition.inputSchema);
    if (schema === null) throw unfit(full, 'its input schema is not one of an object');
    if (known.has(definition.name)) throw unfit(full, 'the toolset has two tools with this name');
    // The schema keeps the text of its author.
    const listed = `{"name":${JSON.stringify(definition.name)},"description":${JSON.stringify(definition.description)},`
      + `"inputSchema":${schema},"annotations":{"readOnlyHint":true}}`;
    known.set(definition.name, { tool, listed });
  }
  const listed = `[${[...known.keys()].sort().map((tool) => known.get(tool)!.listed).join()}]`;
  return {
    connector,
    tools: new Map([...known].map(([tool, entry]) => [tool, entry.tool])),
    // No name has a space.
    listed: { name, tools: listed, digest: digestOf(`${name} ${listed}`) },
  };
}

/** A toolset of a session, with the connection that it works with. */
export interface Selected {
  readonly toolset: Toolset;
  readonly connection: string | null;
}

/**
 * The tools of one session, and nothing else that is registered.
 *
 * A vendor charges the start of a conversation at a lower price only while its text stays the same,
 * and the definitions of the tools come first. They are the same for everybody who has the same
 * toolsets, until another version of the product starts. The session keeps {@link Tools.digest}, and
 * one that finds another digest later has to start anew.
 */
export class Tools {
  readonly #selected: ReadonlyMap<string, Selected>;
  /** What the model reads, by the name of the toolset. */
  readonly definitions: readonly ListedToolset[];
  /** Of all toolsets of the session. */
  readonly digest: string;

  /** @internal */
  constructor(selected: ReadonlyMap<string, Selected>) {
    this.#selected = selected;
    this.definitions = [...selected.keys()].sort().map((name) => selected.get(name)!.toolset.listed);
    this.digest = digestOf(this.definitions.map(({ digest }) => digest).join(''));
  }

  async call(caller: Caller, toolset: string, tool: string, input: string): Promise<string> {
    const selected = this.#selected.get(toolset);
    const found = selected?.toolset.tools.get(tool);
    if (selected === undefined || found === undefined) {
      throw new ToolError('refused', `this session has no tool ${JSON.stringify(tool)} of ${JSON.stringify(toolset)}`);
    }
    const credential = await credentialOf(selected, caller.tenant);
    try {
      const answer = await found.call(caller, credential, input);
      return credential === null ? answer : credential.hide(answer);
    } catch (error) {
      if (error instanceof ToolError && error.code === 'refused') {
        throw credential === null ? error : new ToolError('refused', credential.hide(error.message));
      }
      // A client quotes its request in its errors, so with a credential only the text of all causes is kept.
      throw failed(credential === null ? error : new Error(credential.hide(reasonOf(error))));
    }
  }
}

function failed(cause: unknown): ToolError {
  return new ToolError('failed', 'the tool failed', { cause });
}

async function credentialOf({ toolset, connection }: Selected, tenant: TenantId): Promise<Credential | null> {
  if (toolset.connector === null) return null;
  const credential = connection === null
    ? null
    : await readCredential(toolset.connector, tenant, connection).catch((error: unknown) => Promise.reject(failed(error)));
  if (credential === null) {
    throw new ToolError('refused', 'this tool has no connection to its account now, and the user has to sign in');
  }
  return credential;
}
