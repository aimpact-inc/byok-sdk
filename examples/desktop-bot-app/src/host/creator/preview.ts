/**
 * Creator session preview (#3410, PRD §6.2 steps 3–4, manifest proposal §4 item 6). A preview runs one draft of one
 * conversation for that conversation only: `compileSessionPreview` builds its overlay from the draft's snapshot, and
 * the Host keeps it in memory by conversation and plugin ID. No Bot, registry, generation or store ever sees it.
 *
 * Reads replay the draft's fixtures. A read goes live only under a permission the owner gave on a confirmation card in
 * this conversation, for one toolset and a few minutes; the agent can ask for one but has no way to give it. Each call
 * re-checks that permission and the draft's bytes on disk. Write operations and routines never run.
 *
 * A draft edit that keeps the draft's access rebuilds the overlay and keeps the permissions; any other edit ends the
 * preview with them. Ending, expiry and the conversation's end drop the preview and stop its live reads in flight.
 *
 * A draft that previews can be offered to the person for install (#3412): it joins Settings › Plugins, where only the
 * person approves its card. Each draft's first preview is counted in the counts-only metrics.
 */
import type { CardConfirmer, CardStart } from '@byok-sdk/bot-collaboration/host-kit';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import type { McpRemoteClient } from '@byok-sdk/client';
import {
  compileSessionPreview, PLUGIN_MANIFEST_FILE,
  type CompiledUserPluginToolset, type HostPluginPolicy, type PluginBundleSnapshot, type PluginPreviewOverlay,
} from '@byok-sdk/client/plugin-profile';
import { canonicalizeJson, type JsonValue } from '@byok-sdk/core';
import { redactSecrets } from '@byok-sdk/protocol';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import type { Json } from '@byok-sdk/server/execution-core';
import type { CardPort, CardThread } from '../k8/conversation.ts';
import { PluginBindingError, type PluginBindingBlock } from '../plugins/gateway.ts';
import type { CreatorPlugins } from '../plugins/service.ts';
import { creatorSessionId, type CreatorDrafts, type DraftState } from './drafts.ts';
import { CREATOR_PREVIEW_READ_ACTION, type PreviewReadDraft } from './preview-card.ts';
import { PREVIEW_LIVE_MINUTES_MAX, PREVIEW_LIVE_OPERATIONS_MAX, type CreatorFailureCode, type CreatorOutcome } from './protocol.ts';

/** How long a preview runs after its last start, unless live reads the owner allowed run longer. */
export const PREVIEW_LIFETIME_MS = 60 * 60_000;

/** What one owner's confirmation allows: the named reads of one toolset, from its one host, until `expiresAt`. */
interface LiveGrant {
  /** The toolset's id in the manifest. */
  readonly toolset: string;
  readonly operationIds: readonly string[];
  readonly origins: readonly string[];
  readonly secretRefs: readonly string[];
  readonly lineageId: string;
  readonly capabilityDigest: string;
  readonly expiresAt: number;
}

interface Preview {
  readonly session: string;
  readonly pluginId: string;
  readonly lineageId: string;
  readonly capabilityDigest: string;
  expiresAt: number;
  /** Absent while the draft's last edit does not compile: calls wait for a fix, and the permissions stay. */
  overlay: PluginPreviewOverlay | undefined;
  /** By toolset: a newer permission for a toolset replaces the older one. */
  readonly grants: Map<string, LiveGrant>;
  /** Aborted when the preview ends, so every live read in flight stops. */
  readonly ended: AbortController;
}

/** A refusal the agent can act on; its message never carries a credential shape. */
class PreviewRefusal extends Error {
  constructor(readonly code: CreatorFailureCode, message: string) {
    super(redactSecrets(message));
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const iso = (at: number) => new Date(at).toISOString();
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** `args` when it holds every key of `required` and nothing outside `required` and `optional`. */
function argumentsOf<K extends string, O extends string = never>(
  args: unknown, required: readonly K[], optional: readonly O[] = [],
): Readonly<Record<K, unknown> & Partial<Record<O, unknown>>> {
  const known = new Set<string>([...required, ...optional]);
  if (!isRecord(args) || !required.every(key => Object.hasOwn(args, key)) || Object.keys(args).some(key => !known.has(key))) {
    throw new PreviewRefusal('invalid_arguments', `This tool takes ${required.join(', ')}${optional.length === 0 ? '' : ` and optionally ${optional.join(', ')}`}`);
  }
  return args as Readonly<Record<K, unknown> & Partial<Record<O, unknown>>>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '') throw new PreviewRefusal('invalid_arguments', `${name} must be a non-empty string`);
  return value;
}

/** The manifest of a snapshot that passed Stage 1: a preview's overlay was compiled from it. */
function manifestOf(snapshot: PluginBundleSnapshot): ByokPluginManifest {
  const file = snapshot.files.find(entry => entry.path === PLUGIN_MANIFEST_FILE);
  if (file === undefined) throw new Error('A previewed snapshot has no manifest');
  return JSON.parse(utf8.decode(file.bytes)) as ByokPluginManifest;
}

const BINDING_REFUSALS: Readonly<Record<PluginBindingBlock, string>> = {
  sign_in_required: 'The person has not signed in to this service on this device yet; they sign in under Settings.',
  secret_missing: 'The key this toolset needs is not saved on this device.',
  secret_refused: 'The service refused the key saved on this device; the person replaces it in Settings › Plugins.',
  tools_missing: 'The service does not offer every tool the draft declares.',
  external_effect_server: 'This service controls the browser or the desktop, which a plugin cannot use.',
  unreachable: 'The service could not be reached.',
};

export interface CreatorPreviewsOptions {
  readonly drafts: Pick<CreatorDrafts, 'exclusive' | 'capture' | 'notePreviewed' | 'previewed'>;
  /** Offers a draft to the person for install (#3412). */
  readonly plugins: Pick<CreatorPlugins, 'offer'>;
  /** The desktop plugin policy as it stands at the call. */
  readonly policy: () => HostPluginPolicy;
  /**
   * The Host's opener and gateway for plugin http toolsets (#3404), which checks the server against the manifest and
   * each call's arguments against the declared schema. `lineageId` is the draft's: it names the stored keys the draft
   * may use. Absent when this Host has no plugin service.
   */
  readonly connectLive?: (toolset: CompiledUserPluginToolset, lineageId: string, signal: AbortSignal) => Promise<McpRemoteClient>;
  readonly now: () => number;
}

/** The Bot and thread whose Turn makes a preview call. */
export interface PreviewCaller {
  readonly botId: string;
  readonly threadId: string;
}

/** The previews of every conversation. */
export class CreatorPreviews {
  readonly #options: CreatorPreviewsOptions;
  /** By conversation (`creatorSessionId`), then by plugin ID. */
  readonly #sessions = new Map<string, Map<string, Preview>>();

  constructor(options: CreatorPreviewsOptions) {
    this.#options = options;
  }

  /** Answers one preview tool for the conversation `session`, whose Turn runs on `caller`'s thread. */
  async call(caller: PreviewCaller, session: string, tool: string, args: unknown): Promise<CreatorOutcome> {
    try {
      return { ok: true, value: await this.#run(caller, session, tool, args) };
    } catch (error) {
      if (!(error instanceof PreviewRefusal)) throw error;
      return { ok: false, failure: { code: error.code, message: error.message } };
    }
  }

  /** Told of every draft write and delete, inside the conversation's queue (`CreatorDraftsOptions.changed`). */
  draftChanged(draft: DraftState): void {
    const preview = this.#current(draft.session, draft.pluginId);
    if (preview === undefined) return;
    if (draft.lineageId !== preview.lineageId || draft.capabilityDigest !== preview.capabilityDigest) {
      this.#end(preview);
      return;
    }
    try {
      preview.overlay = draft.snapshot === undefined ? undefined : this.#overlayOf(draft.snapshot, preview);
    } catch (error) {
      if (!(error instanceof PreviewRefusal)) throw error;
      preview.overlay = undefined;
    }
  }

  /** Ends every preview of a conversation whose session ended, with its permissions. Safe to repeat. */
  discard(session: string): void {
    for (const preview of [...this.#sessions.get(session)?.values() ?? []]) this.#end(preview);
  }

  /** Ends every preview; their live reads in flight stop. */
  close(): void {
    for (const session of [...this.#sessions.keys()]) this.discard(session);
  }

  /**
   * Checks a proposed live-read card in the Turn's outcome transaction: its draft must be exactly what
   * `request_live_reads` computes now for a running preview, so the card never shows what the Host would not allow.
   */
  validateDraft(draft: Json): string | undefined {
    if (!isRecord(draft) || typeof draft.lineageId !== 'string' || typeof draft.pluginId !== 'string') {
      return 'card_invalid_draft: The draft is not a live-read request';
    }
    const preview = [...this.#sessions.keys()]
      .map(session => this.#current(session, draft.pluginId as string))
      .find(entry => entry?.lineageId === draft.lineageId);
    if (preview === undefined) return 'creator_preview_not_running: The preview this card is for is not running';
    try {
      return this.#matches(preview, draft as unknown as PreviewReadDraft)
        ? undefined
        : 'creator_preview_read_mismatch: Propose exactly the draft request_live_reads returned';
    } catch (error) {
      if (!(error instanceof PreviewRefusal)) throw error;
      return `creator_preview_read_refused: ${error.message}`;
    }
  }

  /**
   * Issues the permission a confirmed card names, for the conversation the card's thread belongs to. Only an owner's
   * confirmation counts, and only for a draft equal to what `request_live_reads` computes now: same draft, same
   * access, same toolset, host, key and operations. A card cancelled, or past its deadline, before the grant lands issues none.
   */
  grantFromCard(session: string, draft: Json, confirmedBy: CardConfirmer | undefined, signal?: AbortSignal): Promise<{ result: Json } | { error: string }> {
    if (confirmedBy !== 'owner') return Promise.resolve({ error: 'creator_preview_read_refused: Only the person can allow live reads' });
    if (!isRecord(draft) || typeof draft.pluginId !== 'string') {
      return Promise.resolve({ error: 'card_invalid_draft: The draft is not a live-read request' });
    }
    const asked = draft as unknown as PreviewReadDraft;
    return this.#options.drafts.exclusive(session, async () => {
      const preview = this.#current(session, asked.pluginId);
      if (preview === undefined || preview.lineageId !== asked.lineageId) {
        return { error: 'creator_preview_not_running: The preview this card was for has ended' };
      }
      try {
        const { snapshot } = await this.#onDisk(preview);
        if (!this.#matches(preview, asked)) {
          return { error: 'creator_preview_read_mismatch: The draft changed since this card was proposed' };
        }
        const grant: LiveGrant = {
          toolset: asked.toolset,
          operationIds: asked.operations.map(operation => operation.id),
          origins: [asked.host],
          secretRefs: asked.secret === undefined ? [] : [asked.secret.key],
          lineageId: preview.lineageId,
          capabilityDigest: preview.capabilityDigest,
          expiresAt: this.#options.now() + asked.minutes * 60_000,
        };
        // The gateway checks the same on every call; a permission it would not honour is never issued.
        this.#liveToolset(snapshot, preview, grant, grant.operationIds);
        if (signal?.aborted) return { error: 'creator_preview_read_refused: The card was cancelled' };
        preview.grants.set(grant.toolset, grant);
        preview.expiresAt = Math.max(preview.expiresAt, grant.expiresAt);
        return { result: { toolset: grant.toolset, operations: [...grant.operationIds], until: iso(grant.expiresAt) } };
      } catch (error) {
        if (!(error instanceof PreviewRefusal)) throw error;
        return { error: `creator_preview_read_refused: ${error.message}` };
      }
    });
  }

  async #run(caller: PreviewCaller, session: string, tool: string, args: unknown): Promise<unknown> {
    switch (tool) {
      case 'start_preview': {
        const { pluginId } = argumentsOf(args, ['pluginId']);
        return this.#start(session, text(pluginId, 'pluginId'));
      }
      case 'call_draft_tool': return this.#callTool(session, args);
      case 'request_live_reads': return this.#request(caller, session, args);
      case 'preview_status': {
        const { pluginId } = argumentsOf(args, ['pluginId']);
        return this.#status(this.#running(session, text(pluginId, 'pluginId')));
      }
      case 'end_preview': {
        const { pluginId } = argumentsOf(args, ['pluginId']);
        return this.#options.drafts.exclusive(session, async () => {
          this.#end(this.#running(session, text(pluginId, 'pluginId')));
          return { ended: true };
        });
      }
      case 'request_install': {
        const { pluginId } = argumentsOf(args, ['pluginId']);
        return this.#requestInstall(session, text(pluginId, 'pluginId'));
      }
      default:
        throw new Error(`The Creator preview role has no tool ${tool}`);
    }
  }

  #start(session: string, pluginId: string): Promise<unknown> {
    return this.#options.drafts.exclusive(session, async () => {
      const draft = await this.#options.drafts.capture(session, pluginId);
      if (draft === undefined) throw new PreviewRefusal('not_found', `This conversation has no draft ${pluginId}`);
      if (draft.snapshot === undefined || draft.capabilityDigest === undefined) {
        throw new PreviewRefusal('invalid_arguments', 'The draft does not pass check_draft yet; fix what it lists first');
      }
      const current = this.#current(session, pluginId);
      const kept = current?.lineageId === draft.lineageId && current.capabilityDigest === draft.capabilityDigest ? current : undefined;
      const now = this.#options.now();
      const preview: Preview = kept ?? {
        session, pluginId, lineageId: draft.lineageId, capabilityDigest: draft.capabilityDigest, expiresAt: now,
        overlay: undefined, grants: new Map(), ended: new AbortController(),
      };
      const longestGrant = Math.max(0, ...[...preview.grants.values()].map(grant => grant.expiresAt));
      const expiresAt = Math.max(now + PREVIEW_LIFETIME_MS, longestGrant);
      const overlay = this.#overlayOf(draft.snapshot, { ...preview, expiresAt });
      if (current !== undefined && current !== kept) this.#end(current);
      preview.overlay = overlay;
      preview.expiresAt = expiresAt;
      let previews = this.#sessions.get(session);
      if (previews === undefined) this.#sessions.set(session, previews = new Map());
      previews.set(pluginId, preview);
      await this.#options.drafts.notePreviewed(session, draft.lineageId);
      return this.#status(preview);
    });
  }

  /**
   * Offers the draft as it is on disk now for install, once it would preview: the person sees it in Settings › Plugins
   * and approves its card there. Nothing here installs it, and the agent has no way to approve it.
   */
  #requestInstall(session: string, pluginId: string): Promise<unknown> {
    return this.#options.drafts.exclusive(session, async () => {
      const draft = await this.#options.drafts.capture(session, pluginId);
      if (draft === undefined) throw new PreviewRefusal('not_found', `This conversation has no draft ${pluginId}`);
      if (draft.snapshot === undefined || draft.capabilityDigest === undefined) {
        throw new PreviewRefusal('invalid_arguments', 'The draft does not pass check_draft yet; fix what it lists first');
      }
      // The same checks a preview runs: a draft that cannot preview is not offered.
      this.#overlayOf(draft.snapshot, {
        session, lineageId: draft.lineageId, capabilityDigest: draft.capabilityDigest, expiresAt: this.#options.now() + PREVIEW_LIFETIME_MS,
      });
      const offered = await this.#options.plugins.offer({
        session, lineageId: draft.lineageId, snapshot: draft.snapshot, previewed: await this.#options.drafts.previewed(session, draft.lineageId),
      });
      if (!offered.ok) {
        throw offered.reason === 'taken'
          ? new PreviewRefusal('not_allowed', `Another plugin with the ID ${pluginId} is installed on this device, and it was not made from this draft. Make this draft under another plugin ID (local.creator.<name>), then ask again.`)
          : new PreviewRefusal('unavailable', 'This app cannot change its plugins now; the person can see why in Settings › Plugins.');
      }
      switch (offered.outcome) {
        case 'installed':
          return { pluginId, lineageId: draft.lineageId, installed: true, next: 'Exactly this draft is installed and in use; there is nothing to ask.' };
        case 'install':
          return {
            pluginId, lineageId: draft.lineageId, offered: 'install',
            next: 'Tell the person the draft is ready in Settings › Plugins, under the drafts from their conversations. Its card says what it will do and which Bots may use its tools; nothing is installed until they approve it there.',
          };
        case 'update':
          return {
            pluginId, lineageId: draft.lineageId, offered: 'update',
            next: 'Tell the person an update of this plugin is ready in Settings › Plugins. If it asks for nothing new, updating keeps what they approved; otherwise its card shows only what is new.',
          };
      }
    });
  }

  async #callTool(session: string, args: unknown): Promise<unknown> {
    const parsed = argumentsOf(args, ['pluginId', 'toolset', 'tool', 'arguments'], ['live']);
    const pluginId = text(parsed.pluginId, 'pluginId');
    const toolsetId = text(parsed.toolset, 'toolset');
    const toolName = text(parsed.tool, 'tool');
    const input = parsed.arguments;
    if (!isRecord(input)) throw new PreviewRefusal('invalid_arguments', 'arguments must be an object');
    if (parsed.live !== undefined && typeof parsed.live !== 'boolean') throw new PreviewRefusal('invalid_arguments', 'live must be true or false');
    const live = parsed.live === true;

    const prepared = await this.#options.drafts.exclusive(session, async () => {
      const preview = this.#running(session, pluginId);
      const { snapshot, overlay } = await this.#onDisk(preview);
      const toolset = overlay.toolsets.find(entry => entry.localToolsetId === toolsetId);
      if (toolset === undefined) throw new PreviewRefusal('not_found', `The draft has no toolset ${toolsetId} this Host can preview`);
      const read = toolset.tools.find(entry => entry.tool === toolName);
      if (read === undefined) {
        const write = (manifestOf(snapshot).operations ?? []).some(operation =>
          operation.effect === 'write' && operation.toolset === toolsetId && operation.tool === toolName);
        throw write
          ? new PreviewRefusal('not_allowed', `${toolName} changes data, so it never runs in a preview`)
          : new PreviewRefusal('not_found', `Toolset ${toolsetId} has no read tool ${toolName}`);
      }
      if (!live) {
        const wanted = canonicalizeJson(input as JsonValue);
        const match = read.fixtures.find(entry => canonicalizeJson(entry.input as JsonValue) === wanted);
        if (match === undefined) {
          const file = `fixtures/tools/${toolsetId}/${toolName}.json`;
          throw new PreviewRefusal('not_found', read.fixtures.length === 0
            ? `${toolName} has no fixture cases; add some in ${file}`
            : `No fixture case of ${toolName} has exactly these arguments; it has ${read.fixtures.length} case${read.fixtures.length === 1 ? '' : 's'} in ${file}`);
        }
        return { source: 'simulated' as const, result: match.result };
      }
      const grant = preview.grants.get(toolsetId);
      if (grant === undefined || !grant.operationIds.includes(read.operationId)) {
        throw new PreviewRefusal('not_allowed', `The person has not allowed live reads of ${toolName}; ask with request_live_reads`);
      }
      if (this.#options.now() >= grant.expiresAt) {
        throw new PreviewRefusal('not_allowed', `The person's permission for live reads of ${toolsetId} ended at ${iso(grant.expiresAt)}; ask again with request_live_reads`);
      }
      const connect = this.#options.connectLive;
      if (connect === undefined) throw new PreviewRefusal('not_allowed', 'This Host cannot read live data in a preview');
      return {
        source: 'live' as const,
        connect,
        toolset: this.#liveToolset(snapshot, preview, grant, [read.operationId]),
        lineageId: preview.lineageId,
        until: grant.expiresAt,
        signal: preview.ended.signal,
      };
    });
    if (prepared.source === 'simulated') return { source: 'simulated', toolset: toolsetId, tool: toolName, result: prepared.result };

    // The network call runs outside the conversation's queue; ending the preview stops it.
    let client: McpRemoteClient;
    try {
      client = await prepared.connect(prepared.toolset, prepared.lineageId, prepared.signal);
    } catch (error) {
      if (prepared.signal.aborted) throw new PreviewRefusal('not_found', 'The preview ended');
      throw new PreviewRefusal('unavailable', error instanceof PluginBindingError ? BINDING_REFUSALS[error.reason] : 'The service could not be reached.');
    }
    try {
      const result = await client.callTool(toolName, input, { signal: prepared.signal });
      return { source: 'live', toolset: toolsetId, tool: toolName, until: iso(prepared.until), result };
    } catch (error) {
      if (prepared.signal.aborted) throw new PreviewRefusal('not_found', 'The preview ended');
      throw new PreviewRefusal('unavailable', `The live read failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await client.close().catch(() => {});
    }
  }

  #request(caller: PreviewCaller, session: string, args: unknown): Promise<unknown> {
    const parsed = argumentsOf(args, ['pluginId', 'operations', 'minutes']);
    const pluginId = text(parsed.pluginId, 'pluginId');
    const { operations, minutes } = parsed;
    if (!Array.isArray(operations) || operations.length === 0 || operations.length > PREVIEW_LIVE_OPERATIONS_MAX
      || !operations.every(id => typeof id === 'string') || new Set(operations).size !== operations.length) {
      throw new PreviewRefusal('invalid_arguments', `operations must name 1 to ${PREVIEW_LIVE_OPERATIONS_MAX} operation ids, each once`);
    }
    if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > PREVIEW_LIVE_MINUTES_MAX) {
      throw new PreviewRefusal('invalid_arguments', `minutes must be a whole number from 1 to ${PREVIEW_LIVE_MINUTES_MAX}`);
    }
    if (caller.threadId === mainThreadId(caller.botId)) {
      throw new PreviewRefusal('not_allowed', 'The person allows live reads on a confirmation card, which the main thread cannot show; open a thread for this work first');
    }
    return this.#options.drafts.exclusive(session, async () => {
      const preview = this.#running(session, pluginId);
      const { snapshot } = await this.#onDisk(preview);
      const draft = this.#readDraft(preview, snapshot, operations as string[], minutes);
      return {
        action: CREATOR_PREVIEW_READ_ACTION,
        draft,
        next: 'End this Turn with a confirmable_action card with exactly this action and draft, and say in its summary what the preview will read and why. Nothing is read live until the person confirms; the card\'s result says until when.',
      };
    });
  }

  /** The card draft for live reads of `operationIds`, computed from the preview's own snapshot. */
  #readDraft(preview: Preview, snapshot: PluginBundleSnapshot, operationIds: readonly string[], minutes: number): PreviewReadDraft {
    const manifest = manifestOf(snapshot);
    const operations = operationIds.map(id => {
      const operation = (manifest.operations ?? []).find(entry => entry.id === id);
      if (operation === undefined) throw new PreviewRefusal('not_found', `The draft has no operation ${id}`);
      if (operation.effect !== 'read') throw new PreviewRefusal('not_allowed', `${id} changes data, so it never runs in a preview`);
      return operation;
    });
    const toolsetId = operations[0]?.toolset;
    if (toolsetId === undefined || operations.some(operation => operation.toolset !== toolsetId)) {
      throw new PreviewRefusal('invalid_arguments', 'Ask for the operations of one toolset at a time');
    }
    const declaration = (manifest.toolsets ?? []).find(entry => entry.id === toolsetId);
    if (declaration === undefined || declaration.transport !== 'http') {
      throw new PreviewRefusal('not_allowed', 'This Host runs no plugin scripts, so only an http toolset reads live');
    }
    const previewed = preview.overlay?.toolsets.find(entry => entry.localToolsetId === toolsetId);
    for (const operation of operations) {
      if (!previewed?.tools.some(tool => tool.operationId === operation.id)) {
        throw new PreviewRefusal('not_allowed', `This Host leaves ${operation.id} out of the draft, so it cannot read live`);
      }
    }
    const secretKey = declaration.auth.kind === 'bearer-secret' ? declaration.auth.secretKey : undefined;
    const secret = secretKey === undefined ? undefined
      : { key: secretKey, title: (manifest.secrets ?? []).find(entry => entry.key === secretKey)?.title ?? secretKey };
    return {
      pluginId: preview.pluginId,
      lineageId: preview.lineageId,
      capabilityDigest: preview.capabilityDigest,
      plugin: manifest.name,
      toolset: toolsetId,
      host: new URL(declaration.url).hostname,
      ...(secret === undefined ? {} : { secret }),
      operations: operations.map(operation => ({ id: operation.id, label: operation.label ?? operation.tool })),
      minutes,
    };
  }

  /** Whether `asked` is exactly the draft the Host computes now for the same operations and minutes. */
  #matches(preview: Preview, asked: PreviewReadDraft): boolean {
    if (preview.overlay === undefined) throw new PreviewRefusal('invalid_arguments', 'The draft\'s last edit does not pass check_draft');
    const expected = this.#readDraft(preview, preview.overlay.snapshot, asked.operations.map(operation => operation.id), asked.minutes);
    return canonicalizeJson(expected as unknown as JsonValue) === canonicalizeJson(asked as unknown as JsonValue);
  }

  /**
   * The live connection a permission allows for `operationIds`, compiled from the draft as it is on disk now: the
   * snapshot must still ask for the access the permission was given for, and the permission must cover every read.
   */
  #liveToolset(snapshot: PluginBundleSnapshot, preview: Preview, grant: LiveGrant, operationIds: readonly string[]): CompiledUserPluginToolset {
    const overlay = this.#overlayOf(snapshot, { ...preview, capabilityDigest: grant.capabilityDigest, expiresAt: grant.expiresAt }, grant);
    const live = overlay.toolsets.find(entry => entry.localToolsetId === grant.toolset)?.live;
    if (live === undefined || operationIds.some(id => !live.operationIds.includes(id))) {
      throw new PreviewRefusal('not_allowed', 'The permission does not cover everything this toolset reaches');
    }
    return live.toolset;
  }

  #overlayOf(
    snapshot: PluginBundleSnapshot,
    preview: Pick<Preview, 'session' | 'lineageId' | 'capabilityDigest' | 'expiresAt'>,
    grant?: LiveGrant,
  ): PluginPreviewOverlay {
    const result = compileSessionPreview({ snapshot, priority: 0 }, this.#options.policy(), {
      sessionId: preview.session,
      draftLineageId: preview.lineageId,
      capabilityDigest: preview.capabilityDigest,
      contentDigest: snapshot.contentDigest,
      expiresAt: preview.expiresAt,
      approvedReadOperationIds: grant?.operationIds ?? [],
      approvedNetworkHosts: grant?.origins ?? [],
      approvedSecretRefs: grant?.secretRefs ?? [],
      allowExternalWrites: false,
      allowRoutines: false,
    });
    if (result.ok) return result.overlay;
    const issues = result.issues.slice(0, 5).map(issue => `${issue.pointer || '/'} ${issue.detail}`).join('; ');
    throw new PreviewRefusal('invalid_arguments', `The draft cannot be previewed: ${issues}`);
  }

  /**
   * The draft on disk, which must still be the bytes the overlay was built from. A file changed outside Creator ends
   * the preview with its permissions: the Host can no longer say what they would reach.
   */
  async #onDisk(preview: Preview): Promise<{ readonly snapshot: PluginBundleSnapshot; readonly overlay: PluginPreviewOverlay }> {
    const { overlay } = preview;
    if (overlay === undefined) {
      throw new PreviewRefusal('invalid_arguments', 'The draft\'s last edit does not pass check_draft; the preview answers again once it does');
    }
    const draft = await this.#options.drafts.capture(preview.session, preview.pluginId);
    if (draft?.lineageId !== preview.lineageId || draft.snapshot?.contentDigest !== overlay.contentDigest) {
      this.#end(preview);
      throw new PreviewRefusal('not_found', 'The draft changed outside Creator, so its preview ended with any live reads; call start_preview again');
    }
    return { snapshot: draft.snapshot, overlay };
  }

  /** A running preview; refused when there is none. */
  #running(session: string, pluginId: string): Preview {
    const preview = this.#current(session, pluginId);
    if (preview === undefined) throw new PreviewRefusal('not_found', `No preview of ${pluginId} is running in this conversation; call start_preview`);
    return preview;
  }

  /** The preview, unless it has expired: an expired one ends here. */
  #current(session: string, pluginId: string): Preview | undefined {
    const preview = this.#sessions.get(session)?.get(pluginId);
    if (preview === undefined || this.#options.now() < preview.expiresAt) return preview;
    this.#end(preview);
    return undefined;
  }

  #end(preview: Preview): void {
    preview.ended.abort();
    const previews = this.#sessions.get(preview.session);
    if (previews?.get(preview.pluginId) !== preview) return;
    previews.delete(preview.pluginId);
    if (previews.size === 0) this.#sessions.delete(preview.session);
  }

  #status(preview: Preview): unknown {
    const now = this.#options.now();
    const { overlay } = preview;
    return {
      pluginId: preview.pluginId,
      lineageId: preview.lineageId,
      endsAt: iso(preview.expiresAt),
      ...(overlay === undefined
        ? { waiting: 'The draft\'s last edit does not pass check_draft; the preview answers again once it does.' }
        : {
            toolsets: overlay.toolsets.map(toolset => ({
              toolset: toolset.localToolsetId,
              tools: toolset.tools.map(tool => ({ tool: tool.tool, operation: tool.operationId, fixtureCases: tool.fixtures.length })),
            })),
            neverRuns: { writeOperations: overlay.withheld.writes, routines: overlay.withheld.routines },
          }),
      liveReads: [...preview.grants.values()].map(grant => ({
        toolset: grant.toolset, operations: grant.operationIds, hosts: grant.origins, until: iso(grant.expiresAt),
        ended: now >= grant.expiresAt,
      })),
    };
  }
}

/**
 * The connector of the live-read card: it takes over a started `creator_preview_read` card and settles it with the
 * permission it issued, or the reason it issued none. The card's own thread names the conversation it applies to.
 */
export function previewReadConnector(
  previews: Pick<CreatorPreviews, 'grantFromCard'>,
  port: CardPort,
  cardThread: (cardId: string) => CardThread | undefined,
): (card: CardStart, signal: AbortSignal) => boolean {
  return (card, signal) => {
    if (card.action !== CREATOR_PREVIEW_READ_ACTION) return false;
    const thread = cardThread(card.id);
    const outcome = thread === undefined
      ? Promise.resolve({ error: 'creator_preview_not_running: The card has no conversation' })
      : previews.grantFromCard(creatorSessionId(thread.botId, thread.threadId), card.draft, thread.confirmedBy, signal);
    void outcome
      .catch((error: unknown) => ({ error: `creator_preview_read_failed: ${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 500)}` }))
      .then(async settled => {
        if (signal.aborted) return;
        await port.settle(card.id, settled);
      })
      .catch((error: unknown) => { console.error(`Creator live-read card ${card.id} could not settle:`, error); });
    return true;
  };
}
