/**
 * What the plugins bridge domain sends and answers (#3411). Pure data with no Node imports, so the NSH app reads the
 * same types. Every field is something the person reads or chooses: no digest, issue code or schema word reaches
 * here; those go to the Host log.
 */
import type { RoutineScheduleFields } from '@byok-sdk/protocol';

/**
 * Where a plugin is installed from: a folder the person chose, one of the plugins this app ships, or a draft a
 * Creator conversation offered (#3412), named by its lineage.
 */
export type PluginSourceParams =
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'bundled'; readonly name: string }
  | { readonly kind: 'creator'; readonly lineageId: string };

/** One consequence of installing, which the card says in one plain sentence. */
export type PluginConsequence =
  /** It reads data from this service, named by its host. */
  | { readonly kind: 'reads'; readonly source: string }
  /** It asks the person each time before this write. */
  | { readonly kind: 'asks'; readonly action: string }
  /** It needs the person to sign in to this service, named by its host. */
  | { readonly kind: 'signIn'; readonly source: string }
  /** It uses the sign-in the person already made to this service in Settings › Tools. */
  | { readonly kind: 'usesSignIn'; readonly source: string }
  /** It needs a key the person enters in Settings. */
  | { readonly kind: 'secret'; readonly title: string }
  /**
   * It has a scheduled run. `prompt` is shown exactly as written. `on` is false while this desktop cannot schedule a
   * plugin's runs.
   */
  | { readonly kind: 'runs'; readonly title: string; readonly schedule: RoutineScheduleFields; readonly prompt: string; readonly on: boolean }
  /** An update: the plugin is signed by someone else now. */
  | { readonly kind: 'author' }
  /** An update: something else it may do changed; Details lists it. */
  | { readonly kind: 'other' };

/** Why a plugin cannot be installed, in the words the card uses. The precise reason goes to the Host log. */
export type PluginBlock =
  /** It needs something this computer does not offer yet. */
  | 'unsupported'
  /** It needs a newer or older app. */
  | 'incompatible'
  /** Its files are not a working plugin. */
  | 'broken'
  /** It takes a name another plugin or the app already uses. */
  | 'conflict';

/** The install card (PRD §6.2 step 4). */
export interface PluginCard {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  /** Set on an update: the version installed now. */
  readonly previousVersion?: string;
  readonly description?: string;
  /** A plugin from the official index, as opposed to one made on this computer. */
  readonly official: boolean;
  /** One sentence each, in order. An update lists only what changed. */
  readonly consequences: readonly PluginConsequence[];
  /** Folded under Details. */
  readonly details: {
    readonly hosts: readonly string[];
    readonly skills: readonly string[];
    readonly slots: readonly string[];
  };
  /** It has tools a Bot calls, so the card asks which Bots may use them. */
  readonly choosesBots: boolean;
  /** The Bots chosen for it now, on an update or a new approval; empty for a new plugin. */
  readonly chosenBots: readonly string[];
  /** Part of it cannot run on this computer; the rest works. */
  readonly partial: boolean;
  /** Set when it cannot be installed. */
  readonly blocked?: PluginBlock;
}

/** A card waiting for the person's answer. `reviewId` names exactly the files the card describes. */
export type PluginReviewResult =
  | { readonly ok: true; readonly reviewId: string; readonly card: PluginCard }
  | { readonly ok: false; readonly code: PluginRefusal };

export type PluginRefusal =
  /** The folder is not a plugin, or its files cannot be read. */
  | 'unreadable'
  /** The card is no longer current: look at it again. */
  | 'review_expired'
  /** No installed plugin has this ID. */
  | 'not_installed'
  /** The plugin cannot be installed; the card says why. */
  | 'blocked'
  /** Switching to it failed; the previous version is still in use. */
  | 'install_failed'
  /** The saved plugin record is damaged; nothing is changed until it is repaired. */
  | 'damaged'
  /** Another plugin with the same ID, not made from this draft, is installed: the draft needs another ID. */
  | 'taken'
  /** The change could not be saved. Its connections are closed; it may be back after a restart. */
  | 'not_saved'
  /** The key is not one of this plugin's. */
  | 'key_unknown'
  /** The key store did not confirm that the key was removed. An uninstall that asked for it left the plugin installed. */
  | 'key_not_removed'
  /** An uninstall deleted the plugin's keys, and then the plugin could not be removed. */
  | 'keys_deleted';

export type PluginStatus =
  /** Approved and in use. */
  | 'on'
  /** In use, but part of it cannot run on this computer. */
  | 'partial'
  /** The person revoked it: listed, but unused until approved again. */
  | 'off'
  /** Its saved files no longer match what was approved, or it no longer fits this app. */
  | 'unavailable';

/**
 * What one of the plugin's connections needs before it works: a sign-in, a key, a key its service accepts, a service
 * that answers, the tools it promised, or a service that is not one a plugin may use.
 */
export type PluginAttention = 'sign_in' | 'secret' | 'secret_refused' | 'unreachable' | 'tools_missing' | 'refused';

/** A write whose outcome is not known yet. */
export interface PluginWriteView {
  readonly id: string;
  /** The name of the plugin that made it, while that plugin is installed. */
  readonly plugin?: string;
  readonly title: string;
  readonly at: number;
  /** `unknown`: no one could confirm it finished. `answered`: the service's read-back, in its own words, to read. */
  readonly state: 'sending' | 'unknown' | 'answered';
  readonly answer?: string;
}

/** One key a plugin's http toolsets need. The value itself never comes here: it goes from the dialog to custody. */
export interface PluginKeyView {
  /** The entry custody stores it under: the `revision` of a `plugin_secret` change. */
  readonly entry: string;
  /** The plugin's own title for it. */
  readonly title: string;
  /** The host it is sent to, with the port when it is not the default one. */
  readonly host: string;
  /** Absent when the key store did not answer. */
  readonly stored?: boolean;
}

export interface InstalledPluginView {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly official: boolean;
  readonly status: PluginStatus;
  readonly attention?: PluginAttention;
  /** The Bots the person chose for its tools. */
  readonly bots: readonly string[];
  /** The keys it needs, while it is approved and its files are intact. */
  readonly keys: readonly PluginKeyView[];
}

/**
 * One plugin toolset a Bot has because the person chose that Bot on the plugin's card. The Bot sheet lists it
 * read-only; the Bots are changed on the plugin's card.
 */
export interface BotPluginToolset {
  /** The toolset's ID in the daemon's registry. */
  readonly id: string;
  /** The plugin's title. */
  readonly plugin: string;
  /** The toolset's own name, set only when the plugin has more than one toolset. */
  readonly label?: string;
}

export interface PluginsView {
  /** `damaged`: the saved record could not be read, so no plugin runs and nothing can change. */
  readonly state: 'ready' | 'damaged';
  readonly plugins: readonly InstalledPluginView[];
  /** Writes whose outcome is not known yet, newest first, including those of plugins since removed. */
  readonly writes: readonly PluginWriteView[];
  /** The plugins this app ships that can be installed. */
  readonly bundled: readonly { readonly name: string; readonly title: string; readonly installed: boolean }[];
  /**
   * Drafts a Creator conversation asked the person to install (#3412), newest first. `update` is set when an earlier
   * version of the same draft is installed: the row updates it, by its plugin ID.
   */
  readonly drafts: readonly PluginDraftView[];
}

export interface PluginDraftView {
  readonly lineageId: string;
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly update: boolean;
}

export type PluginsMutationResult =
  | { readonly ok: true; readonly view: PluginsView }
  | { readonly ok: false; readonly code: PluginRefusal };

export type PluginUpgradeResult =
  /** `current`: nothing new. `upgraded`: the update asked for nothing new and is in use. */
  | { readonly ok: true; readonly outcome: 'current' | 'upgraded'; readonly view: PluginsView }
  /** The update asks for something new: the card shows only that. */
  | { readonly ok: true; readonly outcome: 'review'; readonly reviewId: string; readonly card: PluginCard }
  | { readonly ok: false; readonly code: PluginRefusal };

export interface PluginApproveParams {
  readonly reviewId: string;
  /** The Bots that may call the plugin's tools. */
  readonly bots: readonly string[];
}

export interface PluginUninstallParams {
  readonly pluginId: string;
  /** Also delete the keys entered for it and the records of its unconfirmed writes. */
  readonly deleteData: boolean;
}

/** The counts of one day (#3412). Nothing but numbers is kept. */
export interface PluginMetricCounts {
  /** Creator conversations that wrote their first draft file. */
  readonly conversations: number;
  /** Creator conversations whose draft first passed every check a preview needs. */
  readonly previewable: number;
  /** Drafts that started their first preview. */
  readonly previews: number;
  /** Drafts the person installed for the first time. */
  readonly installs: number;
  /** The same, for drafts that had been previewed. */
  readonly installsAfterPreview: number;
  /** First installs of that day still installed and turned on when checked 7 days later; use is not counted. */
  readonly stillEnabledAfter7Days: number;
}

/** One share PRD §7 names: `count` out of `of`. */
export interface PluginMetricShare {
  readonly count: number;
  readonly of: number;
}

/** The counts-only plugin metrics on this device (`plugins.metrics`, #3412). */
export interface PluginMetricsView {
  /** `damaged`: the saved counts could not be read, so nothing is counted until the file is repaired or removed. */
  readonly state: 'ready' | 'damaged';
  /** Each day with a count, oldest first, by its UTC date. */
  readonly days: readonly { readonly day: string; readonly counts: PluginMetricCounts }[];
  readonly measures: {
    /** Creator conversations that reached a draft the Host can preview. */
    readonly conversationsReachingPreview: PluginMetricShare;
    /** Previewed drafts the person then installed. */
    readonly previewsInstalled: PluginMetricShare;
    /** First installs still enabled 7 days later, over the days whose installs have all been checked. Not a measure of use. */
    readonly installsStillEnabledAfter7Days: PluginMetricShare;
  };
}
