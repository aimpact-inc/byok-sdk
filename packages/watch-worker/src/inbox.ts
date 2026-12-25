/**
 * The Host's only path for watch hits: an outbound reader of the bound
 * Worker's `watch-inbox.v1` (ADR-059 D6). No webhook, no tunnel, no inbound
 * port: the Host reads `/v1/inbox` when the reader starts, on every doorbell
 * and on every reconnect, until a page comes back empty.
 *
 * Invariants:
 * - **Commit, then ack.** `commit(hits)` persists unseen hits in the plugin store
 *   and commits their Bot turn(s) locally before resolving. `POST /v1/inbox/ack`
 *   is sent only after it resolves; a lost ack makes the Worker resend, and the
 *   plugin store dedupes on `(bindingId, generation, seq)`, so a resend is a no-op (D6).
 * - **One data path.** The doorbell only says `{ latestSeq }`; hits are read
 *   only from `/v1/inbox` (D6).
 * - **One generation.** A page naming another binding or generation than the
 *   binding record is refused whole (D5).
 * - **One template.** While the Worker's `templateDigest` differs from the
 *   Host's, the Host only calls status, inbox and ack; `dryRun` is refused (D5).
 * - **The inbox key is the Host's only Worker credential** (D6; ADR-058 D7).
 *   It reaches the custody role only as its SHA-256 ({@link watchInboxKeyHash})
 *   and never appears in an error message.
 */
import {
  parseWatchDoorbell,
  parseWatchDryRunResult,
  parseWatchInboxAckResult,
  parseWatchInboxPage,
  parseWatchStatus,
  WATCH_DIGEST,
  WATCH_ROUTES,
  type WatchConfig,
  type WatchDryRunResult,
  type WatchInboxHit,
  type WatchStatus,
} from './contract.js';
import { WATCH_BINDING_ID } from './env.js';
import { inboxTransport, WatchInboxError } from './host/inbox-http.js';
import { KEY_SHAPE, randomKey, sha256Hex, workerOrigin } from './host/keys.js';

export { WatchInboxError, type WatchInboxErrorCode, type WatchInboxLocalErrorCode } from './host/inbox-http.js';

/** A new inbox key: 32 random bytes, base64url without padding. The Host generates and keeps it (ADR-059 D6). */
export function generateWatchInboxKey(): string {
  return randomKey();
}

/** Lowercase hex SHA-256 of the inbox key: the only form in which it is handed to the custody role (ADR-058 D7). */
export function watchInboxKeyHash(key: string): Promise<string> {
  if (!KEY_SHAPE.test(key)) throw new RangeError('inbox key must be 43 base64url characters');
  return sha256Hex(key);
}

/** The Host's binding record of its Worker (ADR-059 D5). */
export interface WatchInboxBinding {
  /** The deployed Worker's `https:` origin. */
  readonly url: string;
  readonly bindingId: string;
  /** The DO generation the record holds; pages of any other generation are refused. */
  readonly generation: number;
  /** Lowercase hex SHA-256 of the template this Host ships. */
  readonly templateDigest: string;
}

/** `upgrade_needed` while the Worker's `templateDigest` differs from {@link WatchInboxBinding.templateDigest} (D5). */
export type WatchConnection = 'connected' | 'upgrade_needed';

/** The part of a WebSocket the doorbell uses; the platform `WebSocket` and the `ws` package both fit. */
export interface WebSocketLike {
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}

export interface WatchInboxReaderOptions {
  readonly binding: WatchInboxBinding;
  readonly inboxKey: string;
  /**
   * Persists one inbox page and commits its turns locally. May return `{ ackThrough }` to
   * cap `POST /v1/inbox/ack` at the highest contiguous sequence whose hits have durable Host
   * Turns or terminal dispositions (leaving later held hits unacknowledged on the Worker).
   * Returning `void` acknowledges through the last hit in `hits`.
   */
  commit(hits: readonly WatchInboxHit[]): Promise<void | { readonly ackThrough: number }>;
  readonly fetch?: typeof fetch;
  /**
   * Opens `wss://<worker>/v1/doorbell` with the given headers. Required by
   * {@link WatchInboxReader.start}: a portable `WebSocket` cannot send an
   * `Authorization` header, so the Host injects one that can.
   */
  readonly openDoorbell?: (url: string, headers: Record<string, string>) => WebSocketLike;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  /** Failures that have no caller to throw to: acks, doorbell drains, bad doorbell messages, socket failures. */
  readonly onError?: (error: unknown) => void;
  /** Every validated `/v1/status`. */
  readonly onStatus?: (status: WatchStatus, connection: WatchConnection) => void;
  /** Called after `POST /v1/inbox/ack` confirms deletion through `through`. */
  readonly onAck?: (through: number) => void;
}

export interface WatchInboxReader {
  /** Drains once, then keeps the doorbell open and drains on each ring and each reconnect. */
  start(): void;
  /** Closes the doorbell, cancels the reconnect timer and waits for an in-flight drain to settle. */
  stop(): Promise<void>;
  /** Reads pages until one is empty; resolves with the number of hits committed. Concurrent calls share one run. */
  drain(): Promise<number>;
  /** Advances the Worker ack high-water mark after previously held hits commit locally (ADR-059 D6/D8). */
  ackThrough(through: number): Promise<void>;
  status(): Promise<{ status: WatchStatus; connection: WatchConnection }>;
  /** One fetch and one evaluation on the Worker, nothing stored (D9). Refused unless `connected` (D5). */
  dryRun(config: WatchConfig): Promise<WatchDryRunResult>;
}

/** First reconnect delay of the doorbell (D6). */
export const WATCH_DOORBELL_BACKOFF_MIN_MS = 1_000;
/** Largest reconnect delay of the doorbell (D6). */
export const WATCH_DOORBELL_BACKOFF_MAX_MS = 300_000;

/**
 * The reader of one binding generation. Its cursor lives in memory and starts
 * at 0 in every process: the inbox holds only unacked hits, so the first page
 * of a fresh reader is exactly what the Host has not acknowledged, and anything
 * the plugin store already holds dedupes (D6). A template upgrade makes a new
 * binding record and therefore a new reader (D5 step 4).
 */
export function createWatchInboxReader(options: WatchInboxReaderOptions): WatchInboxReader {
  const { binding, inboxKey, commit } = options;
  const origin = workerOrigin(binding.url);
  if (!WATCH_BINDING_ID.test(binding.bindingId)) throw new RangeError(`bindingId must match ${WATCH_BINDING_ID}`);
  if (!Number.isSafeInteger(binding.generation) || binding.generation < 1) throw new RangeError('generation must be a positive integer');
  if (!WATCH_DIGEST.test(binding.templateDigest)) throw new RangeError('templateDigest must be lowercase hex SHA-256');
  if (!KEY_SHAPE.test(inboxKey)) throw new RangeError('inbox key must be 43 base64url characters');
  const http = inboxTransport(origin, inboxKey, options.fetch ?? globalThis.fetch);
  const report = (error: unknown): void => { options.onError?.(error); };
  const schedule = options.setTimeout ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
  const cancel = options.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>));

  /** Highest seq fetched and handed to `commit` by this reader. */
  let readCursor = 0;
  /** Highest contiguous seq eligible for Worker ack. */
  let ackCursor = 0;
  /** Highest seq the Worker confirmed deleted. */
  let acked = 0;
  let running: Promise<number> | null = null;
  let rerun = false;

  function sameBinding(bindingId: string, generation: number, what: string): void {
    if (bindingId !== binding.bindingId || generation !== binding.generation) {
      throw new WatchInboxError('watch_inbox_generation_mismatch', `${what} is from binding ${bindingId} generation ${generation}, the binding record is ${binding.bindingId} generation ${binding.generation}`);
    }
  }

  async function ack(): Promise<void> {
    const through = ackCursor;
    if (through <= 0 || through <= acked) return;
    try {
      const result = parseWatchInboxAckResult(await http.post(WATCH_ROUTES.ack, { through }));
      acked = Math.max(acked, result.through);
      options.onAck?.(result.through);
    } catch (error) {
      // The commit stands; the next ack covers these seqs (D6).
      report(error);
    }
  }

  async function pass(): Promise<number> {
    let committed = 0;
    for (;;) {
      const page = parseWatchInboxPage(await http.get(`${WATCH_ROUTES.inbox}?after=${readCursor}`), readCursor);
      sameBinding(page.bindingId, page.generation, 'inbox page');
      if (page.hits.length === 0) {
        if (acked < ackCursor) await ack();
        return committed;
      }
      const pageFirstSeq = page.hits[0]!.seq;
      if (readCursor === 0 && pageFirstSeq > 1) acked = Math.max(acked, pageFirstSeq - 1);
      const pageLastSeq = page.hits[page.hits.length - 1]!.seq;
      const result = await commit(page.hits);
      readCursor = pageLastSeq;
      committed += page.hits.length;
      if (result !== undefined) {
        const target = result.ackThrough;
        if (!Number.isSafeInteger(target) || target < 0 || target > pageLastSeq) {
          throw new RangeError(`commit() returned invalid ackThrough ${String(target)} for page ending at seq ${pageLastSeq}`);
        }
        if (target > ackCursor) ackCursor = target;
      } else {
        ackCursor = Math.max(ackCursor, pageLastSeq);
      }
      if (acked < ackCursor) await ack();
    }
  }

  async function ackThrough(through: number): Promise<void> {
    if (!Number.isSafeInteger(through) || through < 0) {
      throw new RangeError(`ackThrough must be a non-negative safe integer, got ${String(through)}`);
    }
    if (through > ackCursor) ackCursor = through;
    if (acked < ackCursor) await ack();
    if (acked < ackCursor) retryLater();
  }

  function drain(): Promise<number> {
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      let total = 0;
      do {
        rerun = false;
        total += await pass();
      } while (rerun);
      return total;
    })().finally(() => { running = null; rerun = false; });
    return running;
  }

  async function status(): Promise<{ status: WatchStatus; connection: WatchConnection }> {
    const parsed = parseWatchStatus(await http.get(WATCH_ROUTES.status));
    sameBinding(parsed.bindingId, parsed.generation, 'status');
    const connection: WatchConnection = parsed.templateDigest === binding.templateDigest ? 'connected' : 'upgrade_needed';
    options.onStatus?.(parsed, connection);
    return { status: parsed, connection };
  }

  async function dryRun(config: WatchConfig): Promise<WatchDryRunResult> {
    const { connection } = await status();
    if (connection !== 'connected') throw new WatchInboxError('watch_upgrade_needed', 'the Worker runs another template; upgrade it before a dry run');
    return parseWatchDryRunResult(await http.post(WATCH_ROUTES.dryRun, { config }));
  }

  // Doorbell (D6): one socket at a time, exponential backoff from 1 s to 5 min, reset by a successful open.
  let stopped = true;
  let socket: WebSocketLike | null = null;
  let timer: unknown = null;
  let failures = 0;

  // Drain recovery: a failed read or commit, or an ack still outstanding after a pass, is retried on its own
  // backoff (1 s to 5 min) while started. A watch at its 16-hit limit stops checking and rings no doorbell,
  // so waiting for the next hit could stall delivery and checking for good (D6).
  let retryTimer: unknown = null;
  let retryFailures = 0;

  function retryLater(): void {
    if (stopped || retryTimer !== null) return;
    const delay = Math.min(WATCH_DOORBELL_BACKOFF_MIN_MS * 2 ** retryFailures, WATCH_DOORBELL_BACKOFF_MAX_MS);
    retryFailures += 1;
    retryTimer = schedule(() => { retryTimer = null; drainQuietly(); }, delay);
  }

  function drainQuietly(): void {
    drain().then(() => {
      if (acked < ackCursor) retryLater();
      else retryFailures = 0;
    }, (error: unknown) => {
      report(error);
      retryLater();
    });
  }

  function reconnectLater(): void {
    if (stopped || timer !== null) return;
    const delay = Math.min(WATCH_DOORBELL_BACKOFF_MIN_MS * 2 ** failures, WATCH_DOORBELL_BACKOFF_MAX_MS);
    failures += 1;
    timer = schedule(() => { timer = null; open(); }, delay);
  }

  function open(): void {
    if (stopped) return;
    const doorbellUrl = `${origin.replace(/^https:/, 'wss:')}${WATCH_ROUTES.doorbell}`;
    let current: WebSocketLike;
    try {
      current = options.openDoorbell!(doorbellUrl, { authorization: `Bearer ${inboxKey}` });
    } catch {
      report(new WatchInboxError('watch_unreachable', `GET ${WATCH_ROUTES.doorbell} could not be opened`));
      reconnectLater();
      return;
    }
    socket = current;
    let ended = false;
    const end = (): void => {
      if (ended || socket !== current) return;
      ended = true;
      socket = null;
      reconnectLater();
    };
    current.addEventListener('open', () => {
      if (socket !== current) return;
      failures = 0;
      drainQuietly();
    });
    current.addEventListener('message', (event) => {
      if (socket !== current) return;
      try {
        const { latestSeq } = parseWatchDoorbell(JSON.parse(messageText(event.data)));
        if (latestSeq > readCursor) drainQuietly();
      } catch (error) {
        report(error);
      }
    });
    current.addEventListener('error', end);
    current.addEventListener('close', end);
  }

  function start(): void {
    if (!options.openDoorbell) throw new TypeError('start() needs openDoorbell: hits are read on every doorbell (ADR-059 D6)');
    if (!stopped) return;
    stopped = false;
    failures = 0;
    retryFailures = 0;
    drainQuietly();
    open();
  }

  async function stop(): Promise<void> {
    stopped = true;
    if (timer !== null) { cancel(timer); timer = null; }
    if (retryTimer !== null) { cancel(retryTimer); retryTimer = null; }
    const current = socket;
    socket = null;
    current?.close();
    await running?.catch(() => undefined);
  }

  return { start, stop, drain, ackThrough, status, dryRun };
}

function messageText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  throw new TypeError('doorbell message must be text');
}
