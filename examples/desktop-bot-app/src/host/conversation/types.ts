import type { DreamRecord } from '@byok-sdk/bot-collaboration/next/rules';
import type { ModelChoice, RolePreset } from './catalog.ts';
import type { TopicNeedsYou } from '../channels/budget.ts';
import type { ThreadGroup } from '../threads/project.ts';
import type { BotView, ThreadView } from './view.ts';

/** A result that the owner can close, park or put off with `thread.review`. */
export interface InboxReview {
  readonly threadId: string;
  readonly botId: string;
  readonly title: string;
  /** When the last turn of the thread ended, epoch ms. `thread.review` gives it back, and does nothing when it is old. */
  readonly endSeq: number;
  readonly parked: boolean;
}

/** One model key with its display label (`board.view`'s `providerLabels` and `bot.threadProviders`). */
export interface ProviderLabel {
  readonly key: string;
  readonly label: string;
}

/** What `board.view` answers: the picture of the board at one moment, and one chat. */
export interface BoardView {
  /** The results that the owner is asked about now, and the parked ones. */
  readonly reviews?: readonly InboxReview[];
  /** When the next result comes into the list, epoch ms. */
  readonly nextReviewAt?: number;
  /** The rail. */
  readonly bots: readonly BotView[];
  readonly roles: readonly RolePreset[];
  readonly models: readonly ModelChoice[];
  /**
   * The name of each model as Settings shows it, by the key that `ThreadSummary.provider`, the reason
   * `provider_exhausted` and `bot.threadProviders` use. A key that is not here belongs to a model that is gone.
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
     * The models that `thread.open` takes for this Bot now. A thread without a choice gets the first. Empty when no
     * model can work in a thread of the Bot now.
     */
    readonly threadProviders: readonly ProviderLabel[];
  };
  /** The selected thread's conversation; absent without a Bot, or when the Bot has no such thread. */
  readonly thread?: ThreadView;
  /** Some Bot works, or is not in the Host yet. The window reads again while this holds. */
  readonly busy: boolean;
  /** The computer the Host runs on, by its network name without `.local`. */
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

/** The memory of a Bot (`bot.memory`, `bot.setDreaming`): its files, and the nights in which it tidies them. `null` for what the Host cannot read. */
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
  /** When the Bot tidies its memory each night. While `on` is false, the time is the last one that the owner chose, or the usual one. */
  readonly schedule: { readonly on: boolean; readonly hour: number; readonly minute: number; readonly tz: string };
  /**
   * What became of the last night. `null` before the first. `at` is ISO 8601. `report` is what the Bot said about it.
   * `reason` says why a night was left out.
   */
  readonly lastDream: (Pick<DreamRecord, 'outcome' | 'reason' | 'template' | 'fallback' | 'report'> & { readonly at: string }) | null;
  /** When the next night is due, ISO 8601. `null` when it is turned off. The Bot does nothing then if it has not worked since. */
  readonly nextDream: string | null;
}
