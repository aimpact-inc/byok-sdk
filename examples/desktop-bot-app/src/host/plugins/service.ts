/**
 * The desktop's installed plugins (#3411, PRD §6.2 steps 4–5): install, update, revoke and remove, over one
 * composition generation publisher.
 *
 * The publisher's participants run in this order: the snapshot store, the plugin http toolsets, the daemon's Skills
 * (through the Skills controller, their one owner) and the plugin UI slots. A change is published first and saved
 * second, so a failed publish leaves both the running generation and the saved record as they were. Revoking is the
 * exception: it closes the plugin's connections at once, before anything else, and only then saves and publishes.
 */
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  compilePluginProfile, CompositionGenerationPublisher, pluginSnapshotStoreParticipant, snapshotPluginBundle,
  verifyPluginSnapshotDirectory,
  type CompiledPluginProfile, type CompilePluginProfileResult, type CompiledPluginWriteBinding,
  type CompositionGenerationParticipant, type HostPluginPolicy, type PluginBundleInput, type PluginBundleSnapshot,
  type PublishGenerationResult,
} from '@byok-sdk/client/plugin-profile';
import type { SecretStore } from '@byok-sdk/keys';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import type { McpToolsetsController } from '../settings/domain.ts';
import {
  approvalOf, blockOf, botSelectionOf, bundledPlugins, capturePlugin, cardOf, grantOf, keyEntriesOf, lineageOf, manifestOf, pluginKeysOf,
  signInUrlsOf, snapshotRecordOf, toolsetSourceOf, writeConfirmationsOf, type CaptureResult,
} from './install.ts';
import { STILL_ENABLED_AFTER_MS, type PluginMetric, type PluginMetrics } from './metrics.ts';
import { reconcileWrite, writeKey, type PluginWriteJournal } from './reconcile.ts';
import type {
  InstalledPlugin, InstalledPluginsFile, InstalledPluginSource, InstalledPluginsStore, PluginWriteAttempt,
} from './store.ts';
import { CREATOR_INSTALLS_MAX, EMPTY_INSTALLED_PLUGINS } from './store.ts';
import { pluginSecrets, PluginHttpToolsets, type PluginSecrets, type PluginToolsetPorts } from './toolsets.ts';
import type {
  BotPluginToolset, InstalledPluginView, PluginApproveParams, PluginAttention, PluginKeyView, PluginMetricsView, PluginRefusal,
  PluginReviewResult, PluginsMutationResult, PluginSourceParams, PluginStatus, PluginsView, PluginUninstallParams,
  PluginUpgradeResult, PluginWriteView,
} from './types.ts';

/** How long one read-back of an unknown write may take. */
const READ_BACK_TIMEOUT_MS = 30_000;
/** How long opening a plugin's connections after a key change may take. */
const KEY_CHECK_TIMEOUT_MS = 15_000;
/** How long the plugins page waits for the key store to say whether it holds a key. */
const KEY_STORED_TIMEOUT_MS = 5_000;
/** Cards kept for an answer; an older one is answered with `review_expired`. */
const REVIEWS_KEPT = 16;
/** Unknown writes the record holds; past this a new write is refused rather than sent unrecorded. */
const WRITES_KEPT = 1000;
/** Drafts offered for install at once; past this the oldest offer goes. */
const OFFERS_KEPT = 16;
/** How often a running Host checks which Creator installs have been on for 7 days. */
const STILL_ENABLED_CHECK_INTERVAL_MS = 60 * 60_000;

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The subsystems a generation switches, in publish order. Plugin routines are not among them yet (see #3411). */
export interface PluginParticipants {
  /** The user-connected MCP registry the plugin http toolsets join. */
  readonly registry: Pick<McpToolsetsController, 'replacePluginToolsets'>;
  /** `SkillsController.pluginSkillsParticipant()`: the daemon's Skills have one owner. */
  readonly skills: CompositionGenerationParticipant;
  /** The one place plugin UI slots register (#3406). */
  readonly slots?: CompositionGenerationParticipant;
}

export interface PluginServicePorts {
  readonly store: InstalledPluginsStore;
  /** The counts-only metrics (#3412): this service counts installs and the 7-day check; Creator counts its steps. */
  readonly metrics: PluginMetrics;
  /** The Host's policy now. Reserved names change as the person edits the library, so every compile asks again. */
  readonly policy: () => HostPluginPolicy;
  /** Absolute folder of the plugins this app ships, when it ships any. */
  readonly bundledRoot?: string;
  readonly secretStore: SecretStore<string>;
  readonly oauth: PluginToolsetPorts['oauth'];
  readonly connectHttp: PluginToolsetPorts['connectHttp'];
  readonly shutdown: AbortSignal;
  readonly log: (message: string) => void;
  /** The plugins page has something new to show. */
  readonly changed: () => void;
  readonly now?: () => number;
}

/** A plugin whose approved files loaded. */
interface Loaded {
  readonly snapshot: PluginBundleSnapshot;
  readonly manifest: Readonly<ByokPluginManifest>;
}

/** A card waiting for an answer: exactly the files it describes. */
interface Review extends Loaded {
  readonly source: InstalledPluginSource;
  readonly blocked: boolean;
  /** For a Creator draft: whether its conversation previewed it. */
  readonly previewed: boolean;
}

/** A draft a Creator conversation asked the person to install (#3412). */
export interface PluginDraftOffer {
  /** The conversation that offered it (`creatorSessionId`): its end withdraws the offer. */
  readonly session: string;
  /** The lineage the Host gave the draft; it names the plugin's source once installed. */
  readonly lineageId: string;
  /** The draft as the loader captured it, as `local-creator`. */
  readonly snapshot: PluginBundleSnapshot;
  readonly previewed: boolean;
}

/**
 * `install`: the person can install it from Settings › Plugins. `update`: an earlier version of this draft is installed,
 * and the person can update it there. `installed`: exactly these files are installed and in use. `taken`: another plugin
 * with this ID, not made from this draft, is installed. `unavailable`: the plugins record cannot change now.
 */
export type PluginDraftOfferResult =
  | { readonly ok: true; readonly outcome: 'install' | 'update' | 'installed' }
  | { readonly ok: false; readonly reason: 'taken' | 'unavailable' };

/** The Creator steps the Creator itself counts, each the first time it happens. */
export type CreatorMetric = Extract<PluginMetric, 'conversations' | 'previewable' | 'previews'>;

/** What the Creator reaches of the installed plugins (#3412). */
export interface CreatorPlugins {
  offer(offer: PluginDraftOffer): Promise<PluginDraftOfferResult>;
  /** Withdraws every offer of a conversation that ended. */
  withdraw(session: string): void;
  /** Counts one Creator step; it never throws. */
  count(metric: CreatorMetric): Promise<void>;
}

/** A draft waiting for the person, with the conversation that offered it. */
interface Offer extends Loaded {
  readonly session: string;
  readonly lineageId: string;
  readonly previewed: boolean;
}

const ATTENTION = {
  sign_in_required: 'sign_in',
  secret_missing: 'secret',
  secret_refused: 'secret_refused',
  unreachable: 'unreachable',
  tools_missing: 'tools_missing',
  external_effect_server: 'refused',
} as const satisfies Record<string, PluginAttention>;

function withPlugin(record: InstalledPluginsFile, pluginId: string, entry: InstalledPlugin | undefined): InstalledPluginsFile {
  const plugins = { ...record.plugins };
  if (entry === undefined) delete plugins[pluginId];
  else plugins[pluginId] = entry;
  return { ...record, plugins };
}

function describeFailure(result: Extract<CompilePluginProfileResult, { ok: false }>): string {
  const issues = result.issues.map(issue => `${issue.code} at ${issue.pointer || '/'}: ${issue.detail}`).join('; ');
  return `${result.status}${result.failedPluginId === undefined ? '' : ` (${result.failedPluginId})`}: ${issues}`;
}

function describePublish(result: Extract<PublishGenerationResult, { ok: false }>): string {
  if (result.reason === 'snapshot-mismatch') return `the files of ${result.pluginId} changed`;
  if (result.reason === 'connection-revoked') return `a revoked connection of ${result.pluginId} is still in it`;
  return `${result.reason} in ${result.participant}: ${detail(result.error)}`;
}

export class PluginService {
  /** Resolves plugin connections for the daemon and the routine checks, and authorizes plugin tool calls. */
  readonly toolsets: PluginHttpToolsets;
  readonly #secrets: PluginSecrets;
  /** The Creator lineage of each plugin in a compiled profile. Set as it compiles: a publish runs before its record is saved. */
  readonly #lineages = new WeakMap<CompiledPluginProfile, ReadonlyMap<string, string | undefined>>();
  #publisher: CompositionGenerationPublisher | undefined;
  #state: 'stopped' | 'ready' | 'damaged' = 'stopped';
  /** The saved record, as last written. */
  #record: InstalledPluginsFile = EMPTY_INSTALLED_PLUGINS;
  /** Installed plugins whose approved files loaded, approved or not. */
  #loaded: ReadonlyMap<string, Loaded> = new Map();
  /** Approved plugins left out of the generation: their files no longer match, or compile refused them at start. */
  #unavailable: ReadonlySet<string> = new Set();
  /**
   * Revoked in this run, but the record could not be saved. Its connections stay closed and it stays out of every
   * generation until it is approved again or removed; a restart may load it again, which the person was told.
   */
  readonly #revoked = new Set<string>();
  readonly #reviews = new Map<string, Review>();
  /** By lineage ID, oldest first. */
  readonly #offers = new Map<string, Offer>();
  #stillEnabledTimer: ReturnType<typeof setInterval> | undefined;
  #operations: Promise<unknown> = Promise.resolve();
  #saving: Promise<unknown> = Promise.resolve();
  readonly #background = new Set<Promise<void>>();

  constructor(private readonly ports: PluginServicePorts) {
    this.#secrets = pluginSecrets(ports.secretStore);
    this.toolsets = new PluginHttpToolsets({
      oauth: ports.oauth, connectHttp: ports.connectHttp, secrets: this.#secrets,
      lineage: (profile, pluginId) => {
        const lineages = this.#lineages.get(profile);
        if (lineages === undefined || !lineages.has(pluginId)) throw new Error(`The install source of ${pluginId} is not known`);
        return lineages.get(pluginId);
      },
      shutdown: ports.shutdown, journal: this.#journal, pin: this.#pin,
    });
  }

  #now(): number {
    return this.ports.now?.() ?? Date.now();
  }

  get #live(): CompositionGenerationPublisher {
    if (this.#publisher === undefined) throw new Error('The plugin service has not started');
    return this.#publisher;
  }

  /**
   * Open the record and publish the installed plugins. Each plugin's approved files are read back from the snapshot
   * store and checked against their digest; one that fails, or that compile refuses, is left out with a log line and
   * the others load. A damaged record is logged and left as it is: no plugin runs and nothing can change.
   */
  async start(participants: PluginParticipants): Promise<void> {
    if (this.#publisher !== undefined) throw new Error('The plugin service has already started');
    this.#publisher = new CompositionGenerationPublisher([
      pluginSnapshotStoreParticipant(),
      this.toolsets.participant(participants.registry),
      participants.skills,
      ...(participants.slots === undefined ? [] : [participants.slots]),
    ]);
    await this.#exclusive(() => this.#open());
    if (this.#state === 'ready') {
      for (const attempt of this.#record.writes) if (attempt.state === 'unknown') this.#inBackground(this.#settle(attempt.id));
      await this.#exclusive(() => this.#checkStillEnabled());
      // A Host that runs for days checks its installs as they turn 7 days old, not only at the next start.
      this.#stillEnabledTimer = setInterval(() => this.#inBackground(this.#exclusive(() => this.#checkStillEnabled())), STILL_ENABLED_CHECK_INTERVAL_MS);
      this.#stillEnabledTimer.unref();
      this.ports.shutdown.addEventListener('abort', () => clearInterval(this.#stillEnabledTimer), { once: true });
    }
  }

  async #open(): Promise<void> {
    let record: InstalledPluginsFile;
    try {
      record = await this.ports.store.read();
    } catch (error) {
      this.#state = 'damaged';
      this.ports.log(`plugins: ${detail(error)}. No plugin runs until the file is repaired or removed.`);
      return;
    }
    this.#record = record;
    this.#state = 'ready';
    // A write still on its way when the Host stopped: no one knows whether it finished.
    if (record.writes.some(attempt => attempt.state === 'sent')) {
      await this.#update(current => ({
        ...current, writes: current.writes.map(attempt => (attempt.state === 'sent' ? { ...attempt, state: 'unknown' as const } : attempt)),
      })).catch(error => this.ports.log(`plugins: could not save the unfinished writes: ${detail(error)}`));
    }
    const root = this.ports.policy().snapshotStoreRoot;
    await this.#prune(root);
    const loaded = new Map<string, Loaded>();
    const unavailable = new Set<string>();
    for (const [pluginId, entry] of Object.entries(record.plugins)) {
      const plugin = await this.#loadStored(root, pluginId, entry);
      if (plugin === undefined) {
        unavailable.add(pluginId);
        this.ports.log(`plugins: the saved files of ${pluginId} no longer match what was approved; it stays off`);
      } else {
        loaded.set(pluginId, plugin);
      }
    }
    this.#loaded = loaded;
    this.#unavailable = await this.#publishAll(unavailable);
  }

  /** Publish every approved plugin that compiles and switches, leaving out one at a time those that do not. */
  async #publishAll(unavailable: Set<string>): Promise<ReadonlySet<string>> {
    const publisher = this.#live;
    const approved = Object.entries(this.#record.plugins).filter(([, entry]) => entry.approval !== undefined).map(([pluginId]) => pluginId);
    for (;;) {
      const result = this.#compile(this.#record, this.#loaded, unavailable);
      if (!result.ok) {
        this.ports.log(`plugins: compile refused the installed plugins: ${describeFailure(result)}`);
        const failed = result.failedPluginId;
        if (failed !== undefined && approved.includes(failed) && !unavailable.has(failed)) unavailable.add(failed);
        else for (const pluginId of approved) unavailable.add(pluginId);
        continue;
      }
      const published = await publisher.publish(result.profile);
      if (published.ok) return unavailable;
      this.ports.log(`plugins: the installed plugins could not be switched on: ${describePublish(published)}`);
      if (result.profile.plugins.length === 0) return unavailable;
      if (published.reason === 'snapshot-mismatch') unavailable.add(published.pluginId);
      else for (const pluginId of approved) unavailable.add(pluginId);
    }
  }

  /** Remove the snapshot folders no installed plugin names. Only at start, before any task can hold one. */
  async #prune(root: string): Promise<void> {
    const keep = new Set(Object.values(this.#record.plugins).map(entry => entry.snapshot.contentDigest));
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || keep.has(entry.name)) continue;
      if (!/^[0-9a-f]{64}$/u.test(entry.name) && !entry.name.startsWith('.staging-')) continue;
      await rm(path.join(root, entry.name), { recursive: true, force: true })
        .catch(error => this.ports.log(`plugins: could not remove an unused plugin copy: ${detail(error)}`));
    }
  }

  async #loadStored(root: string, pluginId: string, entry: InstalledPlugin): Promise<Loaded | undefined> {
    const directory = path.join(root, entry.snapshot.contentDigest);
    try {
      if (!await verifyPluginSnapshotDirectory(directory, entry.snapshot.contentDigest)) return undefined;
      const captured = await snapshotPluginBundle(directory, { trustDomain: entry.trustDomain });
      if (!captured.ok || captured.snapshot.contentDigest !== entry.snapshot.contentDigest || captured.snapshot.pluginId !== pluginId) {
        return undefined;
      }
      return { snapshot: captured.snapshot, manifest: manifestOf(captured.snapshot) };
    } catch {
      return undefined;
    }
  }

  /** The plugins every compile leaves out now, but for `except`, which the person is approving again. */
  #excluded(except?: string): Set<string> {
    const excluded = new Set([...this.#unavailable, ...this.#revoked]);
    if (except !== undefined) excluded.delete(except);
    return excluded;
  }

  /** Compile the approved plugins of `record` whose files are in `loaded`, leaving out `excluded`. */
  #compile(record: InstalledPluginsFile, loaded: ReadonlyMap<string, Loaded>, excluded: ReadonlySet<string>): CompilePluginProfileResult {
    const inputs: PluginBundleInput[] = [];
    const lineages = new Map<string, string | undefined>();
    for (const [pluginId, entry] of Object.entries(record.plugins)) {
      const plugin = loaded.get(pluginId);
      if (plugin === undefined || excluded.has(pluginId)) continue;
      const approvalGrant = grantOf(entry, plugin.snapshot, plugin.manifest);
      if (approvalGrant === undefined) continue;
      inputs.push({ snapshot: plugin.snapshot, approvalGrant, priority: entry.priority });
      lineages.set(pluginId, lineageOf(entry.source));
    }
    const result = compilePluginProfile(inputs, this.ports.policy());
    if (result.ok) this.#lineages.set(result.profile, lineages);
    return result;
  }

  /** Run one change at a time: a card, an approval, an update, a revocation or a removal. */
  #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#operations.then(run);
    this.#operations = next.catch(() => undefined);
    return next;
  }

  /** Save one change to the record. Changes apply in order, each to the record the previous one saved. */
  #update(change: (record: InstalledPluginsFile) => InstalledPluginsFile): Promise<void> {
    const run = this.#saving.then(async () => {
      if (this.#state !== 'ready') throw new Error('The installed plugins record is not open');
      const next = change(this.#record);
      await this.ports.store.write(next);
      this.#record = next;
    });
    this.#saving = run.catch(() => undefined);
    return run;
  }

  #inBackground(work: Promise<void>): void {
    const tracked = work.catch(error => this.ports.log(`plugins: ${detail(error)}`)).finally(() => this.#background.delete(tracked));
    this.#background.add(tracked);
  }

  /** Wait for the changes and read-backs under way. Call after aborting `shutdown`. */
  async close(): Promise<void> {
    clearInterval(this.#stillEnabledTimer);
    await this.#operations;
    while (this.#background.size > 0) await Promise.all([...this.#background]);
    await this.#saving;
    await this.ports.metrics.close();
  }

  /**
   * Publish the record `change` makes, then save it. When the publish fails nothing changed. When the save fails, the
   * previous generation is published again, so what runs is what a restart loads.
   */
  async #switch(
    change: (record: InstalledPluginsFile) => InstalledPluginsFile, loaded: ReadonlyMap<string, Loaded>, pluginId: string,
  ): Promise<PluginRefusal | undefined> {
    const publisher = this.#live;
    const result = this.#compile(change(this.#record), loaded, this.#excluded(pluginId));
    if (!result.ok) {
      this.ports.log(`plugins: ${pluginId} cannot be switched on: ${describeFailure(result)}`);
      return result.failedPluginId === pluginId ? 'blocked' : 'install_failed';
    }
    const previous = publisher.current?.profile;
    const published = await publisher.publish(result.profile);
    if (!published.ok) {
      this.ports.log(`plugins: ${pluginId} could not be switched on: ${describePublish(published)}`);
      return 'install_failed';
    }
    try {
      await this.#update(change);
    } catch (error) {
      this.ports.log(`plugins: the change to ${pluginId} could not be saved: ${detail(error)}`);
      if (previous !== undefined) {
        const back = await publisher.publish(previous);
        if (!back.ok) this.ports.log(`plugins: the previous plugins could not be switched back on: ${describePublish(back)}`);
      }
      return 'not_saved';
    }
    this.#loaded = loaded;
    this.#unavailable = new Set([...this.#unavailable].filter(id => id !== pluginId));
    this.#revoked.delete(pluginId);
    this.ports.changed();
    return undefined;
  }

  #withLoaded(pluginId: string, plugin: Loaded | undefined): ReadonlyMap<string, Loaded> {
    const next = new Map(this.#loaded);
    if (plugin === undefined) next.delete(pluginId);
    else next.set(pluginId, plugin);
    return next;
  }

  #nextPriority(): number {
    return Math.max(-1, ...Object.values(this.#record.plugins).map(entry => entry.priority)) + 1;
  }

  /** Throws before start. Every change is refused while the record is damaged. */
  #refusal(): PluginRefusal | undefined {
    if (this.#publisher === undefined) throw new Error('The plugin service has not started');
    return this.#state === 'ready' ? undefined : 'damaged';
  }

  // --- Cards ----------------------------------------------------------------------------------------------------------

  /**
   * The card for `plugin` from `source`. What would run is learned by compiling it with everything approved; an
   * installed, approved plugin's card lists only what this version adds.
   */
  async #review(source: InstalledPluginSource, plugin: Loaded, previewed = false): Promise<PluginReviewResult> {
    const { snapshot, manifest } = plugin;
    const entry = this.#record.plugins[manifest.id];
    // A plugin's ID belongs to the draft lineage, or the lack of one, it was first installed from (#3412).
    if (entry !== undefined && lineageOf(entry.source) !== lineageOf(source)) {
      this.ports.log(`plugins: ${manifest.id} is installed from another source, so this one cannot take its place`);
      return { ok: false, code: 'taken' };
    }
    const provisional: InstalledPlugin = {
      source, trustDomain: snapshot.trustDomain, priority: entry?.priority ?? this.#nextPriority(),
      snapshot: snapshotRecordOf(snapshot, manifest), approval: approvalOf(manifest, randomUUID(), 0),
      bots: botSelectionOf(manifest, []), keyEntries: [], writeConfirmations: {},
    };
    const result = this.#compile(withPlugin(this.#record, manifest.id, provisional), this.#withLoaded(manifest.id, plugin), this.#excluded(manifest.id));
    if (!result.ok) this.ports.log(`plugins: ${manifest.id} cannot be installed: ${describeFailure(result)}`);
    const installed = entry?.approval === undefined || this.#revoked.has(manifest.id) ? undefined : this.#loaded.get(manifest.id);
    const notices = (profile: CompiledPluginProfile | undefined) => (profile?.degradedNotices ?? []).filter(notice => notice.pluginId === manifest.id);
    // An OAuth toolset the person already signed in to in Settings › Tools binds with that sign-in.
    const signedIn = new Set<string>();
    for (const url of new Set([...signInUrlsOf(manifest), ...(installed === undefined ? [] : signInUrlsOf(installed.manifest))])) {
      // A sign-in that cannot be read has to be made again, which is what the card then says.
      const state = await this.ports.oauth.status(url).catch(error => {
        this.ports.log(`plugins: the sign-in of ${manifest.id} could not be read: ${detail(error)}`);
        return 'none' as const;
      });
      if (state === 'connected') signedIn.add(url);
    }
    const card = cardOf({
      snapshot, manifest,
      notices: result.ok ? notices(result.profile) : [],
      ...(result.ok ? {} : { blocked: blockOf(result) }),
      ...(installed === undefined || installed.snapshot.contentDigest === snapshot.contentDigest
        ? {}
        : { previous: { manifest: installed.manifest, notices: notices(this.#publisher?.current?.profile) } }),
      chosenBots: [...new Set(Object.values(entry?.bots ?? {}).flat())],
      signedIn,
    });
    const reviewId = randomUUID();
    this.#reviews.set(reviewId, { source, snapshot, manifest, blocked: !result.ok, previewed });
    for (const old of this.#reviews.keys()) {
      if (this.#reviews.size <= REVIEWS_KEPT) break;
      this.#reviews.delete(old);
    }
    return { ok: true, reviewId, card };
  }

  /**
   * Read a plugin from a folder, from the plugins this app ships or from a Creator draft's offer, and describe it for
   * approval. Nothing is saved.
   */
  install(source: PluginSourceParams): Promise<PluginReviewResult> {
    return this.#exclusive(async () => {
      const refused = this.#refusal();
      if (refused !== undefined) return { ok: false, code: refused };
      if (source.kind === 'creator') {
        // The conversation that offered it ended, or a newer offer replaced it: the list shows what holds now.
        const offer = this.#offers.get(source.lineageId);
        if (offer === undefined) return { ok: false, code: 'review_expired' };
        return await this.#review({ kind: 'creator', lineageId: offer.lineageId }, offer, offer.previewed);
      }
      const captured = await capturePlugin(source, this.ports.bundledRoot);
      if (!captured.ok) {
        this.ports.log(`plugins: the ${source.kind} plugin could not be read: ${JSON.stringify(captured.issues)}`);
        return { ok: false, code: 'unreadable' };
      }
      return await this.#review(source, captured);
    });
  }

  /** The card of an installed plugin, as it was approved: to see what it does, or to turn it back on. */
  inspect(pluginId: string): Promise<PluginReviewResult> {
    return this.#exclusive(async () => {
      const refused = this.#refusal();
      if (refused !== undefined) return { ok: false, code: refused };
      const entry = this.#record.plugins[pluginId];
      if (entry === undefined) return { ok: false, code: 'not_installed' };
      const plugin = this.#loaded.get(pluginId);
      if (plugin === undefined) return { ok: false, code: 'unreadable' };
      return await this.#review(entry.source, plugin);
    });
  }

  /**
   * The person approved a card: record the approval, the Bot selection and a write confirmation for each write, and
   * switch the plugin on. Each approval gets a new revision, so a connection revoked before never opens again.
   */
  approve(params: PluginApproveParams): Promise<PluginsMutationResult> {
    return this.#exclusive(async () => {
      const refused = this.#refusal();
      if (refused !== undefined) return { ok: false, code: refused };
      const review = this.#reviews.get(params.reviewId);
      if (review === undefined) return { ok: false, code: 'review_expired' };
      if (review.blocked) return { ok: false, code: 'blocked' };
      const { snapshot, manifest } = review;
      const existing = this.#record.plugins[manifest.id];
      if (existing !== undefined && lineageOf(existing.source) !== lineageOf(review.source)) return { ok: false, code: 'taken' };
      const now = this.#now();
      const entry: InstalledPlugin = {
        source: review.source, trustDomain: snapshot.trustDomain, priority: existing?.priority ?? this.#nextPriority(),
        snapshot: snapshotRecordOf(snapshot, manifest),
        approval: approvalOf(manifest, randomUUID(), now),
        bots: botSelectionOf(manifest, params.bots),
        keyEntries: keyEntriesOf(existing, manifest, review.source),
        writeConfirmations: writeConfirmationsOf(snapshot, manifest, now),
      };
      // A Creator draft's first install is noted with the install, by lineage, and starts its 7-day check. An update, a
      // new approval or the same draft installed again after a removal is not another first install.
      const lineageId = review.source.kind === 'creator' ? review.source.lineageId : undefined;
      const first = lineageId !== undefined && this.#record.creatorInstalls[lineageId] === undefined
        && Object.keys(this.#record.creatorInstalls).length < CREATOR_INSTALLS_MAX ? lineageId : undefined;
      const refusal = await this.#switch(record => withPlugin(
        first === undefined ? record : { ...record, creatorInstalls: { ...record.creatorInstalls, [first]: { installedAt: now, checked: false } } },
        manifest.id, entry,
      ), this.#withLoaded(manifest.id, review), manifest.id);
      if (refusal !== undefined) return { ok: false, code: refusal };
      this.#reviews.delete(params.reviewId);
      if (lineageId !== undefined) this.#settleOffer(lineageId, snapshot);
      if (first !== undefined) {
        await this.ports.metrics.count('installs', now);
        if (review.previewed) await this.ports.metrics.count('installsAfterPreview', now);
      }
      return { ok: true, view: await this.view() };
    });
  }

  /**
   * Read the plugin again from where it was installed. An update that asks for nothing new, from the same author,
   * keeps the approval and switches over; tasks already running finish on the version they started with. Anything
   * new, or a plugin that is off, needs the card again.
   */
  upgrade(pluginId: string): Promise<PluginUpgradeResult> {
    return this.#exclusive(async () => {
      const refused = this.#refusal();
      if (refused !== undefined) return { ok: false, code: refused };
      const entry = this.#record.plugins[pluginId];
      if (entry === undefined) return { ok: false, code: 'not_installed' };
      let captured: CaptureResult;
      let previewed = false;
      if (entry.source.kind === 'creator') {
        // A Creator draft's newer files are the newest offer of its lineage; without one there is nothing new.
        const offer = this.#offers.get(entry.source.lineageId);
        if (offer === undefined) return { ok: true, outcome: 'current', view: await this.view() };
        captured = { ok: true, snapshot: offer.snapshot, manifest: offer.manifest };
        previewed = offer.previewed;
      } else {
        captured = await capturePlugin(entry.source, this.ports.bundledRoot);
      }
      if (!captured.ok || captured.snapshot.pluginId !== pluginId) {
        this.ports.log(`plugins: ${pluginId} could not be read again: ${captured.ok ? `the folder now holds ${captured.snapshot.pluginId}` : JSON.stringify(captured.issues)}`);
        return { ok: false, code: 'unreadable' };
      }
      const { snapshot, manifest } = captured;
      if (snapshot.contentDigest === entry.snapshot.contentDigest && this.#loaded.has(pluginId)) {
        if (entry.source.kind === 'creator') this.#settleOffer(entry.source.lineageId, snapshot);
        return { ok: true, outcome: 'current', view: await this.view() };
      }
      const loaded = this.#withLoaded(pluginId, captured);
      // The approval as given, checked against the new files: compile says whether it still covers them.
      const carried = entry.approval === undefined || this.#revoked.has(pluginId)
        ? undefined
        : this.#compile(this.#record, loaded, this.#excluded(pluginId));
      if (carried === undefined || !carried.ok) {
        const review = await this.#review(entry.source, captured, previewed);
        if (!review.ok) return review;
        return { ok: true, outcome: 'review', reviewId: review.reviewId, card: review.card };
      }
      const before = new Map(Object.values(entry.writeConfirmations).map(confirmation => [confirmation.operationId, confirmation.confirmedAt]));
      const upgraded: InstalledPlugin = {
        ...entry,
        snapshot: snapshotRecordOf(snapshot, manifest),
        keyEntries: keyEntriesOf(entry, manifest, entry.source),
        writeConfirmations: Object.fromEntries(Object.entries(writeConfirmationsOf(snapshot, manifest, this.#now()))
          .map(([key, confirmation]) => [key, { ...confirmation, confirmedAt: before.get(confirmation.operationId) ?? confirmation.confirmedAt }])),
      };
      const refusal = await this.#switch(record => withPlugin(record, pluginId, upgraded), loaded, pluginId);
      if (refusal !== undefined) return { ok: false, code: refusal };
      if (entry.source.kind === 'creator') this.#settleOffer(entry.source.lineageId, snapshot);
      return { ok: true, outcome: 'upgraded', view: await this.view() };
    });
  }

  /**
   * Take the approval back. Its connections close at once, in every generation, cancelling calls in flight. Then the
   * record drops the approval and its write confirmations, and only once that is saved does this report success; a
   * generation without the plugin is published either way. The plugin stays listed, off, with its Bot selection,
   * until it is approved again. If the record cannot be saved, the connections stay closed for this run and the
   * answer is `not_saved`: a restart would load the saved approval again.
   */
  async revoke(pluginId: string): Promise<PluginsMutationResult> {
    const refused = this.#refusal();
    if (refused !== undefined) return { ok: false, code: refused };
    if (this.#record.plugins[pluginId] === undefined) return { ok: false, code: 'not_installed' };
    this.#live.revoke(pluginId);
    return this.#exclusive(async () => {
      const entry = this.#record.plugins[pluginId];
      if (entry === undefined) return { ok: false, code: 'not_installed' };
      const off: InstalledPlugin = {
        source: entry.source, trustDomain: entry.trustDomain, priority: entry.priority, snapshot: entry.snapshot,
        bots: entry.bots, keyEntries: entry.keyEntries, writeConfirmations: {},
      };
      let saved = true;
      try {
        await this.#update(record => withPlugin(record, pluginId, off));
      } catch (error) {
        saved = false;
        this.#revoked.add(pluginId);
        this.ports.log(`plugins: revoking ${pluginId} could not be saved: ${detail(error)}`);
      }
      const result = this.#compile(this.#record, this.#loaded, this.#excluded());
      const published = result.ok ? await this.#live.publish(result.profile) : undefined;
      if (!result.ok) this.ports.log(`plugins: the plugins left after revoking ${pluginId} do not compile: ${describeFailure(result)}`);
      else if (published?.ok === false) this.ports.log(`plugins: the plugins left after revoking ${pluginId} could not be switched: ${describePublish(published)}`);
      this.ports.changed();
      return saved ? { ok: true, view: await this.view() } : { ok: false, code: 'not_saved' };
    });
  }

  /**
   * Remove a plugin: a generation without it is published, and tasks already running finish with it. Its keys and its
   * unconfirmed write records are deleted only when the person asks; its copy in the snapshot store goes at the next
   * start, when no task can hold it.
   */
  uninstall(params: PluginUninstallParams): Promise<PluginsMutationResult> {
    return this.#exclusive(async () => {
      const refused = this.#refusal();
      if (refused !== undefined) return { ok: false, code: refused };
      const { pluginId, deleteData } = params;
      const entry = this.#record.plugins[pluginId];
      if (entry === undefined) return { ok: false, code: 'not_installed' };
      // First, while the record still names them: a key that stays must not be left behind by a removal that reports success.
      if (deleteData && !await this.#deleteKeys(pluginId, entry.keyEntries)) return { ok: false, code: 'key_not_removed' };
      const refusal = await this.#switch(record => ({
        ...withPlugin(record, pluginId, undefined),
        writes: deleteData ? record.writes.filter(attempt => attempt.pluginId !== pluginId) : record.writes,
      }), this.#withLoaded(pluginId, undefined), pluginId);
      if (refusal !== undefined) return { ok: false, code: deleteData && entry.keyEntries.length > 0 ? 'keys_deleted' : refusal };
      return { ok: true, view: await this.view() };
    });
  }

  /** Whether the key store confirmed that none of `entries` is left. */
  async #deleteKeys(pluginId: string, entries: readonly string[]): Promise<boolean> {
    let deleted = true;
    for (const entry of entries) {
      await this.#secrets.delete(entry).catch(error => {
        deleted = false;
        this.ports.log(`plugins: a key of ${pluginId} could not be deleted: ${detail(error)}`);
      });
    }
    return deleted;
  }

  // --- Keys (#3419) -----------------------------------------------------------------------------------------------------

  /**
   * The person entered or replaced a key, which custody stored: open the plugin's connections once, so the list shows
   * what they need now. The key itself never comes here.
   */
  async checkKeys(pluginId: string): Promise<PluginsMutationResult> {
    const refused = this.#refusal();
    if (refused !== undefined) return { ok: false, code: refused };
    if (this.#record.plugins[pluginId] === undefined) return { ok: false, code: 'not_installed' };
    await this.toolsets.check(pluginId, AbortSignal.any([this.ports.shutdown, AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS)]));
    this.ports.changed();
    return { ok: true, view: await this.view() };
  }

  /** Delete one stored key of a plugin, named by its entry. A connection a task already opened with it closes with that task. */
  async removeKey(pluginId: string, entry: string): Promise<PluginsMutationResult> {
    const refused = this.#refusal();
    if (refused !== undefined) return { ok: false, code: refused };
    const plugin = this.#record.plugins[pluginId];
    if (plugin === undefined) return { ok: false, code: 'not_installed' };
    if (!plugin.keyEntries.includes(entry)) return { ok: false, code: 'key_unknown' };
    if (!await this.#deleteKeys(pluginId, [entry])) return { ok: false, code: 'key_not_removed' };
    return this.checkKeys(pluginId);
  }

  /**
   * The keys an approved plugin whose files loaded needs, and whether each is stored. A key store that fails or waits
   * for an unlock leaves that unsaid.
   */
  #keysView(pluginId: string, entry: InstalledPlugin): Promise<PluginKeyView[]> {
    const plugin = this.#loaded.get(pluginId);
    if (plugin === undefined || entry.approval === undefined || this.#revoked.has(pluginId)) return Promise.resolve([]);
    return Promise.all(pluginKeysOf(plugin.manifest, entry.source).map(async key => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stored = await Promise.race([
        this.#secrets.has(key.entry).catch(() => undefined),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), KEY_STORED_TIMEOUT_MS); }),
      ]);
      clearTimeout(timer);
      return { ...key, ...(stored === undefined ? {} : { stored }) };
    }));
  }

  // --- Creator drafts (#3412) --------------------------------------------------------------------------------------------

  /** What the Creator reaches: it offers a draft and counts its steps, and only the person installs one. */
  readonly creator: CreatorPlugins = {
    offer: offer => this.offerDraft(offer),
    withdraw: session => this.withdrawDrafts(session),
    count: metric => this.ports.metrics.count(metric),
  };

  /**
   * A Creator conversation asks the person to install its draft: the draft joins Settings › Plugins, where the person
   * opens its card and approves it, or updates the earlier version of the same draft. Nothing is installed here. A
   * plugin ID installed from another source stays with it.
   */
  offerDraft(offer: PluginDraftOffer): Promise<PluginDraftOfferResult> {
    if (offer.snapshot.trustDomain !== 'local-creator') throw new Error('A Creator draft is captured as local-creator');
    return this.#exclusive(async () => {
      if (this.#publisher === undefined || this.#state !== 'ready') return { ok: false, reason: 'unavailable' };
      const manifest = manifestOf(offer.snapshot);
      const entry = this.#record.plugins[manifest.id];
      if (entry !== undefined && lineageOf(entry.source) !== offer.lineageId) return { ok: false, reason: 'taken' };
      const inUse = entry?.approval !== undefined && !this.#revoked.has(manifest.id) && this.#loaded.has(manifest.id);
      if (inUse && entry.snapshot.contentDigest === offer.snapshot.contentDigest) {
        this.#offers.delete(offer.lineageId);
        return { ok: true, outcome: 'installed' };
      }
      this.#offers.delete(offer.lineageId);
      this.#offers.set(offer.lineageId, {
        session: offer.session, lineageId: offer.lineageId, previewed: offer.previewed, snapshot: offer.snapshot, manifest,
      });
      for (const old of this.#offers.keys()) {
        if (this.#offers.size <= OFFERS_KEPT) break;
        this.#offers.delete(old);
      }
      this.ports.changed();
      return { ok: true, outcome: entry === undefined ? 'install' : 'update' };
    });
  }

  /** The conversation ended: its drafts are gone, and so are its offers. */
  withdrawDrafts(session: string): void {
    let withdrawn = false;
    for (const [lineageId, offer] of this.#offers) {
      if (offer.session !== session) continue;
      this.#offers.delete(lineageId);
      withdrawn = true;
    }
    if (withdrawn) this.ports.changed();
  }

  /** An offer is done once the files it offered are installed. */
  #settleOffer(lineageId: string, installed: PluginBundleSnapshot): void {
    if (this.#offers.get(lineageId)?.snapshot.contentDigest !== installed.contentDigest) return;
    this.#offers.delete(lineageId);
    this.ports.changed();
  }

  /** The counts-only metrics, with every 7-day check that is due run first. */
  metrics(): Promise<PluginMetricsView> {
    return this.#exclusive(async () => {
      await this.#checkStillEnabled();
      return this.ports.metrics.view();
    });
  }

  /**
   * Counts the Creator drafts whose first install turned 7 days old and that are still installed and turned on, on the day
   * each was first installed. Whether the person used them is not counted. Each is checked once: the record is saved
   * first, so a count may be lost but is never made twice. Run inside {@link #exclusive}.
   */
  async #checkStillEnabled(): Promise<void> {
    if (this.#state !== 'ready') return;
    const now = this.#now();
    const profile = this.#publisher?.current?.profile;
    const installed = new Map(Object.entries(this.#record.plugins).flatMap(([pluginId, entry]) =>
      (entry.source.kind === 'creator' ? [[entry.source.lineageId, { pluginId, entry }] as const] : [])));
    const due = Object.entries(this.#record.creatorInstalls).flatMap(([lineageId, check]) => {
      if (check.checked || now < check.installedAt + STILL_ENABLED_AFTER_MS) return [];
      const plugin = installed.get(lineageId);
      const status = plugin === undefined ? undefined : this.#pluginView(plugin.pluginId, plugin.entry, profile).status;
      return [{ lineageId, installedAt: check.installedAt, on: status === 'on' || status === 'partial' }];
    });
    if (due.length === 0) return;
    const checked = new Set(due.map(item => item.lineageId));
    try {
      await this.#update(record => ({
        ...record,
        creatorInstalls: Object.fromEntries(Object.entries(record.creatorInstalls)
          .map(([lineageId, check]) => [lineageId, checked.has(lineageId) ? { ...check, checked: true } : check])),
      }));
    } catch (error) {
      this.ports.log(`plugins: the 7-day check could not be saved: ${detail(error)}`);
      return;
    }
    for (const item of due) if (item.on) await this.ports.metrics.count('stillEnabledAfter7Days', item.installedAt);
  }

  // --- Unknown writes -------------------------------------------------------------------------------------------------

  /** Read one unknown write back again. It is never sent again. */
  async checkAgain(writeId: string): Promise<PluginsMutationResult> {
    const refused = this.#refusal();
    if (refused !== undefined) return { ok: false, code: refused };
    await this.#settle(writeId);
    return { ok: true, view: await this.view() };
  }

  /** The person checked a write with the service themselves, or read its answer: forget it. */
  async dismissWrite(writeId: string): Promise<PluginsMutationResult> {
    const refused = this.#refusal();
    if (refused !== undefined) return { ok: false, code: refused };
    try {
      await this.#update(record => ({ ...record, writes: record.writes.filter(attempt => attempt.id !== writeId || attempt.state === 'sent') }));
    } catch (error) {
      this.ports.log(`plugins: a write record could not be removed: ${detail(error)}`);
      return { ok: false, code: 'not_saved' };
    }
    this.ports.changed();
    return { ok: true, view: await this.view() };
  }

  /** Read back an unknown write through the connection it used, under the same account and target. */
  async #settle(writeId: string): Promise<void> {
    const attempt = this.#record.writes.find(candidate => candidate.id === writeId);
    if (attempt === undefined || attempt.state !== 'unknown') return;
    const signal = AbortSignal.any([this.ports.shutdown, AbortSignal.timeout(READ_BACK_TIMEOUT_MS)]);
    const outcome = await reconcileWrite((write, args, readSignal) => this.toolsets.readBack(write, args, readSignal), attempt, signal);
    if (outcome.outcome === 'unknown' && outcome.error !== undefined) {
      this.ports.log(`plugins: a write of ${attempt.pluginId} could not be read back: ${detail(outcome.error)}`);
    }
    const checkedAt = this.#now();
    await this.#update(record => ({
      ...record,
      writes: record.writes.map(candidate => (candidate.id !== writeId ? candidate : outcome.outcome === 'answered'
        ? { ...candidate, state: 'answered' as const, answer: outcome.answer, checkedAt }
        : { ...candidate, checkedAt })),
    }));
    this.ports.changed();
  }

  #writeTitle(write: CompiledPluginWriteBinding): string {
    const plugin = this.#loaded.get(write.pluginId);
    const operationId = write.action.slice(write.pluginId.length + 1);
    const operation = plugin?.manifest.operations?.find(candidate => candidate.id === operationId);
    return operation?.effect === 'write' ? operation.confirmable.title : plugin?.manifest.name ?? write.pluginId;
  }

  readonly #journal: PluginWriteJournal = {
    begin: async (write, args) => {
      const id = randomUUID();
      const key = writeKey(write, args);
      const attempt: PluginWriteAttempt = {
        id, pluginId: write.pluginId, title: this.#writeTitle(write),
        write: {
          action: write.action, pluginId: write.pluginId, connectionId: write.connectionId, toolsetId: write.toolsetId,
          tool: write.tool, recovery: write.recovery,
          ...(write.idempotencyKeyField === undefined ? {} : { idempotencyKeyField: write.idempotencyKeyField }),
          ...(write.readback === undefined ? {} : { readback: { operationId: write.readback.operationId, tool: write.readback.tool } }),
        },
        ...(key === undefined ? {} : { key }),
        startedAt: this.#now(),
        state: 'sent',
      };
      await this.#update(record => {
        if (record.writes.length >= WRITES_KEPT) throw new Error('Too many plugin writes have an unknown outcome');
        return { ...record, writes: [attempt, ...record.writes] };
      });
      return id;
    },
    answered: async id => {
      await this.#update(record => ({ ...record, writes: record.writes.filter(attempt => attempt.id !== id) }));
    },
    unanswered: async id => {
      await this.#update(record => ({
        ...record, writes: record.writes.map(attempt => (attempt.id === id ? { ...attempt, state: 'unknown' as const } : attempt)),
      }));
      this.ports.changed();
      this.#inBackground(this.#settle(id));
    },
  };

  /** Hold the current generation while a task's client for one of its connections is open. */
  readonly #pin = (connectionId: string, generationSignal: AbortSignal): (() => void) => {
    const publisher = this.#publisher;
    // A client bound after a switch belongs to a retiring generation, which the publisher cannot pin again.
    if (publisher?.current?.connectionSignal(connectionId) !== generationSignal) return () => {};
    const lease = publisher.acquire();
    return () => lease.release();
  };

  // --- The Bots a plugin's toolsets go to -----------------------------------------------------------------------------

  /**
   * The plugin toolsets this Bot has now: those of the published generation whose installed record chooses this Bot,
   * while the daemon can reach their connection. Revoking closes the connection at once; an update, a new choice or a
   * removal takes effect with the generation it publishes. The plugin authorizer reads the same choice per call.
   */
  botToolsets(botId: string): readonly BotPluginToolset[] {
    const profile = this.#publisher?.current?.profile;
    if (profile === undefined) return [];
    const rows: BotPluginToolset[] = [];
    for (const toolset of profile.connectedToolsets) {
      if (!toolset.bots.includes(botId)) continue;
      const { toolsetId, serverName, connectionId } = toolset;
      if (this.toolsets.resolve({ toolsetId, serverName, connectionId }) === undefined) continue;
      const manifest = this.#publishedManifest(profile, toolset.pluginId);
      rows.push({
        id: toolsetId, plugin: manifest.name,
        ...((manifest.toolsets ?? []).length > 1 ? { label: toolsetSourceOf(manifest, toolset.localToolsetId) } : {}),
      });
    }
    return rows;
  }

  readonly #manifests = new WeakMap<PluginBundleSnapshot, Readonly<ByokPluginManifest>>();

  /** The manifest a generation published for one of its plugins, parsed once per snapshot. */
  #publishedManifest(profile: CompiledPluginProfile, pluginId: string): Readonly<ByokPluginManifest> {
    const snapshot = profile.snapshots.find(candidate => candidate.pluginId === pluginId);
    if (snapshot === undefined) throw new Error(`The published generation has no snapshot of ${pluginId}`);
    let manifest = this.#manifests.get(snapshot);
    if (manifest === undefined) {
      manifest = manifestOf(snapshot);
      this.#manifests.set(snapshot, manifest);
    }
    return manifest;
  }

  // --- The plugins page ------------------------------------------------------------------------------------------------

  async view(): Promise<PluginsView> {
    const publisher = this.#live;
    const shipped = await bundledPlugins(this.ports.bundledRoot);
    if (this.#state !== 'ready') {
      return {
        state: 'damaged', plugins: [], writes: [], drafts: [],
        bundled: shipped.map(item => ({ name: item.name, title: item.title, installed: false })),
      };
    }
    const profile = publisher.current?.profile;
    const plugins = await Promise.all(Object.entries(this.#record.plugins)
      .map(async ([pluginId, entry]) => ({ ...this.#pluginView(pluginId, entry, profile), keys: await this.#keysView(pluginId, entry) })));
    plugins.sort((a, b) => a.name.localeCompare(b.name) || a.pluginId.localeCompare(b.pluginId));
    const writes: PluginWriteView[] = this.#record.writes.map(attempt => {
      const plugin = this.#record.plugins[attempt.pluginId];
      return {
        id: attempt.id, title: attempt.title, at: attempt.startedAt,
        state: attempt.state === 'sent' ? 'sending' : attempt.state,
        ...(plugin === undefined ? {} : { plugin: plugin.snapshot.name }),
        ...(attempt.answer === undefined ? {} : { answer: attempt.answer }),
      };
    });
    return {
      state: 'ready', plugins, writes,
      bundled: shipped.map(item => ({ name: item.name, title: item.title, installed: this.#record.plugins[item.pluginId] !== undefined })),
      drafts: [...this.#offers.values()].reverse().map(offer => ({
        lineageId: offer.lineageId, pluginId: offer.manifest.id, name: offer.manifest.name, version: offer.manifest.version,
        update: this.#record.plugins[offer.manifest.id] !== undefined,
      })),
    };
  }

  #pluginView(pluginId: string, entry: InstalledPlugin, profile: CompiledPluginProfile | undefined): Omit<InstalledPluginView, 'keys'> {
    const published = profile?.plugins.some(plugin => plugin.pluginId === pluginId) === true ? profile : undefined;
    let status: PluginStatus;
    if (entry.approval === undefined || this.#revoked.has(pluginId)) status = 'off';
    else if (published === undefined) status = 'unavailable';
    else status = published.degradedNotices.some(notice => notice.pluginId === pluginId) ? 'partial' : 'on';
    let attention: PluginAttention | undefined;
    if (published !== undefined) {
      for (const toolset of published.connectedToolsets) {
        if (toolset.pluginId !== pluginId) continue;
        const state = this.toolsets.status(toolset.toolsetId);
        if (state?.state === 'blocked') {
          attention = ATTENTION[state.reason];
          break;
        }
      }
    }
    return {
      pluginId, name: entry.snapshot.name, version: entry.snapshot.version, official: entry.trustDomain === 'official-index',
      status, ...(attention === undefined ? {} : { attention }),
      bots: [...new Set(Object.values(entry.bots).flat())].sort(),
    };
  }
}
