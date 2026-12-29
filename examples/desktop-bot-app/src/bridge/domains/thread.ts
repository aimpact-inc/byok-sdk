/**
 * What the owner does in one thread of a Bot, also with a report in it. Every input names its thread. When the Host
 * refuses it, the answer is `invalid_params` with a message that begins with a {@link ThreadRefusalCode} and a colon
 * (`thread_closed: ...`). The handlers are in `src/host/bots/domain.ts`.
 */
import type { JsonValue as Json } from '@byok-sdk/wire';
import type { ReportSurfaceRead } from '../../host/genui/wire.ts';
import type { TurnConclusion } from '../../host/threads/project.ts';
import type { BridgeDomain } from '../domain.ts';

/** Why a method of a thread changed nothing. */
export type ThreadRefusalCode =
  | 'thread_not_found' | 'thread_closed' | 'thread_open' | 'main_thread' | 'routine_open' | 'invalid_title' | 'invalid_reason'
  | 'invalid_text' | 'provider_unavailable' | 'tool_authorization_unsupported' | 'not_main_thread' | 'not_own_thread'
  | 'thread_bot_mismatch' | 'message_not_found' | 'content_mismatch' | 'not_forwardable' | 'thread_budget_exhausted'
  | 'thread_message_budget_exhausted' | 'budget_exhausted' | 'bot_active_thread_limit' | 'forward_limit' | 'queue_full'
  | 'open_asks_limit' | 'outside_authority';

/** What became of a turn that the owner stopped. `conclusion` says how one ended that was over already. */
export interface TurnCancelResult {
  readonly turnId: string;
  /** `cancel_pending`: this computer has to stop its run first. */
  readonly result: 'cancelled' | 'cancel_pending' | 'already_settled';
  readonly conclusion?: TurnConclusion | 'succeeded';
}

export interface ThreadMethods {
  /** One send to an open thread of the Bot, keyed by the renderer's action id, reused on retry. */
  'thread.send': { params: { actionId: string; botId: string; threadId: string; text: string }; result: { turnId: string } };
  /** The Bot starts anew in its main thread, the only one that takes this. Every message stays. */
  'thread.clear': { params: { actionId: string; botId: string; threadId: string }; result: null };
  /**
   * Gets a message ready for the owner (#3291, ADR-0091 D1): on Bot `botId`'s thread `threadId`, on a new thread titled
   * `newThreadTitle` (opened under `requestId`, reused on retry), or else on `main`. The Host pushes `thread.prepared` and
   * the window comes forward on that thread. Without `send: true` nothing is sent and `text` waits in its composer; with
   * `send: true` it is one `thread.send` keyed by `requestId`. Desktop and product methods only.
   */
  'thread.prepare': {
    params: { requestId: string; botId: string; threadId?: string; newThreadTitle?: string; text: string; send?: boolean };
    result: { threadId: string; turnId: string | null };
  };
  /** Opens an owner thread (1 to 80 code points of title) under the renderer's request id, reused on retry. Optionally pins a provider. It starts no Turn. */
  'thread.open': { params: { requestId: string; botId: string; title: string; provider?: string }; result: { threadId: string } };
  /** Renames any non-`main` thread (1 to 80 code points of title, ADR-057 D9). */
  'thread.rename': { params: { threadId: string; title: string }; result: null };
  /** Closes a thread with everything that is open in it. The main thread and the one of an active routine are refused. */
  'thread.close': { params: { threadId: string }; result: null };
  /** Opens a closed thread again. What was open in it does not come back. */
  'thread.reopen': { params: { threadId: string }; result: null };
  /**
   * What the owner does with a result that he is asked about. `endSeq` is that of the review he saw. `false`: the thread
   * has another result since then.
   */
  'thread.review': { params: { threadId: string; endSeq: number; action: 'close' | 'park' | 'later' | 'resume' }; result: boolean };
  /** The owner has seen the thread. It is not `ready_for_review` any more until another turn ends. */
  'thread.markViewed': { params: { threadId: string }; result: null };
  /**
   * Sends the message or the answer `itemKey` of thread `threadId` along to thread `toThreadId` of Bot `toBotId`, with an
   * optional note. As with `thread.send`, the action id is reused on retry, and a new one sends it again.
   */
  'thread.forward': {
    params: { actionId: string; botId: string; threadId: string; itemKey: string; toBotId: string; toThreadId: string; note?: string };
    result: { turnId: string };
  };
  'thread.cancel': { params: { turnId: string }; result: TurnCancelResult };
  /**
   * The owner says yes or no to a card. With `always: true` and `confirmed` he also allows this action of this Bot for good.
   * Refusals answer `invalid_params` led by `card_not_found`, `card_expired` or `card_decided`.
   */
  'thread.decideCard': { params: { cardId: string; decision: 'confirmed' | 'rejected'; always?: boolean }; result: null };
  /**
   * The owner stops an approved card. When its action has started, nobody knows how it ends; when not, it does not start.
   * Any other card is refused with `card_not_running`.
   */
  'thread.cancelCard': { params: { cardId: string }; result: null };
  /** Answers a question or submits a widget action; the item names its thread. */
  'thread.act': {
    params: { botId: string; itemKey: string; action: string; actionKey: string; values: Json };
    result: { turnId: string } | null;
  };
  /**
   * One report (ADR-056 D7, ADR-068 D2): its current rev and its surface, projected for the renderer's catalogs.
   * `itemKey` is the `r<n>` key of its transcript item. An unknown report is `invalid_params`.
   */
  'thread.report': { params: { botId: string; itemKey: string }; result: ReportSurfaceRead };
  /**
   * Retries one failed or unavailable block, named by the id of its component in the surface (ADR-056 D4, ADR-068 D3.7).
   * Answers the report's rev, the current one for a block that is ready already. `invalid_params`: an unknown report or
   * block, or a block whose binding cannot run again; `method_failed`: a block with no attempts left, or a report that
   * changed during the retry.
   */
  'thread.retryReportBlock': { params: { botId: string; itemKey: string; componentId: string }; result: { rev: number } };
  /**
   * Where this app can share a report (ADR-0090 D7): the fork's destination and the menu items it offers. The public
   * desktop answers `{ destination: null, targets: [] }`. Desktop only.
   */
  'thread.shareOffer': { params: undefined; result: { destination: string | null; targets: readonly ('link' | 'phone')[] } };
  /**
   * Sends one report's read-only page (`html`, the page Print opens without the print dialog) to the fork's share
   * extension once the owner confirmed it, and answers the `https:` address where it opens (ADR-0090 D7). `rev` is the
   * rev the owner saw. `invalid_params`: no such target, an unknown report, a changed rev or a page over 4 MiB;
   * `method_failed`: the extension failed. Desktop only.
   */
  'thread.share': {
    params: { botId: string; itemKey: string; rev: number; target: 'link' | 'phone'; title: string; html: string };
    result: { url: string };
  };
}

/** Host push after `thread.prepare`: the window comes forward on the thread, with `text` in its composer unless `sent`. */
export interface ThreadPreparedEvent {
  readonly event: 'thread.prepared';
  readonly botId: string;
  readonly threadId: string;
  readonly text: string;
  /** `send: true` already sent `text`. */
  readonly sent: boolean;
}

export const THREAD_DOMAIN = {
  renderer: ['thread.send', 'thread.prepare', 'thread.clear', 'thread.open', 'thread.rename', 'thread.close', 'thread.reopen', 'thread.review', 'thread.markViewed', 'thread.forward',
    'thread.cancel', 'thread.decideCard', 'thread.cancelCard', 'thread.act', 'thread.report', 'thread.retryReportBlock', 'thread.shareOffer', 'thread.share'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<ThreadMethods>;
