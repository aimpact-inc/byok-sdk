import { CLI_CONNECTORS } from '../../bridge/domains/cli-connectors.ts';
import type { TodoProgress } from '../activity/cards.ts';
import type { HostItemRecord } from '@aimpact-inc/gen-ui-host';
import type { JsonValue } from '@byok-sdk/wire';
import type { ReportLayoutSpec } from '../../reports/layout/report-layout.ts';
import type { PageItemId, PageVersionSummary } from '../../pages/types.ts';
import type { SnapshotRef, WidgetItemId } from '../../widgets/spec.ts';
import type { WidgetActionTable } from '../../widgets/translate.ts';

/** What the owner set for a Bot. This store is the only place of it; the Host has the name and the instructions made from it. */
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
}

/** A Bot with whether it is archived. That is final: a Bot that comes back is a new Bot. */
export interface BotRow extends BotProfile {
  readonly archived: boolean;
}

/**
 * A device-wide connection a Bot may be allowed to use. The owner connects it once in Settings › Connectors;
 * each Bot's Profile only switches it on or off for that Bot.
 */
export const BOT_CONNECTORS = ['cloudflare', 'google_drive', 'onedrive', 'outlook', 'notion', ...CLI_CONNECTORS] as const;
export type BotConnector = (typeof BOT_CONNECTORS)[number];

/**
 * A folder of the owner, or a file that he gave the Bot, which its file tools can reach. The Host keeps a copy of a file,
 * and the Bot can only read it.
 */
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
 * A board of topics. It has no members: the owner calls any Bot into a topic with `@`, and a topic that calls nobody goes
 * to the Main Bot. Each called Bot works on a topic in a thread of its own (`topicThread` in `bots/contract.ts`).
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
  /** When the owner last looked at the topic, epoch ms. 0: never. */
  readonly viewed: number;
  /** Optional token limit for the topic; null means no budget. */
  readonly budget: number | null;
}

export type TopicPostKind = 'post' | 'call' | 'synthesis' | 'verify';
/**
 * One post that calls Bots into a topic, keyed by its action id: an owner post (`author: 'user'`, `kind: 'post'`),
 * a Bot's reply that calls other Bots by name (`author`: that Bot, `kind: 'call'`), or a Host-triggered synthesis /
 * verification (`author: 'host'`, `kind: 'synthesis' | 'verify'`). `mentions` are the Bots it called; `targets` are the
 * Bots it goes to, fixed when it was written. `delivered`: the thread of every target took it. The message that each of
 * them gets has the action id as its id, so a turn says itself which post it answers.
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
  /** The turn whose answer the post quotes (`call`, `synthesis`, `verify`). */
  readonly refTurn?: string;
  readonly at: number;
  readonly delivered: boolean;
}

/**
 * One Bot called into a topic: by whom first (`user` for the owner, else the calling Bot's id), and when.
 */
export interface TopicBotRow {
  readonly topicId: string;
  readonly botId: string;
  readonly calledBy: string;
  readonly joined: number;
}

export type TopicDecisionKind = 'choice' | 'text' | 'approve' | 'decline';
export type TopicDecisionBy = 'owner' | 'expiry' | 'rule';

/** One answered question, decided card or tool approval in a thread of a topic. */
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

/** `id` is that of the question, the card or the tool approval, so the same decision is written once. */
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
 * One turn that ended: what the app wants to know of it later without the rows of the Host. `bots/turn-log.ts` writes it
 * after its listeners have heard the turn, and it can be written again.
 */
export interface TurnLogRow {
  readonly turn: string;
  readonly thread: string;
  readonly bot: string;
  /** The work that the turn belongs to: the turn of the message that began it. A budget counts by it. */
  readonly root: string;
  /** The position in the thread, from 1 on. */
  readonly ordinal: number;
  /** The last attempt of its run, which the device calls its task. `null` when the turn never had one. */
  readonly attempt: string | null;
  /** When it was asked, or else when the app first saw it. Epoch ms, as `endedAt`. */
  readonly askedAt: number;
  readonly endedAt: number;
  /** The to-do list as the agent left it. `null` when it wrote none. */
  readonly todo: TodoProgress | null;
}

/** The identity and values of a widget action, before the store checks them against the widget. */
export interface WidgetActionSubmission {
  readonly botId: string;
  readonly widgetId: string;
  readonly action: string;
  readonly actionKey: string;
  readonly values: unknown;
}

/** A press of the owner on a button of a widget. The words of the button go to the Bot as a message of the owner. */
export interface WidgetPress {
  /** The request key of the message, so a repeated press sends nothing more. */
  readonly key: string;
  readonly bot: string;
  readonly thread: string;
  readonly text: string;
  /** The turn that answers it. `null` until the Host took the message: the next start sends it again. */
  readonly turn: string | null;
}

/** What a widget write stores: gen-ui's record of the item and the app's facts of the actions it sends. */
export interface AdmittedWidget {
  readonly record: HostItemRecord;
  readonly actions: WidgetActionTable;
  /**
   * The data tool call whose result the current rev binds, or null for a widget without one. gen-ui keeps only the
   * snapshot, so a report block can rerun its binding only from this. It never reaches a reader.
   */
  readonly request: SnapshotRef | null;
}

/** One widget: its current record, and where its first rev was made. */
export interface WidgetRecord extends AdmittedWidget {
  readonly id: WidgetItemId;
  /** When its first rev was written, epoch ms. A later clear of its thread folds it. */
  readonly at: number;
  /** The thread of that turn. It shows, folds and is replaced only there. */
  readonly threadId: string;
  /** In the chat it stands at this turn. */
  readonly turnId: string;
  /** The `render_widget` component; a `replaces` keeps it. */
  readonly component: string;
  /** The buttons that the owner pressed and whose message the Host took, the first one first. */
  readonly acceptedActions: readonly string[];
}

/** A widget as a report block may cite it. */
export interface WidgetSource {
  readonly turnId: string;
  /** The owner has cleared the thread since then. */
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
  /** When it was composed, epoch ms, as for a widget. */
  readonly at: number;
}

export interface ReportWriteResult {
  readonly id: ReportItemId;
  readonly rev: number;
}

/** Metadata of one stored web page artifact and all of its immutable versions. */
export interface PageRecord {
  readonly id: PageItemId;
  readonly pageId: number;
  readonly botId: string;
  readonly threadId: string;
  readonly turnId: string;
  /** When its first version was written, epoch ms, as for a widget. */
  readonly at: number;
  readonly title: string;
  readonly version: number;
  readonly versions: readonly PageVersionSummary[];
}

/** The card a screenshot belongs to: the Bot, the Turn that proposed the card, and the card. */
export interface EffectShotOwner {
  readonly botId: string;
  readonly turnId: string;
  readonly cardId: string;
}

/** One canonical PNG the runner encoded. The Host stores and serves the bytes and never decodes them. */
export interface EffectShot {
  readonly step: number;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/** What the owner allows for good: this action, of this Bot or of every Bot (`botId: null`). `id` is the key of the rule in the Host. */
export interface StandingRule {
  readonly id: string;
  readonly botId: string | null;
  readonly action: string;
  readonly createdAt: number;
}

export type RoutineGrantStatus = 'granted' | 'revoked';

/** What a routine may read when nobody is there to ask. It holds no credentials. */
export interface RoutineGrantRecord {
  readonly botId: string;
  readonly routineId: string;
  readonly extensionId: string;
  readonly operationId: string;
  /** Digest of the text and the times of the routine that the owner allowed it for. After a change of them it does not hold. */
  readonly definitionDigest: string;
  readonly bindingDigest: string;
  readonly scopeSummary: string;
  readonly effect: 'read';
  readonly status: RoutineGrantStatus;
  readonly revision: number;
  readonly updatedAt: number;
}
