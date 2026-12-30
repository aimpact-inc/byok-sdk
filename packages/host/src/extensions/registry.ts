/**
 * What a product adds to the Host. The product fills one {@link Registry} when it starts, and nothing
 * changes it afterwards. Adding something here gives nobody the right to use it: a session gets what
 * {@link Registry.tools} is asked for.
 */
import { type Action, Offered } from './actions.js';
import type { Connector } from './connector.js';
import { ExtensionError, needlessConnection, unfit } from './errors.js';
import { type Selected, type Tool, Tools, type Toolset, toolsetOf } from './tools.js';

/** A toolset by its name, with its connection if it needs one. */
export interface Selection {
  readonly toolset: string;
  readonly connection?: string;
}

export class Registry {
  readonly #connectors = new Map<string, Connector>();
  readonly #toolsets = new Map<string, Toolset>();
  readonly #actions = new Map<string, Offered>();

  /** Adds another system that connections lead to. It comes before the tools and actions that need it. */
  addConnector(name: string, connector: Connector): void {
    if (name === '' || this.#connectors.has(name)) throw unfit(name, 'a connector needs a name of its own');
    this.#connectors.set(name, connector);
  }

  /**
   * Adds tools that change nothing. An agent sees a toolset as one MCP server, and its tools as
   * `mcp__<name>__<tool>`. With a connector, every session names the connection that they work with.
   */
  addToolset(name: string, connector: string | null, tools: readonly Tool[]): void {
    // Codex writes `-` as `_`, so it would take two such toolsets for one.
    const plain = (text: string): string => text.replaceAll('-', '_');
    if ([...this.#toolsets.keys()].some((known) => plain(known) === plain(name))) {
      throw unfit(name, 'there is a toolset with this name, or it differs only in - and _');
    }
    this.#toolsets.set(name, toolsetOf(name, this.#connector(name, connector), tools));
  }

  /** The tools of one session. Neither the order of the names nor that of the registration matters. */
  tools(selections: readonly Selection[]): Tools {
    const selected = new Map<string, Selected>();
    for (const { toolset: name, connection = null } of selections) {
      const toolset = this.#toolsets.get(name);
      if (toolset === undefined) throw notOffered(name);
      if (connection !== null && toolset.connector === null) throw needlessConnection(name);
      const first = selected.get(name);
      if (first !== undefined && first.connection !== connection) {
        throw new ExtensionError('two_connections', `${JSON.stringify(name)} is asked for twice, not with the same connection`);
      }
      selected.set(name, { toolset, connection });
    }
    return new Tools(selected);
  }

  /**
   * Adds an action that changes something. No agent can call it: it can only be proposed, and
   * `Actions.start` carries it out once somebody confirmed it.
   */
  addAction(action: Action): void {
    const { about: { name }, connector } = action.definition;
    const offered = new Offered(action, this.#connector(name, connector));
    if (this.#actions.has(name)) throw unfit(name, 'there is an action with this name');
    this.#actions.set(name, offered);
  }

  action(name: string): Offered {
    const offered = this.#actions.get(name);
    if (offered === undefined) throw notOffered(name);
    return offered;
  }

  /** The connector that `name` needs, if any. */
  #connector(name: string, needs: string | null): Connector | null {
    if (needs === null) return null;
    const connector = this.#connectors.get(needs);
    if (connector === undefined) throw unfit(name, 'it needs an unknown connector');
    return connector;
  }
}

function notOffered(name: string): ExtensionError {
  return new ExtensionError('not_offered', `nothing is registered as ${JSON.stringify(name)}`);
}
