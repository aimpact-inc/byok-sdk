import type { DreamRecord } from '@byok-sdk/bot-collaboration/host-kit';
import type { ModelChoice, RolePreset } from './catalog.ts';
import type { TopicNeedsYou } from '../channels/budget.ts';
import type { ThreadGroup } from '../threads/project.ts';
import type { BotView, ThreadView } from './view.ts';

export interface InboxReview {
  readonly threadId: string;
  readonly botId: string;
  readonly title: string;
  readonly endSeq: number;
  readonly parked: boolean;
}

/** One model key with its display label (`board.view`'s `providerLabels` and `bot.threadProviders`). */
export interface ProviderLabel {
  readonly key: string;
  readonly label: string;
}

/** The workspace snapshot (`board.view`, DESIGN.md §23), shared between the Host service and the bridge contract. */
export interface BoardView {
  /** Desktop owner inbox, including parked threads even when idle. */
  readonly reviews?: readonly InboxReview[];
  readonly nextReviewAt?: number;
  /** The rail. */
  readonly bots: readonly BotView[];
  readonly roles: readonly RolePreset[];
  readonly models: readonly ModelChoice[];
  /**
   * Every model key this Host lists with the label desktop Settings shows (ADR-064 D2, #3270): the Bot picker's `models`
   * and the classified `<runtime>:<logical id>` thread providers. Clients label `ThreadSummary.provider`,
   * `provider_exhausted.provider` and `bot.threadProviders` from it; a key it lacks is one the Host no longer lists.
   */
  readonly providerLabels: readonly ProviderLabel[];
  /** All: every listed Bot's threads that are not idle, in status groups. */
  readonly groups: readonly ThreadGroup[];
  /** How many threads and topics need the owner (All's badge). */
  readonly needsYou: number;
  /** Unarchived topics needing owner action (e.g. spend reached 80 % of budget), newest first. */
  readonly topicNeedsYou: readonly TopicNeedsYou[];
  /** The selected Bot's threads in status groups (the Threads tab); absent when no Bot is selected or it is unknown. */
  readonly bot?: {
    readonly botId: string;
    readonly groups: readonly ThreadGroup[];
    /**
     * The provider keys `thread.open` accepts for this Bot now (ADR-064 D4, #3270), in binding order: an unpinned thread
     * takes the first. The same list K8's `open_thread` checks a pin against, so a pin from it fails with
     * `provider_unavailable` only if quota, exhaustion or sign-in changed in between. Exhausted, disabled, unclassified
     * and non-executor providers are absent; empty when the Bot cannot open an executor thread now.
     */
    readonly threadProviders: readonly ProviderLabel[];
  };
  /** The selected thread's conversation; absent without a Bot, or when the Bot has no such thread. */
  readonly thread?: ThreadView;
  /** Some Bot has open work or a profile catching up: the renderer reads again while this holds. */
  readonly busy: boolean;
  /** The computer the Host runs on, by its network name without `.local` (#2704: Activity's device card). */
  readonly deviceName: string;
}

/** The longest memory file `bot.memory` reads out for the right panel's preview; a longer one shows no text. */
export const MEMORY_PREVIEW_MAX_BYTES = 262_144;

/** One regular file under `notes/`: its path below `notes/` with `/` separators, its size and when it last changed. */
export interface MemoryNoteFile {
  readonly name: string;
  readonly bytes: number;
  readonly modifiedAt: string;
}

/** One Bot's memory (`bot.memory`): its Agent home's files and K8's dream record. `null` marks a value the Host cannot read. */
export interface BotMemory {
  /**
   * `MEMORY.md`. Over `limitBytes`, the device fails the Bot's tasks before they start. `text` is its content for the
   * right panel's memory tab, null when it is longer than {@link MEMORY_PREVIEW_MAX_BYTES} or not UTF-8 readable.
   */
  readonly resident: {
    readonly byteCount: number; readonly limitBytes: number; readonly overLimit: boolean;
    readonly modifiedAt: string; readonly text: string | null;
  } | null;
  /** The regular files under `notes/`, most recently changed first. */
  readonly notes: { readonly count: number; readonly bytes: number; readonly files: readonly MemoryNoteFile[] } | null;
  /**
   * The note `bot.memory` was asked for (`note`, one of `notes.files[].name`): its text, null when longer than
   * {@link MEMORY_PREVIEW_MAX_BYTES}. Absent when no note was asked for; a name `notes.files` does not list is refused.
   */
  readonly note?: { readonly name: string; readonly text: string | null };
  /** How this Bot's last dream occurrence ended (K8's `snapshot().dreams`); null before its first. `at` is ISO 8601. */
  readonly lastDream: (Pick<DreamRecord, 'outcome' | 'reason' | 'template' | 'fallback'> & { readonly at: string }) | null;
  /**
   * When the Bot's next dream slot is due (K8's `nextDream`, ISO 8601); null while it has none: dreaming is off for the
   * device or the Bot, or the slot is not reserved yet. The slot dreams only if the Bot finished a Turn since its last dream.
   */
  readonly nextDream: string | null;
}
