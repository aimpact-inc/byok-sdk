/**
 * What the window shows of a card and of a tool that asks for permission. Only types, because the window imports this
 * file; `cards.ts` makes them from the rows of a card.
 */
import type { NotRun } from '@byok-sdk/bot-collaboration/next/rules';
import type { MobileRemoteProvider, RemoteSetupOperation } from '../connect/remote-onboarding-guidance.ts';
import type { MobileRemoteErrorCode } from '../connect/view-types.ts';

/** Whether the owner can take back what he allows. `unknown`: the Host cannot tell, for example for a tool of a runtime. */
export type Undoability = 'undoable' | 'not-undoable' | 'unknown';

/** A running agent asks whether it may use a tool. `activity.approve` and `activity.reject` answer it. */
export interface ToolApprovalView {
  readonly approvalId: string;
  readonly undoability: Undoability;
  /** What the runtime says about it, such as the command. Absent when it says nothing. */
  readonly summary?: string;
  /** A tool that Settings, Permissions knows: "always allow" can write a rule for it. */
  readonly tool?: { readonly server: string; readonly tool: string };
}

/** Who said yes to a card: the owner, or a rule that he made earlier. */
export type CardConfirmer = 'owner' | 'rule';

/**
 * Why nobody knows what became of an action.
 * - `deadline`: it did not end in its time.
 * - `cancelled`: the owner stopped it.
 * - `restart`: the app closed while it ran.
 * - `start_timeout`: it was handed out, and nobody took it over in time.
 */
export type CardRunEnd = 'deadline' | 'cancelled' | 'restart' | 'start_timeout';

/**
 * What stands in front of the text of a failed card, as `code: sentence`. An action that gives a new code adds it here, and
 * then the window has to have words for it.
 */
export type CardFailureCode =
  | Exclude<NotRun, 'cancelled'>
  | 'card_gone' | 'cancelled'
  // Watches and the key of a data source.
  | 'watch_limit' | 'watch_test_failed' | 'watch_push_fanout_limit' | 'watch_not_connected' | 'watch_not_enabled'
  | 'watch_upgrade_needed' | 'watch_unreachable' | 'watch_secret_missing' | 'watch_not_found' | 'watch_source_unknown'
  | 'watch_state' | 'watch_config_invalid' | 'watch_params_invalid' | 'watch_every_invalid' | 'watch_window_invalid'
  | 'watch_unchanged' | 'watch_failed' | 'watch_cancelled'
  | 'cloudflare_unauthorized' | 'cloudflare_cli_missing' | 'cloudflare_cli_installing' | 'cloudflare_cli_unavailable'
  // A new Bot.
  | 'mcp_toolset_model_unsupported' | 'skill_model_unsupported' | 'skill_not_verified' | 'mcp_toolset_server_name_collision'
  | 'mcp_toolset_revision_conflict' | 'skill_library_revision_conflict' | 'resource_model_unsupported'
  | 'invalid_params' | 'store_conflict' | 'create_bot_failed'
  // A plugin.
  | 'plugin_changed' | 'plugin_gone' | 'in_use' | 'folder_out_of_scope' | 'resource_worktree_refused' | 'wrong_file_kind'
  | 'unreadable' | 'install_plugin_failed'
  // Phone access.
  | MobileRemoteErrorCode
  | 'remote_enabled' | 'remote_ready' | 'remote_not_ready'
  // A report on the computer of the owner.
  | 'report_revision_changed' | 'report_not_found' | 'correlation_mismatch' | 'invalid_output_dir'
  | 'local_save_invalid_input' | 'local_save_failed';

/** The watch types of a card stand here again, so that the window needs nothing of `@byok-sdk/watch-worker`. */
export type WatchCardAction = 'watch_create' | 'watch_update' | 'watch_pause' | 'watch_resume' | 'watch_remove';
export type WatchCardInterval = '1m' | '2m' | '5m' | '10m' | '15m' | '30m' | '1h' | '2h' | '4h' | '12h' | '1d';
export type WatchCardEvery = WatchCardInterval | 'release';
export type WatchCardCooldown = '15m' | '30m' | '1h' | '2h' | '4h' | '8h' | '12h' | '1d' | '2d' | '3d' | '7d';
export type WatchCardCondition =
  | { readonly op: 'lt' | 'lte' | 'gt' | 'gte'; readonly value: number }
  | { readonly op: 'crosses'; readonly value: number; readonly direction: 'up' | 'down' }
  | { readonly op: 'changes'; readonly minDelta: number }
  | { readonly op: 'pctMove'; readonly pct: number; readonly window: 'check' | 'day' };
export interface WatchCardLocalWindow { readonly from: string; readonly to: string }
interface WatchCardConfigFields {
  readonly title: string;
  readonly source: { readonly id: string; readonly params: { readonly [name: string]: string | number } };
  readonly condition: WatchCardCondition;
  readonly sustain: number;
  readonly cooldown: WatchCardCooldown;
}
export type WatchCardConfig =
  | (WatchCardConfigFields & { readonly every: WatchCardEvery; readonly window: 'source' | WatchCardLocalWindow })
  | (WatchCardConfigFields & { readonly every?: never; readonly window?: never });
export interface WatchCardUsage {
  readonly checksPerDay: number;
  readonly pushWatchCount: number;
  readonly hitsPerDayMax: number;
  readonly alarmsPerDay: number;
  readonly rowWritesPerDay: number;
  readonly durableObjectRequestsPerDay: number;
  readonly share: { readonly durableObjectRowWrites: number; readonly durableObjectRequests: number };
  readonly warn: boolean;
}
export type WatchCardPreviewView =
  | {
      readonly value: number;
      readonly asOf: number;
      readonly checkedAt: number;
      readonly satisfied: boolean;
      readonly nextCheckAt: number | null;
      readonly usage: WatchCardUsage;
    }
  | {
      readonly pushPath: string;
      readonly vendor: string;
      readonly usage: WatchCardUsage;
    };

/**
 * Where a card is. `unknown`: it started, and nobody knows whether it happened; `runEnd` says why. The Host looks for
 * up to a day, so it can still become `succeeded` or `failed`. `cancelled`: stopped before anything ran.
 */
export type CardPhase =
  | 'pending' | 'rejected' | 'expired' | 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

/** A watch change: the watch it names and, for a create or update, the configuration and its dry run. */
export interface WatchSubject {
  readonly kind: 'watch';
  readonly action: WatchCardAction;
  readonly watchId: string;
  readonly config: WatchCardConfig;
  /** The catalog's label and unit of the watch's source; absent when this build's catalog lacks the source. */
  readonly source?: { readonly label: string; readonly unit: string };
  readonly preview?: WatchCardPreviewView;
}

/** One labelled catalog choice shown on a `create_bot` confirmation card. */
export interface CardLabelledId {
  readonly id: string;
  readonly label: string;
}

/** A proposed new Bot (`create_bot` card), with display labels resolved from the live catalog. */
export interface BotSubject {
  readonly kind: 'bot';
  readonly name: string;
  readonly role: string;
  readonly persona: string;
  readonly model: CardLabelledId;
  readonly tools: readonly CardLabelledId[];
  readonly skills: readonly CardLabelledId[];
  readonly autonomy: 'auto' | 'observe';
}

/** A Bot asks to be allowed this action for good. */
export interface RuleProposalSubject {
  readonly kind: 'rule_proposal';
  readonly botId: string;
  readonly action: string;
  readonly reason: string;
}

/** A Desktop Agent proposal for a guided mobile remote-access setup step (`remote_setup` card). */
export interface RemoteSetupSubject {
  readonly kind: 'remote_setup';
  readonly operation: RemoteSetupOperation;
  readonly provider?: MobileRemoteProvider;
  readonly hostname?: string;
}

/** Risk level displayed on a registered extension confirmation card. */
export type ExtensionCardRisk = 'low' | 'medium' | 'high';

/** One sanitized label/value row shown on an extension confirmation card. */
export interface ExtensionCardField {
  readonly label: string;
  readonly value: string;
}

/** Fixed report revision pinned by an extension confirmation card. */
export interface ExtensionCardReportRef {
  readonly reportId: string;
  readonly rev: number;
}

/** Structured, Host-sanitized confirmation preview for a registered extension action. */
export interface ExtensionCardSubject {
  readonly kind: 'extension';
  readonly extensionId: string;
  readonly action: string;
  readonly title: string;
  readonly target: string;
  readonly report?: ExtensionCardReportRef;
  readonly fields: readonly ExtensionCardField[];
  readonly risk: ExtensionCardRisk;
  readonly resultSummary?: string;
}

/** An action that this build does not know, or cannot show. It carries nothing of the draft, and the owner cannot confirm it. */
export interface UnknownCardSubject {
  readonly kind: 'unknown';
  readonly action: string;
}

/**
 * A proposed plugin install (`install_plugin` card), with no local paths. `gone`: its folder cannot be read, or the card
 * ended without an install.
 */
export type PluginInstallSubject =
  | { readonly kind: 'plugin_install'; readonly gone: true }
  | { readonly kind: 'plugin_install'; readonly gone?: false; readonly name: string; readonly version?: string; readonly skills: readonly string[]; readonly servers: readonly { readonly name: string; readonly host: string }[] };

/** What a card would do, parsed from its draft by the action the Host offered. */
export type CardSubject =
  | WatchSubject
  | BotSubject
  | PluginInstallSubject
  | RuleProposalSubject
  | RemoteSetupSubject
  /** `cloudflare_put_secret`: the data key's name, never its value. */
  | { readonly kind: 'secret'; readonly name: string }
  | ExtensionCardSubject
  | UnknownCardSubject;

/** A card of the thread, after the answer of its turn. Its key is `k<card id>`. */
export interface CardItem {
  readonly kind: 'card';
  readonly key: string;
  /** `thread.decideCard` and `thread.cancelCard` take it. */
  readonly id: string;
  readonly folded: boolean;
  readonly subject: CardSubject;
  readonly undoability: Undoability;
  /** The model's one-line summary of the card. The Bot's words, never the Host's: the subject is what runs. */
  readonly summary: string;
  readonly phase: CardPhase;
  /** When a pending card expires, epoch ms. */
  readonly expiresAt: number;
  /** When the owner or a rule decided it, epoch ms. */
  readonly decidedAt?: number;
  /** When the Host stops waiting for a started card, epoch ms. */
  readonly deadlineAt?: number;
  /** Why a card failed: a {@link CardFailureCode}, `: ` and an English sentence. The window shows its own words for the code. */
  readonly error?: string;
  /** Why a started card's outcome is unknown. */
  readonly runEnd?: CardRunEnd;
  readonly confirmedBy?: CardConfirmer;
  /** The rule, for `rules.remove`. Only with `confirmedBy: 'rule'`. */
  readonly confirmedRuleId?: string;
}

/** What a running card does and where, for the status of its thread. */
export interface CardActivity {
  readonly subject: CardSubject['kind'];
  /** The watch title, the data key's name, or the action. */
  readonly target: string;
}

