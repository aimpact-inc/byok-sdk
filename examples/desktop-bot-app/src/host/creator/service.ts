import type { McpRemoteClient } from '@byok-sdk/client';
import clientPackage from '@byok-sdk/client/package.json' with { type: 'json' };
import type { CompiledUserPluginToolset, HostPluginPolicy, PluginGenUiValidator } from '@byok-sdk/client/plugin-profile';
import { HostMcpTaskAssertionError, verifyHostMcpTaskAssertion, type ByokServer } from '@byok-sdk/server';
import type { ConversationCreator } from '../k8/conversation.ts';
import { desktopPluginPolicy } from '../plugins/policy.ts';
import type { CreatorPlugins } from '../plugins/service.ts';
import { CreatorDrafts, creatorSessionId } from './drafts.ts';
import type { PluginGenUiSource } from './genui.ts';
import {
  catalogQueryWords, describeToolRuntime, inspectRuntimeCapabilities, listUiSlots, searchNshCatalog,
} from './inspect.ts';
import { CreatorPreviews, previewReadConnector } from './preview.ts';
import { CREATOR_PREVIEW_READ_BRANCH } from './preview-card.ts';
import {
  CATALOG_QUERY_MAX_LENGTH, CREATOR_DRAFTS_ROLE, CREATOR_INSPECT_ROLE, CREATOR_PREVIEW_ROLE, CREATOR_ROLES, CREATOR_TOOLSET_ID,
  type CreatorOutcome, type CreatorRole,
} from './protocol.ts';

export type CreatorHandler = (request: Request) => Promise<Response>;

const refused = (status: number, error: string): Response => Response.json({ error }, { status });

/**
 * The Creator routes on the loopback listener. Bound once the k8 domain opens; until then they answer 503 at once, so
 * a waiting request cannot stall shutdown after a failed start.
 */
export function lateCreatorRoute(): {
  readonly matches: (request: Request) => boolean;
  readonly handle: CreatorHandler;
  bind(handlers: Readonly<Record<string, CreatorHandler>>): void;
} {
  const unavailable: CreatorHandler = async () => refused(503, 'unavailable');
  const routes: ReadonlySet<string> = new Set(CREATOR_ROLES.map(role => role.route));
  let bound: Readonly<Record<string, CreatorHandler>> | undefined;
  const pathOf = (request: Request) => new URL(request.url).pathname;
  return {
    matches: request => request.method === 'POST' && routes.has(pathOf(request)),
    handle: request => {
      const path = pathOf(request);
      return (bound !== undefined && Object.hasOwn(bound, path) ? bound[path] ?? unavailable : unavailable)(request);
    },
    bind: handlers => { bound = handlers; },
  };
}

/** The task a verified Creator call runs for. */
export interface CreatorTask {
  readonly taskId: string;
  readonly agentRef: { readonly agentId: string; readonly profileRevision: string };
}

/** K8's side of a Creator call: the task's Turn while it runs. Its Bot and thread name the conversation's drafts. */
export interface CreatorCaller {
  activeTurn(): { readonly botId: string; readonly threadId: string } | undefined;
}

/**
 * Verifies one call's single-use assertion for its role: an active task whose offer holds the Creator toolset. Throws
 * `HostMcpTaskAssertionError` when it does not.
 */
export type CreatorAuthorizer = (assertion: unknown, role: CreatorRole) => Promise<CreatorTask>;

/** The authorizer of the Host's own embedded server. */
export function serverCreatorAuthorizer(server: ByokServer, serverUrl: string): CreatorAuthorizer {
  const issuer = new URL(serverUrl).origin;
  return async (assertion, role) => {
    const { taskId, agentRef } = await verifyHostMcpTaskAssertion(server, {
      assertion, issuer, audience: role.audience, toolset: CREATOR_TOOLSET_ID,
    });
    return { taskId, agentRef };
  };
}

/**
 * Drafts compile without an approval, so the loader makes no connection for them and this Profile ID names none. It
 * only completes the policy.
 */
const CREATOR_PROFILE_ID = 'creator';

/** The Host facts a Creator answer reads, as they stand at each call. */
export interface CreatorHostFacts {
  readonly productId: string;
  /** Absolute Host data folder. */
  readonly hostStorageRoot: string;
  reservedSkillIds(): Iterable<string>;
  reservedToolsetIds(): Iterable<string>;
  readonly reservedReportKinds: Iterable<string>;
}

export interface CreatorServiceOptions {
  readonly authorize: CreatorAuthorizer;
  readonly callerOf: (task: CreatorTask) => CreatorCaller;
  /** The gen-ui runtime the Host renders with: the catalog search reads it. */
  readonly genui: PluginGenUiSource;
  /** The Host's plugin GenUI checks, built from that runtime: the same ones its plugin loader and plugin cards use. */
  readonly genUi: PluginGenUiValidator;
  readonly facts: CreatorHostFacts;
  /**
   * Opens a preview's live reads through the installed plugin toolsets' opener and gateway (#3404). Absent: previews
   * replay fixtures only.
   */
  readonly connectLive?: (toolset: CompiledUserPluginToolset, lineageId: string, signal: AbortSignal) => Promise<McpRemoteClient>;
  /** The installed plugins' side of Creator (#3412): the person's install offers, and the counts-only metrics. */
  readonly plugins: CreatorPlugins;
  readonly now?: () => number;
  readonly shutdownSignal?: AbortSignal | undefined;
}

/** One part of a Creator session that its thread's end reclaims. Each must be safe to run again. */
type SessionReclaimer = (session: string) => Promise<void>;

interface Envelope {
  readonly assertion: unknown;
  readonly tool: string;
  readonly arguments: unknown;
}

async function envelopeOf(request: Request, role: CreatorRole): Promise<Envelope | undefined> {
  const body: unknown = await request.json().catch(() => undefined);
  if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).length !== 3) return undefined;
  const { assertion, tool, arguments: args } = body as Record<string, unknown>;
  if (typeof tool !== 'string' || !role.tools.some(entry => entry.name === tool) || !Object.hasOwn(body, 'assertion')) return undefined;
  return { assertion, tool, arguments: args };
}

const invalid = (message: string): CreatorOutcome => ({ ok: false, failure: { code: 'invalid_arguments', message } });
const taskInactive = (): CreatorOutcome => ({ ok: false, failure: { code: 'task_inactive', message: 'This task is no longer running' } });
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The arguments of a tool that takes none; `undefined` when they are valid. */
function noArguments(args: unknown): CreatorOutcome | undefined {
  return isRecord(args) && Object.keys(args).length === 0 ? undefined : invalid('This tool takes no arguments');
}

type CreatorRun = (envelope: Envelope, task: CreatorTask) => Promise<CreatorOutcome>;

/**
 * Authorizes and answers the Creator tools (#3408, #3409): each call carries a single-use task assertion for its role.
 * Inspect answers are read from the Host's own definitions as they stand at the call; drafts change only the calling
 * conversation's workspace.
 */
export class CreatorService {
  readonly #options: CreatorServiceOptions;
  readonly #drafts: CreatorDrafts;
  readonly #previews: CreatorPreviews;
  /**
   * What a session's end reclaims, in order: its previews with their permissions, its install offers, then its
   * workspace folder. A later part (a preview's tool processes) joins here.
   */
  readonly #reclaimers: readonly SessionReclaimer[];
  readonly #calls = new Set<Promise<Response>>();
  #closing = false;

  constructor(options: CreatorServiceOptions) {
    this.#options = options;
    this.#drafts = new CreatorDrafts({
      hostStorageRoot: options.facts.hostStorageRoot,
      policy: () => this.policy(),
      changed: draft => this.#previews.draftChanged(draft),
      count: metric => options.plugins.count(metric),
    });
    this.#previews = new CreatorPreviews({
      drafts: this.#drafts,
      plugins: options.plugins,
      policy: () => this.policy(),
      ...(options.connectLive === undefined ? {} : { connectLive: options.connectLive }),
      now: options.now ?? Date.now,
    });
    this.#reclaimers = [
      async session => this.#previews.discard(session),
      async session => options.plugins.withdraw(session),
      session => this.#drafts.discard(session),
    ];
  }

  /** The route handlers, keyed by each role's route. */
  readonly handlers: Readonly<Record<string, CreatorHandler>> = {
    [CREATOR_INSPECT_ROLE.route]: request => this.#admit(request, CREATOR_INSPECT_ROLE, envelope => this.#inspect(envelope)),
    [CREATOR_DRAFTS_ROLE.route]: request => this.#admit(request, CREATOR_DRAFTS_ROLE, (envelope, task) => this.#draft(envelope, task)),
    [CREATOR_PREVIEW_ROLE.route]: request => this.#admit(request, CREATOR_PREVIEW_ROLE, (envelope, task) => this.#preview(envelope, task)),
  };

  /** K8's side of Creator: the preview's live-read card, and the reclaim of a closed thread's session. */
  readonly conversation: ConversationCreator = {
    branch: CREATOR_PREVIEW_READ_BRANCH,
    validateDraft: draft => this.#previews.validateDraft(draft),
    connector: (port, cardThread) => previewReadConnector(this.#previews, port, cardThread),
    reclaimThread: thread => this.reclaimThread(thread),
  };

  /** Reclaims everything the Creator session of a closed thread holds. Safe to repeat. */
  async reclaimThread({ botId, threadId }: { readonly botId: string; readonly threadId: string }): Promise<void> {
    const session = creatorSessionId(botId, threadId);
    for (const reclaim of this.#reclaimers) await reclaim(session);
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#previews.close();
    await Promise.all(this.#calls);
  }

  /** The desktop plugin policy as the Host's facts stand now, with the Host's GenUI checks. */
  policy(): HostPluginPolicy {
    const { facts } = this.#options;
    return desktopPluginPolicy({
      productId: facts.productId,
      profileId: CREATOR_PROFILE_ID,
      hostByokVersion: clientPackage.version,
      hostStorageRoot: facts.hostStorageRoot,
      // Reviews name an installed snapshot's content digest; nothing Creator writes has one.
      reviewedReadBindings: [],
      reviewedSnapshotBindings: [],
      reservedSkillIds: facts.reservedSkillIds(),
      reservedToolsetIds: facts.reservedToolsetIds(),
      reservedReportKinds: facts.reservedReportKinds,
      genUi: this.#options.genUi,
    });
  }

  #admit(request: Request, role: CreatorRole, run: CreatorRun): Promise<Response> {
    if (this.#closing || this.#options.shutdownSignal?.aborted) return Promise.resolve(refused(503, 'unavailable'));
    const call = this.#answer(request, role, run).catch(() => refused(500, 'internal'));
    this.#calls.add(call);
    return call.finally(() => this.#calls.delete(call));
  }

  async #answer(request: Request, role: CreatorRole, run: CreatorRun): Promise<Response> {
    const envelope = await envelopeOf(request, role);
    if (!envelope) return refused(400, 'bad_envelope');
    let task: CreatorTask;
    try {
      task = await this.#options.authorize(envelope.assertion, role);
    } catch (error) {
      if (!(error instanceof HostMcpTaskAssertionError)) throw error;
      if (error.code !== 'task_inactive' && error.code !== 'toolset_not_offered') return refused(401, 'unauthorized');
      return Response.json(taskInactive());
    }
    return Response.json(await run(envelope, task));
  }

  /** A drafts call works in the workspace of the conversation whose Turn runs the task. */
  async #draft({ tool, arguments: args }: Envelope, task: CreatorTask): Promise<CreatorOutcome> {
    const turn = this.#options.callerOf(task).activeTurn();
    if (turn === undefined) return taskInactive();
    return this.#drafts.call(creatorSessionId(turn.botId, turn.threadId), tool, args);
  }

  /** A preview call runs the calling conversation's own drafts, for that conversation only. */
  async #preview({ tool, arguments: args }: Envelope, task: CreatorTask): Promise<CreatorOutcome> {
    const turn = this.#options.callerOf(task).activeTurn();
    if (turn === undefined) return taskInactive();
    return this.#previews.call(turn, creatorSessionId(turn.botId, turn.threadId), tool, args);
  }

  async #inspect({ tool, arguments: args }: Envelope): Promise<CreatorOutcome> {
    if (tool === 'search_nsh_catalog') {
      const query = isRecord(args) && Object.keys(args).length === 1 ? args.query : undefined;
      const words = typeof query === 'string' && query.length <= CATALOG_QUERY_MAX_LENGTH ? catalogQueryWords(query) : undefined;
      if (words === undefined) return invalid(`Give { "query": "..." } with 1 to ${CATALOG_QUERY_MAX_LENGTH} characters and at least one word`);
      return { ok: true, value: searchNshCatalog(this.#options.genui, words) };
    }
    const refusal = noArguments(args);
    if (refusal !== undefined) return refusal;
    switch (tool) {
      case 'list_ui_slots': return { ok: true, value: listUiSlots(this.policy()) };
      case 'inspect_runtime_capabilities': return { ok: true, value: inspectRuntimeCapabilities(this.policy()) };
      case 'describe_tool_runtime': return { ok: true, value: describeToolRuntime(this.policy()) };
      default: throw new Error(`The Creator inspect role has no tool ${tool}`);
    }
  }
}
