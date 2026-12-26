/**
 * The view types of a thread's confirmation cards (DESIGN.md §26): what `board.view` carries to the renderer. Pure
 * types; `cards.ts` builds them from K8's cards.
 */
import type { CardConfirmer } from '@byok-sdk/bot-collaboration/host-kit';
import type { CardRunEnd } from '@byok-sdk/bot-collaboration/rules';
import type { MobileRemoteProvider, RemoteSetupOperation } from '../connect/remote-onboarding-guidance.ts';
import type { Undoability } from '../task-links.ts';

/** Pure card-wire DTO types for watch confirmation cards (keeps core Host/UI type-free of `@byok-sdk/watch-worker`). */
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
 * Where a card is. `unknown`: the owner stopped a card that had started, or its deadline, a Host restart or a start
 * timeout ended it with an unknown outcome (`runEnd` says which). `cancelled`: stopped before anything ran.
 */
export type CardPhase =
  | 'pending' | 'rejected' | 'expired' | 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

/** A watch change (ADR-059 D9): the watch it names and, for a create or update, the configuration and its dry run. */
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

/** A Bot's proposal for a standing auto-confirm rule (`propose_rule` card, ADR-0084). */
export interface RuleProposalSubject {
  readonly kind: 'rule_proposal';
  readonly botId: string;
  readonly action: string;
  readonly reason: string;
}

/** A Desktop Agent proposal for a guided mobile remote-access setup step (`remote_setup` card, #3093). */
export interface RemoteSetupSubject {
  readonly kind: 'remote_setup';
  readonly operation: RemoteSetupOperation;
  readonly provider?: MobileRemoteProvider;
  readonly hostname?: string;
}

/** Risk level displayed on a registered extension confirmation card (#3217). */
export type ExtensionCardRisk = 'low' | 'medium' | 'high';

/** One sanitized label/value row shown on an extension confirmation card (#3217). */
export interface ExtensionCardField {
  readonly label: string;
  readonly value: string;
}

/** Fixed report revision pinned by an extension confirmation card (#3217). */
export interface ExtensionCardReportRef {
  readonly reportId: string;
  readonly rev: number;
}

/** Structured, Host-sanitized confirmation preview for a registered extension action (#3217). */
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

/** Unregistered or unpreviewable action: carries zero raw `draft` and cannot be confirmed (#3217). */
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
  /** `cloudflare_put_secret`: the data key's name, never its value (ADR-058 D5). */
  | { readonly kind: 'secret'; readonly name: string }
  | ExtensionCardSubject
  | UnknownCardSubject;

/** A card of the thread, after the reply of its Turn (`k<cardId>`). */
export interface CardItem {
  readonly kind: 'card';
  readonly key: string;
  /** K8's card id: `thread.decideCard` and `thread.cancelCard` take it. */
  readonly id: string;
  readonly folded: boolean;
  readonly subject: CardSubject;
  /** Whether the Host knows an inverse for the approved effect. */
  readonly undoability: Undoability;
  /** The model's one-line summary of the card. The Bot's words, never the Host's: the subject is what runs. */
  readonly summary: string;
  readonly phase: CardPhase;
  /** When a pending card expires, epoch ms. */
  readonly expiresAt: number;
  /** Epoch ms when the owner confirmed or rejected the card (ADR-0082). */
  readonly decidedAt?: number;
  /** When a started card's outcome becomes unknown, epoch ms. */
  readonly deadlineAt?: number;
  /** Why a card failed, as K8 or the connector wrote it (English, for Technical details). */
  readonly error?: string;
  /** Why a started card's outcome is unknown. */
  readonly runEnd?: CardRunEnd;
  /** Who confirmed the card: the owner directly, or a standing rule (ADR-0084). */
  readonly confirmedBy?: CardConfirmer;
  /** Standing rule id that auto-confirmed the card when `confirmedBy === 'rule'`. */
  readonly confirmedRuleId?: string;
}

/** The words a running card's thread status needs (ADR-058 D2): what runs and where. */
export interface CardActivity {
  readonly subject: CardSubject['kind'];
  /** The watch title, the data key's name, or the action. */
  readonly target: string;
}

