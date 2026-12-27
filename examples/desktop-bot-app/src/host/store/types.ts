import { CLI_CONNECTORS } from '../../bridge/domains/cli-connectors.ts';
import type { Turn } from '@byok-sdk/bot-collaboration/host-kit';
import type { TodoProgress } from '../activity/cards.ts';
import type { HostItemRecord } from '@aimpact-inc/gen-ui-host';
import type { JsonValue } from '@byok-sdk/wire';
import type { ReportLayoutSpec } from '../../reports/layout/report-layout.ts';
import type { PageItemId, PageVersionSummary } from '../../pages/types.ts';
import type { SnapshotRef, WidgetItemId } from '../../widgets/spec.ts';
import type { WidgetActionTable } from '../../widgets/translate.ts';

/** One Bot of the roster. The Host store is the team authority; K8 receives the roster as `applyTeam` snapshots. */
export interface BotProfile {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly persona: string;
  /** A model catalog entry id from the brand config, never a runtime model name. */
  readonly model: string;
  /** The role preset id this Bot was created from; absent when not created from a preset. */
  readonly preset?: string;
  readonly toolsets?: readonly string[];
  /** Reserved for per-Bot skill selection. */
  readonly skills?: readonly string[];
  /** Opts the Bot out of dreaming. Absent: it follows the Host-wide setting. */
  readonly dreaming?: false;
}

/** A roster row. Archive is irreversible: K8 refuses an archived Bot in any later snapshot. */
export interface BotRow extends BotProfile {
  readonly archived: boolean;
}

/** The roster at one revision: the store's team revision and its unarchived Bots, oldest first. */
export interface Roster {
  readonly revision: number;
  readonly bots: readonly BotProfile[];
}

/**
 * One Bot resource (#2713): a linked folder or an uploaded file the Bot's file tools may reach. A folder is the owner's
 * own directory at its canonical path; a file is the Host's copy in the Bot's files directory and is read-only.
 */
/**
 * A device-wide connection a Bot may be allowed to use (ADR-059 D14). The owner connects it once in Settings › Connectors;
 * each Bot's Profile only switches it on or off for that Bot.
 */
export const BOT_CONNECTORS = ['cloudflare', 'google_drive', 'onedrive', 'outlook', 'notion', ...CLI_CONNECTORS] as const;
export type BotConnector = (typeof BOT_CONNECTORS)[number];

export interface BotResource {
  readonly id: string;
  readonly kind: 'folder' | 'file';
  /** The folder's or the uploaded file's own name, for display. */
  readonly name: string;
  /** Canonical absolute path: the linked folder, or the Host's copy of the file. */
  readonly path: string;
  /** `write` lets the Bot edit a linked folder; a file is always `read`. */
  readonly access: 'read' | 'write';
  readonly added: number;
}

/**
 * One channel (ADR-0080): a board of topics. It has no members: the owner calls any Bot into a topic with `@`, and a topic
 * that calls nobody goes to the Main Bot. K8 knows nothing of channels; each called Bot works the topic in its own thread.
 */
export interface ChannelProfile {
  readonly id: string;
  readonly name: string;
  /** Given to every Bot called into one of the channel's topics; empty when none. */
  readonly announcement: string;
}

/** A channel row: archived channels included. Archive is irreversible: nothing can be posted in the channel again. */
export interface ChannelRow extends ChannelProfile {
  readonly archived: boolean;
  readonly created: number;
}

/**
 * One topic of a channel: its title is the first line of its first post. A pinned topic lists first. Archive is
 * irreversible: nothing can be posted in the topic again, and the threads of the Bots working it close.
 */
export interface TopicRow {
  readonly id: string;
  readonly channelId: string;
  readonly title: string;
  readonly created: number;
  readonly pinned: boolean;
  readonly archived: boolean;
  /** The transcript `seq` up to which the owner read the topic's replies. */
  readonly viewed: number;
  /** Optional token limit for the topic; null means no budget. */
  readonly budget: number | null;
}

export type TopicPostKind = 'post' | 'call' | 'synthesis' | 'verify';
export type TopicForwardKind = 'call' | 'synthesis' | 'verify' | 'answer';
export type HiddenRootKind = 'conflict_check';

/**
 * One post that calls Bots into a topic, keyed by its action id: an owner post (`author: 'user'`, `kind: 'post'`),
 * a Bot's reply that calls other Bots by name (`author`: that Bot, `kind: 'call'`), or a Host-triggered synthesis /
 * verification forward (`author: 'host'`, `kind: 'synthesis' | 'verify'`). `mentions` are the Bots it called; `targets`
 * are the Bots it goes to, fixed when it was written. `delivered`: every target's thread took it.
 */
export interface TopicPostRecord {
  readonly seq: number;
  readonly topicId: string;
  readonly actionId: string;
  readonly author: string;
  readonly kind: TopicPostKind;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly targets: readonly string[];
  /** Transcript `seq` of the Bot reply quoted by a forwarded post (`call`, `synthesis`, `verify`). */
  readonly refSeq?: number;
  readonly at: number;
  readonly delivered: boolean;
}

/** One forward Turn tied to a topic, with why the Host forwarded it. */
export interface TopicForwardRow {
  readonly turnId: string;
  readonly topicId: string;
  readonly botId: string;
  readonly kind: TopicForwardKind;
  readonly actionId?: string;
}

/**
 * One Bot called into a topic: by whom first (`user` for the owner, else the calling Bot's id), when, and `scanned`, the
 * transcript `seq` up to which its replies were read for calls of other Bots. The Bot works the topic from its `main`.
 */
export interface TopicBotRow {
  readonly topicId: string;
  readonly botId: string;
  readonly calledBy: string;
  readonly joined: number;
  readonly scanned: number;
}

export type TopicDecisionKind = 'choice' | 'text' | 'approve' | 'decline';
export type TopicDecisionBy = 'owner' | 'expiry' | 'rule';

/** One answered question, decision card, confirmation card, or tool approval under a topic's roots. */
export interface TopicDecision {
  readonly at: number;
  readonly botId: string;
  readonly kind: TopicDecisionKind;
  readonly question: string;
  /** Chosen option label (`choice`), typed text (`text`), or `'approve'` / `'decline'` for approvals. */
  readonly answer: string;
  readonly by: TopicDecisionBy;
  readonly consequence?: string;
  readonly note?: string;
}

/** One persisted row in `topic_decisions`, keyed by its unique K8 question, card, or tool-approval id. */
export interface TopicDecisionRecord extends TopicDecision {
  readonly id: string;
  readonly topicId: string;
}

/** One file path touched by a tool call under a topic, with its latest touch time (epoch ms). */
export interface TopicFileRow {
  readonly path: string;
  readonly at: number;
}

/**
 * One transcript entry, in commit order (`seq`), under its K8 thread (ADR-057).
 * - `input`: a user send to the thread it names, keyed by the renderer's action id. `turnId` is absent until K8 committed the input.
 * - `reply`: an accepted reply body, written only after its Turn's outcome committed `succeeded` (#1499 R1); its Turn's thread.
 *   `text` keeps the verbatim bytes accepted against K8's `contentHash`; display and prompt projections strip any trailing
 *   next-message marker with `splitReply`.
 * - `clear`: the thread's context epoch marker, keyed by its action id. Later ContextPacks of the thread omit every row before it.
 */
export type TranscriptEntry =
  | {
    readonly seq: number; readonly kind: 'input'; readonly botId: string; readonly threadId: string; readonly actionId: string; readonly text: string;
    readonly turnId?: string; readonly at: number;
    /** K8's refusal code: K8 never took the input, and no restart sends it again. */
    readonly refused?: string;
  }
  | {
    readonly seq: number; readonly kind: 'reply'; readonly botId: string; readonly threadId: string; readonly turnId: string; readonly taskId: string;
    readonly text: string; readonly at: number;
  }
  | { readonly seq: number; readonly kind: 'clear'; readonly botId: string; readonly threadId: string; readonly actionId: string; readonly at: number };

export type InputEntry = Extract<TranscriptEntry, { kind: 'input' }>;

/** The identity and values of a widget action, before validation against the current item. */
export interface WidgetActionSubmission {
  readonly botId: string;
  readonly widgetId: string;
  readonly action: string;
  readonly actionKey: string;
  readonly values: unknown;
}

/** A `bot-turn:<id>` projection value, as K8 publishes it. */
export type TurnProjection = Turn & { readonly owner: string; readonly reason?: string };

/** Execution and terminal facts persisted alongside a Turn so post-settlement views survive K4 intent compaction. */
export interface TurnExecutionFacts {
  readonly taskId?: string;
  readonly terminalAt?: number;
  readonly terminalReason?: string;
  readonly declineReason?: string;
  readonly todoProgress?: TodoProgress;
}

/** The Host's record of one Turn: its latest projection, execution facts, and, once accepted, its accepted reply body. */
export interface TurnRecord {
  readonly turnId: string;
  readonly botId: string;
  /** The Turn's K8 thread; absent exactly for a room seat Turn. */
  readonly threadId?: string;
  readonly root: string;
  /** Position in the transcript order: the input's `seq` for an input Turn. History after a clear compares it with the epoch. */
  readonly seq: number;
  readonly projection: TurnProjection;
  /** The accepted reply body written to the transcript; absent for a Turn that ended without a visible reply. */
  readonly reply?: string;
  readonly taskId?: string;
  readonly terminalAt?: number;
  readonly terminalReason?: string;
  readonly declineReason?: string;
  readonly todoProgress?: TodoProgress;
}

/** What a widget write stores: gen-ui's record of the item and the app's facts of the actions it sends. */
export interface AdmittedWidget {
  readonly record: HostItemRecord;
  readonly actions: WidgetActionTable;
  /**
   * The data tool call whose result the current rev binds, or null for a widget without one. gen-ui keeps only the
   * snapshot (ADR-068 D3.3), so a report block can rerun its binding only from this. It never reaches a reader.
   */
  readonly request: SnapshotRef | null;
}

/** One widget: its current record, and the transcript position that its first rev fixed (ADR-053 D2). */
export interface WidgetRecord extends AdmittedWidget {
  readonly id: WidgetItemId;
  readonly anchor: number;
  /** The thread of the Turn that rendered its first rev: it shows, folds and is replaced only there (ADR-057). */
  readonly threadId: string;
  /** The Turn that rendered its first rev: the widget shows in that Turn's thread. */
  readonly turnId: string;
  /** The `render_widget` component; a `replaces` keeps it. */
  readonly component: string;
  /** The action ids whose first submission the Host committed. */
  readonly acceptedActions: readonly string[];
}

/** A widget as a report block may cite it (ADR-056 D3). */
export interface WidgetSource {
  readonly turnId: string;
  /** A clear above its anchor folded it (ADR-053 O5). */
  readonly folded: boolean;
  readonly component: string;
  readonly record: HostItemRecord;
  readonly request: SnapshotRef | null;
}

/** `r` and the Host's report counter in decimal, without zero padding: the transcript key and the item id. */
export type ReportItemId = `r${number}`;

/** What a report write stores: the spec the model wrote, and gen-ui's record of the item translated from it. */
export interface AdmittedReport {
  readonly spec: ReportLayoutSpec;
  readonly record: HostItemRecord;
  /**
   * By blockId, the data request each block pinned when it was resolved, for its single-block retry; a block whose
   * registry gave none is absent. It never reaches a reader.
   */
  readonly requests: Readonly<Record<string, JsonValue>>;
}

/** One accepted report. Its rev is the record's: 1 when composed, one more for each accepted patch or block retry. */
export interface ReportRecord extends AdmittedReport {
  readonly id: ReportItemId;
  readonly botId: string;
  /** Its Turn's thread, as for a widget. */
  readonly threadId: string;
  readonly turnId: string;
  /** The anchor base of its Turn, as for a widget (ADR-053 D2). */
  readonly anchor: number;
}

export interface ReportWriteResult {
  readonly id: ReportItemId;
  readonly rev: number;
}

/** The K8 facts of a widget toolset call. Both functions are synchronous. */
export interface WidgetCaller {
  /**
   * The Turn that the calling task runs, or `undefined` once K8 committed a cancel or an end, or for a room seat Turn,
   * which has no thread to own a widget.
   */
  activeTurn(): (Pick<Turn, 'id' | 'botId' | 'source'> & { readonly threadId: string }) | undefined;
  /** K8's `inputRoot`: the Turn that an input committed. It can open a `k8.sqlite` transaction and wait for its lock. */
  inputRoot(actionId: string, threadId: string): string | undefined;
}

/** The K8 facts of a pages toolset call (same synchronous contract as a widget caller). */
export interface PageCaller {
  activeTurn(): (Pick<Turn, 'id' | 'botId' | 'source'> & { readonly threadId: string }) | undefined;
  inputRoot(actionId: string, threadId: string): string | undefined;
}

/** Metadata of one stored web page artifact and all of its immutable versions (ADR-0070 D4). */
export interface PageRecord {
  readonly id: PageItemId;
  readonly pageId: number;
  readonly botId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly anchor: number;
  readonly title: string;
  readonly version: number;
  readonly versions: readonly PageVersionSummary[];
}

/** The card a screenshot belongs to: the Bot, the Turn that proposed the card, and the card (ADR-058 D8). */
export interface EffectShotOwner {
  readonly botId: string;
  readonly turnId: string;
  readonly cardId: string;
}

/** One canonical PNG the runner encoded (ADR-058 D8). The Host stores and serves the bytes and never decodes them. */
export interface EffectShot {
  readonly step: number;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/**
 * One owner-defined standing auto-confirm rule for `confirmable_action` cards (ADR-0084).
 * `botId: null` matches every Bot; otherwise only the named Bot.
 */
export interface StandingRule {
  readonly id: string;
  readonly botId: string | null;
  readonly action: string;
  readonly createdAt: number;
}

export type RoutineGrantStatus = 'granted' | 'revoked';

/** One persisted per-routine read grant in HostStore Schema 19 (`routine_grants`). Never stores credentials or raw sessions. */
export interface RoutineGrantRecord {
  readonly botId: string;
  readonly routineId: string;
  readonly extensionId: string;
  readonly operationId: string;
  readonly definitionVersion: number;
  readonly bindingDigest: string;
  readonly scopeSummary: string;
  readonly effect: 'read';
  readonly status: RoutineGrantStatus;
  readonly revision: number;
  readonly updatedAt: number;
}
