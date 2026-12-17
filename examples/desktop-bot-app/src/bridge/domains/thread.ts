/**
 * The thread bridge domain (#2711, #2712, ADR-057 D7): owner commands on one thread of a Bot. Methods are named
 * `thread.<verb>`, a report of a thread's transcript included; the Host handlers live in `src/host/k8/domain.ts`. Every
 * input names its thread; none is implied. K8's thread refusals ({@link ThreadRefusalCode}) answer `invalid_params` with
 * K8's message, which starts with the code and a colon (`thread_closed: ...`).
 */
import type { TurnCancelResult } from '@byok-sdk/bot-collaboration/host-kit';
import type { ThreadErrorCode } from '@byok-sdk/bot-collaboration/rules';
import type { JsonValue as Json } from '@byok-sdk/core';
import type { ReportSurfaceRead } from '../../host/genui/wire.ts';
import type { BridgeDomain } from '../domain.ts';

/**
 * K8's thread refusal codes, which lead the message of an `invalid_params` answer of a thread method. The reaction codes
 * refuse only a Bot's `react` outcome item (#2751), never an owner command, so no thread method answers them.
 */
export type ThreadRefusalCode = Exclude<ThreadErrorCode, 'invalid_emoji' | 'reaction_limit' | 'not_reactable'>;

export interface ThreadMethods {
  /** One send to an open thread of the Bot, keyed by the renderer's action id, reused on retry. */
  'thread.send': { params: { actionId: string; botId: string; threadId: string; text: string }; result: { turnId: string } };
  /** Advances one thread's context epoch. */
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
  /** Opens an owner thread (1 to 80 code points of title) under the renderer's request id, reused on retry. Optionally pins a provider (ADR-064 D4). It starts no Turn. */
  'thread.open': { params: { requestId: string; botId: string; title: string; provider?: string }; result: { threadId: string } };
  /** Renames any non-`main` thread (1 to 80 code points of title, ADR-057 D9). */
  'thread.rename': { params: { threadId: string; title: string }; result: null };
  /** Closes a thread; K8 disposes of what is open in it (ADR-057 D4a). `main` and an open routine's thread refuse. */
  'thread.close': { params: { threadId: string }; result: null };
  /** Reopens a closed thread; nothing its close disposed of comes back. */
  'thread.reopen': { params: { threadId: string }; result: null };
  'thread.review': { params: { threadId: string; endSeq: number; action: 'close' | 'park' | 'later' | 'resume' }; result: boolean };
  /** The owner saw the thread now (ADR-057 D6): its `ready_for_review` ends until another Turn of it ends. */
  'thread.markViewed': { params: { threadId: string }; result: null };
  /**
   * Forwards the input or reply `itemKey` (`e<n>`) of thread `threadId` to thread `toThreadId` of Bot `toBotId`, with an
   * optional note (ADR-057 D4b). A repeat to the same thread is the same Turn.
   */
  'thread.forward': {
    params: { botId: string; threadId: string; itemKey: string; toBotId: string; toThreadId: string; note?: string };
    result: { turnId: string };
  };
  'thread.cancel': { params: { turnId: string }; result: TurnCancelResult };
  /**
   * The owner confirms or declines a pending confirmation card (ADR-058 D1): K8's `confirmed` is the one authority of the
   * owner's yes. When `always: true` with `decision: 'confirmed'`, also adds a standing rule for `(that Bot, that action)`
   * (ADR-0084). Refusals answer `invalid_params` led by `card_not_found`, `card_expired` or `card_decided`.
   */
  'thread.decideCard': { params: { cardId: string; decision: 'confirmed' | 'rejected'; always?: boolean }; result: null };
  /**
   * The owner cancels a confirmed card (ADR-058 D4): a running card's run is aborted and the card ends with an unknown
   * outcome, and a card whose connector has not started fails with nothing run. Any other card is refused with
   * `card_not_running`.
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
