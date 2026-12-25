import {
  WATCH_CHECKS_PER_ALARM,
  WATCH_INBOX_PAGE_MAX,
  WATCH_INBOX_PER_WATCH,
  WATCH_INBOX_PROTOCOL,
  WATCH_PUSH_DEDUPE_CLEANUP_MAX,
  WATCH_PUSH_DEDUPE_MAX,
  WATCH_PUSH_FANOUT_MAX,
  checkWatchConfig,
  checkWatchPushFanout,
  initialConditionState,
  needsLocalDate,
  nextWatchCheck,
  stepCondition,
  watchLocalDate,
  type WatchCatalog,
  type WatchCheckError,
  type WatchConfig,
  type WatchConditionState,
  type WatchDoorbell,
  type WatchGenerationState,
  type WatchHealth,
  type WatchInboxAckResult,
  type WatchInboxHit,
  type WatchInboxPage,
  type WatchRunState,
  type WatchRunStatus,
  type WatchStatus,
} from '../contract.js';
import type { DurableObjectState, HubSocket, SqlStorage, SqlValue, UpgradeResponseInit, WatchWorkerEnv } from './cf-types.js';
import { configurePingPongAutoResponse, webSocketPair } from './cf-types.js';
import { decimalSeq, exactRecord, json, readDeployment, readJsonBody, routeError, type WatchDeployment } from './http.js';
import { INGEST_PUSH_PATH, type VerifiedWatchPush } from './push.js';
import { matchWatchRoute } from './routes.js';
import { readWatchSource, type WatchReadOutcome, type WatchSourceBinding, type WatchSourceReading } from './source.js';

/** Watch rows one hub holds (`watch_limit`); also the `/v1/status` bound the Host parser enforces. */
export const WATCH_HUB_ROWS_MAX = 256;

/** The clock and network a hub and the Worker use; production passes `Date.now` and the global `fetch`. */
export interface WatchRuntimeDeps {
  now(): number;
  readonly fetch: typeof fetch;
}

/**
 * The runtime JSON of a watch row: the D2 condition state plus what
 * `/v1/status` reports. One column, so a check is one row write (D5).
 * `last` doubles as the reported `lastValue`.
 */
interface WatchRun extends WatchConditionState {
  readonly health: WatchHealth;
  readonly lastCheckedAt: number | null;
  readonly lastAsOf: number | null;
  readonly lastError: WatchCheckError | null;
}

interface WatchRow {
  readonly id: string;
  readonly version: number;
  readonly config: string;
  readonly state: WatchRunState;
  readonly next_check_at: number | null;
  readonly run: string;
  [column: string]: SqlValue;
}
interface MetaRow { readonly generation: number; readonly sealed: number; readonly day: string; readonly checks: number; readonly row_writes: number; readonly alarms: number; readonly last_seq: number; [column: string]: SqlValue }
interface InboxRow { readonly seq: number; readonly watch_id: string; readonly version: number; readonly checked_at: number; readonly as_of: number; readonly value: number; readonly previous: number | null; [column: string]: SqlValue }

/**
 * Generation-local SQLite state (ADR-059 D5, ADR-063 D2):
 *
 * - `watches`: one row per watch, clustered on its id; config JSON, run state
 *   and `next_check_at`, which is non-null exactly when the watch is active and
 *   schedulable. No secondary index: an index would add a billed row write to
 *   every check, and at most {@link WATCH_HUB_ROWS_MAX} rows are scanned.
 * - `inbox`: unacknowledged hits by `seq`.
 * - `push_dedupe`: signed event identities until their replay windows close.
 * - `meta`: one row; the binding generation this instance serves, whether it
 *   is sealed during restoration or handoff, the UTC day's counters
 *   and `last_seq`, the issuer of `seq`, so seqs stay monotonic within a
 *   generation even after an ack drained the inbox.
 */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS watches (id TEXT PRIMARY KEY, version INTEGER NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL, next_check_at INTEGER, run TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY, watch_id TEXT NOT NULL, version INTEGER NOT NULL, checked_at INTEGER NOT NULL, as_of INTEGER NOT NULL, value REAL NOT NULL, previous REAL)`,
  `CREATE TABLE IF NOT EXISTS push_dedupe (dedupe_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL, sealed INTEGER NOT NULL, day TEXT NOT NULL, checks INTEGER NOT NULL, row_writes INTEGER NOT NULL, alarms INTEGER NOT NULL, last_seq INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO meta (id, generation, sealed, day, checks, row_writes, alarms, last_seq) VALUES (1, 0, 0, '', 0, 0, 0, 0)`,
];

const utcDay = (instant: number): string => new Date(instant).toISOString().slice(0, 10);

/** A new upgrade target starts sealed, including before its first admin or inbox request. */
const isSealed = (meta: MetaRow, generation: number): boolean => meta.generation === 0 ? generation > 1 : meta.sealed === 1;

/** The `WatchHub` instance surface workerd calls. */
export interface WatchHubInstance {
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
  webSocketMessage(socket: HubSocket, message: string | ArrayBuffer): void;
  webSocketClose(socket: HubSocket, code: number, reason: string, wasClean: boolean): void;
  webSocketError(socket: HubSocket, error: unknown): void;
}
/** The `WatchHub` Durable Object class (SQLite backend), constructed by workerd. */
export type WatchHubClass = new (ctx: DurableObjectState, env: WatchWorkerEnv) => WatchHubInstance;

/** Billed row writes of one mutation, read from each cursor and added to `meta.row_writes` by its one meta write. */
interface Tally { rowsWritten: number }

/**
 * The `WatchHub` class over a fixed catalog (ADR-059 D4–D6). One instance per
 * binding generation; the Worker has already checked the key of every request
 * it forwards, so the object only dispatches.
 */
export function createWatchHubClass(sources: ReadonlyMap<string, WatchSourceBinding>, deps: WatchRuntimeDeps): WatchHubClass {
  const catalog: WatchCatalog = [...sources.values()].map(s => s.descriptor);

  class WatchHub implements WatchHubInstance {
    readonly #ctx: DurableObjectState;
    readonly #env: WatchWorkerEnv;
    readonly #sql: SqlStorage;
    /** The running `alarm()`, which a seal waits for; workerd runs one instance, so memory is the whole truth. */
    #alarmRun: Promise<void> | null = null;

    constructor(ctx: DurableObjectState, env: WatchWorkerEnv) {
      this.#ctx = ctx;
      this.#env = env;
      this.#sql = ctx.storage.sql;
      configurePingPongAutoResponse(ctx);
      for (const statement of SCHEMA) this.#sql.exec(statement).toArray();
    }

    async fetch(request: Request): Promise<Response> {
      const deployment = readDeployment(this.#env);
      if (!deployment) return routeError(503, 'not_configured', 'the Worker bindings, vars or secrets are missing');
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname === INGEST_PUSH_PATH) {
        if (!(await this.#current(deployment.generation, false))) return routeError(404, 'not_found', 'this hub belongs to a retired generation');
        return this.#ingestPush(await request.json() as VerifiedWatchPush, deployment.generation);
      }
      const match = matchWatchRoute(request.method, url.pathname);
      if ('miss' in match) return match.miss === 404 ? routeError(404, 'not_found', 'no such route') : routeError(405, 'method_not_allowed', 'method not allowed');
      if (match.key === 'vendor_push') return routeError(404, 'not_found', 'pushes are authenticated by the Worker');
      if (!(await this.#current(deployment.generation))) return routeError(404, 'not_found', 'this hub belongs to a retired generation');
      switch (match.route) {
        case 'inbox': return this.#inbox(url, deployment);
        case 'ack': return this.#ack(request);
        case 'status': return json(this.#status(deployment));
        case 'doorbell': return this.#doorbell(request);
        case 'putWatch': return this.#put(match.watchId!, request);
        case 'deleteWatch': return this.#delete(match.watchId!);
        case 'seal': return this.#seal(request, deployment);
        case 'resume': return this.#resume(request, deployment);
        // The Worker answers dry runs without storage (D9); a forwarded one is a routing bug.
        case 'dryRun': return routeError(404, 'not_found', 'dry runs are answered by the Worker');
      }
    }

    /**
     * One alarm invocation (D4, D5): the due watches, at most
     * {@link WATCH_CHECKS_PER_ALARM}, read concurrently with one subrequest
     * each and no retry; then one transaction writes each watch row once, the
     * hits and the meta row once. A watch changed by a request that ran while
     * the reads were in flight keeps that change and drops its reading.
     *
     * A sealed hub starts no check. An alarm already reading when the seal
     * arrived finishes and commits its hits; the seal waits for it (D5).
     */
    async alarm(): Promise<void> {
      const run = this.#runAlarm();
      this.#alarmRun = run;
      try { await run; } finally { if (this.#alarmRun === run) this.#alarmRun = null; }
    }

    async #runAlarm(): Promise<void> {
      const deployment = readDeployment(this.#env);
      if (!deployment || !(await this.#current(deployment.generation))) return;
      if (this.#meta().sealed === 1) return;
      const now = deps.now();
      const due = this.#sql.exec<WatchRow>(
        `SELECT * FROM watches WHERE next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at, id LIMIT ?`,
        now, WATCH_CHECKS_PER_ALARM,
      ).toArray();
      const checks = due.map(row => {
        const config = JSON.parse(row.config) as WatchConfig;
        return { row, config, source: sources.get(config.source.id) };
      });
      const outcomes = await Promise.all(checks.map(({ config, source }): Promise<WatchReadOutcome> => source?.pull
        ? readWatchSource(source, config.source.params, this.#env, deps.fetch, now)
        : Promise.resolve({ ok: false, code: 'source_failed', message: `source ${config.source.id} is not in the catalog` })));
      const latestSeq = this.#ctx.storage.transactionSync((): number | null => {
        const tally: Tally = { rowsWritten: 0 };
        const pending = this.#pendingByWatch();
        const issuedFrom = this.#meta().last_seq;
        let lastSeq = issuedFrom;
        checks.forEach(({ row, config, source }, i) => {
          const current = this.#row(row.id);
          if (!current || current.version !== row.version || current.next_check_at !== row.next_check_at) return;
          const outcome = outcomes[i]!;
          const count = pending.get(row.id) ?? 0;
          const before = JSON.parse(current.run) as WatchRun;
          if (outcome.ok && source?.pull) {
            const localDate = needsLocalDate(config.condition) ? watchLocalDate(source.descriptor, now) : null;
            lastSeq = this.#recordReading(tally, current, config, source, before, count, now, localDate, outcome.reading, lastSeq);
            return;
          }
          this.#saveRun(tally, current, config, source, count, now, {
            ...before, health: 'source_error', lastCheckedAt: now, lastError: outcome.ok ? 'source_failed' : outcome.code,
          });
        });
        this.#writeMeta(tally, now, { checks: checks.length, alarms: 1, lastSeq });
        return lastSeq > issuedFrom ? lastSeq : null;
      });
      await this.#reschedule(true);
      if (latestSeq !== null) this.#ring({ latestSeq });
    }

    #ingestPush(event: VerifiedWatchPush, generation: number): Response {
      const { receivedAt, dedupeKey, sourceId } = event;
      const source = sources.get(sourceId);
      if (!source?.push) return routeError(404, 'not_found', 'no such push source');
      const meta = this.#meta();
      if (isSealed(meta, generation)) {
        const response = routeError(503, 'generation_sealed', 'the WatchHub generation is sealed');
        response.headers.set('retry-after', '5');
        return response;
      }

      const result = this.#ctx.storage.transactionSync(() => {
        const replay = this.#sql.exec<{ expires_at: number }>(`SELECT expires_at FROM push_dedupe WHERE dedupe_key = ?`, dedupeKey).toArray()[0];
        if (replay && replay.expires_at >= receivedAt) return { duplicate: true } as const;

        // Both sets of params passed checkWatchConfig and have this source's key order.
        const params = JSON.stringify(event.params);
        const matches = this.#sql.exec<WatchRow>(`SELECT * FROM watches WHERE state = 'active' ORDER BY id`).toArray().flatMap(row => {
          const config = JSON.parse(row.config) as WatchConfig;
          if (config.source.id !== sourceId || JSON.stringify(config.source.params) !== params) return [];
          const run = JSON.parse(row.run) as WatchRun;
          return run.health === 'inbox_full' ? [] : [{ row, config, run }];
        });
        if (matches.length === 0) return { matched: 0, lastSeq: meta.last_seq };

        const tally: Tally = { rowsWritten: 0 };
        this.#write(tally, `DELETE FROM push_dedupe WHERE dedupe_key IN (
          SELECT dedupe_key FROM push_dedupe WHERE expires_at < ? LIMIT ?
        )`, receivedAt, WATCH_PUSH_DEDUPE_CLEANUP_MAX);
        const size = this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM push_dedupe`).toArray()[0]!.n;
        // A full table after cleanup implies zero expired rows were deleted. An
        // expired copy of this event can still exist outside the cleanup batch.
        if (size >= WATCH_PUSH_DEDUPE_MAX) return { full: true } as const;
        this.#write(tally, `INSERT INTO push_dedupe (dedupe_key, expires_at) VALUES (?, ?)
          ON CONFLICT (dedupe_key) DO UPDATE SET expires_at = excluded.expires_at`, dedupeKey, event.expiresAt);
        const pending = this.#pendingByWatch();
        let lastSeq = meta.last_seq;
        let localDate: string | undefined;
        for (const { row, config, run } of matches) {
          const day = needsLocalDate(config.condition) ? (localDate ??= watchLocalDate(source.descriptor, receivedAt)) : null;
          lastSeq = this.#recordReading(tally, row, config, source, run, pending.get(row.id) ?? 0, receivedAt, day, event, lastSeq);
        }
        this.#writeMeta(tally, receivedAt, { checks: matches.length, lastSeq });
        return { matched: matches.length, lastSeq };
      });
      if ('full' in result) return routeError(503, 'push_dedupe_full', 'the push dedupe table is full');
      if ('duplicate' in result) return json({ accepted: true, duplicate: true });
      if (result.lastSeq > meta.last_seq) this.#ring({ latestSeq: result.lastSeq });
      return json({ accepted: true, matched: result.matched });
    }

    #recordReading(tally: Tally, row: WatchRow, config: WatchConfig, source: WatchSourceBinding, before: WatchRun, pending: number,
      now: number, localDate: string | null, reading: WatchSourceReading, lastSeq: number): number {
      const { value, asOf } = reading;
      const step = stepCondition(config, before, value, now, localDate);
      if (step.hit) {
        lastSeq += 1;
        this.#write(tally, `INSERT INTO inbox (seq, watch_id, version, checked_at, as_of, value, previous) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          lastSeq, row.id, row.version, now, asOf, step.hit.value, step.hit.previous);
      }
      this.#saveRun(tally, row, config, source, pending + Number(step.hit !== null), now, {
        ...step.state, health: 'ok', lastCheckedAt: now, lastAsOf: asOf, lastError: null,
      });
      return lastSeq;
    }

    #saveRun(tally: Tally, row: WatchRow, config: WatchConfig, source: WatchSourceBinding | undefined, pending: number, now: number, run: WatchRun): void {
      const plan = schedule(config, source, run.health, pending, now);
      this.#write(tally, `UPDATE watches SET next_check_at = ?, run = ? WHERE id = ?`, plan.next, JSON.stringify({ ...run, health: plan.health }), row.id);
    }

    webSocketMessage(): void {
      // The doorbell only rings; inbound messages are ignored (D6).
    }

    webSocketClose(socket: HubSocket): void {
      try { socket.close(1000, 'closed'); } catch { /* already closed */ }
    }

    webSocketError(): void {
      // A broken doorbell drops out of getWebSockets(); the Host reconnects with backoff (D6).
    }

    // -- inbox (watch-inbox.v1) ------------------------------------------------

    #inbox(url: URL, deployment: WatchDeployment): Response {
      const after = decimalSeq(url.searchParams.get('after') ?? '0');
      if (after === undefined) return routeError(400, 'bad_request', 'after must be a non-negative integer');
      const rows = this.#sql.exec<InboxRow>(`SELECT * FROM inbox WHERE seq > ? ORDER BY seq LIMIT ?`, after, WATCH_INBOX_PAGE_MAX).toArray();
      const hits: WatchInboxHit[] = rows.map(r => ({
        generation: deployment.generation, seq: r.seq, watchId: r.watch_id, version: r.version,
        checkedAt: r.checked_at, asOf: r.as_of, value: r.value, previous: r.previous,
      }));
      const page: WatchInboxPage = {
        inboxProtocol: WATCH_INBOX_PROTOCOL, bindingId: deployment.bindingId, generation: deployment.generation,
        hits, latestSeq: this.#meta().last_seq,
      };
      return json(page);
    }

    /**
     * Deletes hits through `through` (D6). Idempotent: a repeated ack deletes
     * nothing and writes nothing. A watch stopped by `inbox_full` whose pending
     * hits fell below {@link WATCH_INBOX_PER_WATCH} resumes from now.
     */
    async #ack(request: Request): Promise<Response> {
      const body = exactRecord(await readJsonBody(request), ['through']);
      const through = body?.through;
      if (!Number.isSafeInteger(through) || (through as number) < 0) return routeError(400, 'bad_request', 'body must be { through: non-negative integer }');
      if ((through as number) > this.#meta().last_seq) return routeError(400, 'bad_request', 'through is past latestSeq');
      const now = deps.now();
      const changed = this.#ctx.storage.transactionSync((): boolean => {
        const tally: Tally = { rowsWritten: 0 };
        this.#write(tally, `DELETE FROM inbox WHERE seq <= ?`, through as number);
        if (tally.rowsWritten === 0) return false;
        const pending = this.#pendingByWatch();
        for (const row of this.#sql.exec<WatchRow>(`SELECT * FROM watches WHERE state = 'active' AND next_check_at IS NULL`).toArray()) {
          const run = JSON.parse(row.run) as WatchRun;
          const count = pending.get(row.id) ?? 0;
          if (run.health !== 'inbox_full' || count >= WATCH_INBOX_PER_WATCH) continue;
          const config = JSON.parse(row.config) as WatchConfig;
          const plan = schedule(config, sources.get(config.source.id), run.health, count, now);
          this.#write(tally, `UPDATE watches SET next_check_at = ?, run = ? WHERE id = ?`, plan.next, JSON.stringify({ ...run, health: plan.health }), row.id);
        }
        this.#writeMeta(tally, now, {});
        return true;
      });
      if (changed) await this.#reschedule(false);
      const result: WatchInboxAckResult = { through: through as number, pending: this.#pendingCount() };
      return json(result);
    }

    #status(deployment: WatchDeployment): WatchStatus {
      const meta = this.#meta();
      const day = utcDay(deps.now());
      const today = meta.day === day;
      const pending = this.#pendingByWatch();
      const watches = this.#sql.exec<WatchRow>(`SELECT * FROM watches ORDER BY id`).toArray().map(row => runStatus(row, pending.get(row.id) ?? 0));
      return {
        inboxProtocol: WATCH_INBOX_PROTOCOL,
        templateDigest: deployment.templateDigest,
        bindingId: deployment.bindingId,
        generation: deployment.generation,
        day,
        usage: today ? { checks: meta.checks, rowWrites: meta.row_writes, alarms: meta.alarms } : { checks: 0, rowWrites: 0, alarms: 0 },
        watches,
      };
    }

    /** Accepts a doorbell socket with the hibernation API; evicts stale prior sockets with 4409 REPLACED (D6). */
    #doorbell(request: Request): Response {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return routeError(400, 'bad_request', 'the doorbell is a WebSocket upgrade');
      for (const prior of this.#ctx.getWebSockets()) {
        try { prior.close(4409, 'REPLACED'); } catch { /* already closed */ }
      }
      const [client, server] = webSocketPair();
      this.#ctx.acceptWebSocket(server);
      const init: UpgradeResponseInit = { status: 101, webSocket: client };
      return new Response(null, init);
    }

    #ring(message: WatchDoorbell): void {
      const text = JSON.stringify(message);
      for (const socket of this.#ctx.getWebSockets()) {
        try { socket.send(text); } catch { /* a closing socket; the Host reconnects and reads the inbox */ }
      }
    }

    // -- admin writes ----------------------------------------------------------

    /**
     * `PUT /v1/watches/:id` (D1, D5): the Host's ledger version rewritten as is.
     * A higher version replaces the config and resets the run state; the same
     * version with the identical config only changes `state`, keeping the run
     * state; anything else is `version_stale`. Activation schedules from now.
     */
    async #put(watchId: string, request: Request): Promise<Response> {
      const body = exactRecord(await readJsonBody(request), ['version', 'config', 'state']);
      if (!body || !Number.isSafeInteger(body.version) || (body.version as number) < 1 || (body.state !== 'active' && body.state !== 'paused')) {
        return routeError(400, 'bad_request', 'body must be { version: positive integer, config, state: active | paused }');
      }
      const checked = checkWatchConfig(body.config, catalog);
      if (!checked.ok) return routeError(400, checked.code, checked.message);
      const version = body.version as number;
      const state = body.state as WatchRunState;
      const config = checked.config;
      const configJson = JSON.stringify(config);
      const source = sources.get(config.source.id);
      const now = deps.now();
      const existing = this.#row(watchId);
      if (existing && (version < existing.version || (version === existing.version && configJson !== existing.config))) {
        return routeError(409, 'version_stale', `watch ${watchId} is at version ${existing.version}`);
      }
      if (existing && version === existing.version && state === existing.state) return json(runStatus(existing, this.#pendingByWatch().get(watchId) ?? 0));
      if (!existing && this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM watches`).toArray()[0]!.n >= WATCH_HUB_ROWS_MAX) {
        return routeError(409, 'watch_limit', `a hub holds at most ${WATCH_HUB_ROWS_MAX} watches`);
      }
      if (checked.source.channel.mode === 'signed_vendor_push') {
        const peers = this.#sql.exec<Pick<WatchRow, 'config'>>(`SELECT config FROM watches WHERE id != ?`, watchId).toArray();
        const error = checkWatchPushFanout(config, peers.map(row => JSON.parse(row.config) as WatchConfig));
        if (error) return routeError(409, error, `at most ${WATCH_PUSH_FANOUT_MAX} watches may subscribe to one push source and parameter set`);
      }
      const pending = this.#pendingByWatch().get(watchId) ?? 0;
      const fresh = !existing || version > existing.version;
      const base: WatchRun = fresh
        ? { ...initialConditionState(config.condition), health: 'ok', lastCheckedAt: null, lastAsOf: null, lastError: null }
        : JSON.parse(existing.run) as WatchRun;
      const plan = state === 'active' ? schedule(config, source, base.health, pending, now) : { next: null, health: base.health };
      const run: WatchRun = { ...base, health: plan.health };
      this.#ctx.storage.transactionSync(() => {
        const tally: Tally = { rowsWritten: 0 };
        this.#write(tally,
          `INSERT INTO watches (id, version, config, state, next_check_at, run) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET version = excluded.version, config = excluded.config, state = excluded.state, next_check_at = excluded.next_check_at, run = excluded.run`,
          watchId, version, configJson, state, plan.next, JSON.stringify(run));
        this.#writeMeta(tally, now, {});
      });
      await this.#reschedule(false);
      return json(runStatus(this.#row(watchId)!, pending));
    }

    /** `DELETE /v1/watches/:id`: removes the row and keeps its pending hits, which the Host still records and acks (D7). */
    async #delete(watchId: string): Promise<Response> {
      const now = deps.now();
      const removed = this.#ctx.storage.transactionSync((): boolean => {
        const tally: Tally = { rowsWritten: 0 };
        this.#write(tally, `DELETE FROM watches WHERE id = ?`, watchId);
        if (tally.rowsWritten === 0) return false;
        this.#writeMeta(tally, now, {});
        return true;
      });
      if (removed) await this.#reschedule(false);
      return new Response(null, { status: 204 });
    }

    // -- generation handoff (D5) -------------------------------------------------

    /**
     * `POST /v1/generation/seal { generation }`: from here on this hub starts
     * no check and so writes no hit; its alarm is deleted. The response waits
     * for an alarm already reading, whose hits are committed first, so the
     * `latestSeq` it reports is final. Idempotent. A request meaning another
     * generation changes nothing and gets this hub's state, which names the
     * generation that is actually deployed.
     */
    async #seal(request: Request, deployment: WatchDeployment): Promise<Response> {
      const generation = await readGeneration(request);
      if (generation === undefined) return routeError(400, 'bad_request', 'body must be { generation: positive integer }');
      if (generation === deployment.generation && this.#meta().sealed === 0) {
        const now = deps.now();
        this.#ctx.storage.transactionSync(() => this.#writeMeta({ rowsWritten: 0 }, now, { sealed: true }));
        await this.#ctx.storage.deleteAlarm();
      }
      if (generation === deployment.generation) await this.#alarmRun?.catch(() => undefined);
      return json(this.#generationState(deployment));
    }

    /**
     * `POST /v1/generation/resume { generation }`: a sealed hub checks again,
     * from the due times its watches kept; a past due time fires at once. The
     * Host calls this after restoring all watches into a new generation or
     * to recover a handoff whose deploy did not land. Idempotent; another
     * generation changes nothing, as for a seal.
     */
    async #resume(request: Request, deployment: WatchDeployment): Promise<Response> {
      const generation = await readGeneration(request);
      if (generation === undefined) return routeError(400, 'bad_request', 'body must be { generation: positive integer }');
      if (generation === deployment.generation) {
        if (this.#meta().sealed === 1) {
          const now = deps.now();
          this.#ctx.storage.transactionSync(() => this.#writeMeta({ rowsWritten: 0 }, now, { sealed: false }));
        }
        await this.#reschedule(false);
      }
      return json(this.#generationState(deployment));
    }

    #generationState(deployment: WatchDeployment): WatchGenerationState {
      const meta = this.#meta();
      return { generation: deployment.generation, sealed: meta.sealed === 1, latestSeq: meta.last_seq, pending: this.#pendingCount() };
    }

    // -- storage ---------------------------------------------------------------

    /**
     * Whether this instance serves the deployed generation (D5). The first
     * inbox or admin request claims the generation named by the Worker. A
     * vendor event leaves the unclaimed hub untouched, even if the upgrade
     * gate rejects it. After the switch the vars carry another generation
     * and the Worker routes to another hub; this one never checks again: its
     * next alarm deletes the alarm and closes the doorbells. It deletes its
     * watches only when it was sealed and its inbox is empty, which is the
     * condition the switch itself requires; otherwise everything stays, so no
     * unacknowledged hit is lost and redeploying this generation recovers it.
     */
    async #current(generation: number, claim = true): Promise<boolean> {
      const meta = this.#meta();
      if (meta.generation === generation) return true;
      if (meta.generation === 0) {
        if (claim) this.#sql.exec(`UPDATE meta SET generation = ?, sealed = ? WHERE id = 1`, generation, Number(isSealed(meta, generation))).toArray();
        return true;
      }
      if (meta.sealed === 1 && this.#pendingCount() === 0) {
        this.#ctx.storage.transactionSync(() => {
          this.#sql.exec(`DELETE FROM watches`).toArray();
          this.#sql.exec(`DELETE FROM push_dedupe`).toArray();
        });
      }
      await this.#ctx.storage.deleteAlarm();
      for (const socket of this.#ctx.getWebSockets()) {
        try { socket.close(1000, 'retired'); } catch { /* already closed */ }
      }
      return false;
    }

    #row(id: string): WatchRow | undefined {
      return this.#sql.exec<WatchRow>(`SELECT * FROM watches WHERE id = ?`, id).toArray()[0];
    }

    #meta(): MetaRow {
      return this.#sql.exec<MetaRow>(`SELECT * FROM meta WHERE id = 1`).toArray()[0]!;
    }

    #pendingCount(): number {
      return this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox`).toArray()[0]!.n;
    }

    /** Pending hits per watch id, including hits of removed watches. */
    #pendingByWatch(): Map<string, number> {
      const counts = new Map<string, number>();
      for (const r of this.#sql.exec<{ watch_id: string; n: number }>(`SELECT watch_id, COUNT(*) AS n FROM inbox GROUP BY watch_id`).toArray()) counts.set(r.watch_id, r.n);
      return counts;
    }

    #write(tally: Tally, query: string, ...bindings: SqlValue[]): void {
      const cursor = this.#sql.exec(query, ...bindings);
      cursor.toArray();
      tally.rowsWritten += cursor.rowsWritten;
    }

    /**
     * The mutation's one meta write: its row writes (this write included), the
     * given counters, `last_seq` and the seal. Counters restart on a new UTC
     * day, when Cloudflare's daily limits reset (D10).
     */
    #writeMeta(tally: Tally, now: number, add: { checks?: number; alarms?: number; lastSeq?: number; sealed?: boolean }): void {
      const meta = this.#meta();
      const day = utcDay(now);
      const same = meta.day === day;
      this.#write(tally, `UPDATE meta SET sealed = ?, day = ?, checks = ?, row_writes = ?, alarms = ?, last_seq = ? WHERE id = 1`,
        add.sealed === undefined ? meta.sealed : add.sealed ? 1 : 0,
        day,
        (same ? meta.checks : 0) + (add.checks ?? 0),
        (same ? meta.row_writes : 0) + tally.rowsWritten + 1,
        (same ? meta.alarms : 0) + (add.alarms ?? 0),
        add.lastSeq ?? meta.last_seq);
    }

    /**
     * Points the alarm at the earliest `next_check_at`, or deletes it: an idle
     * hub has no invocations at all (D4). Inside `alarm()` it always sets or
     * deletes, so a due time equal to the running alarm's is set again rather
     * than lost when the running alarm completes; a due time in the past fires
     * at once, which is how a batch past {@link WATCH_CHECKS_PER_ALARM} continues.
     * A sealed hub keeps no alarm; its rows keep their due times for a resume.
     */
    async #reschedule(inAlarm: boolean): Promise<void> {
      const at = this.#meta().sealed === 1
        ? null
        : this.#sql.exec<{ at: number | null }>(`SELECT MIN(next_check_at) AS at FROM watches WHERE next_check_at IS NOT NULL`).toArray()[0]?.at ?? null;
      const storage = this.#ctx.storage;
      if (inAlarm) {
        if (at === null) await storage.deleteAlarm();
        else await storage.setAlarm(at);
        return;
      }
      const current = await storage.getAlarm();
      if (at === null) { if (current !== null) await storage.deleteAlarm(); }
      else if (current !== at) await storage.setAlarm(at);
    }
  }

  return WatchHub;
}

/**
 * When an active watch checks next and its health (D4, D6): never while its
 * pending hits are at {@link WATCH_INBOX_PER_WATCH} (`inbox_full`); never once
 * its calendar has no further check (`calendar_expired`); otherwise at
 * `nextWatchCheck` after `now`, clearing a stop that no longer applies.
 */
function schedule(config: WatchConfig, source: WatchSourceBinding | undefined, health: WatchHealth, pending: number, now: number): { next: number | null; health: WatchHealth } {
  if (pending >= WATCH_INBOX_PER_WATCH) return { next: null, health: 'inbox_full' };
  // A stored source missing from the catalog cannot occur within one generation; it stops rather than guesses.
  if (!source) return { next: null, health: 'source_error' };
  if (source.descriptor.channel.mode === 'signed_vendor_push') return { next: null, health: 'ok' };
  const next = nextWatchCheck(config, source.descriptor, now);
  if (!('at' in next)) return { next: null, health: 'calendar_expired' };
  return { next: next.at, health: health === 'inbox_full' || health === 'calendar_expired' ? 'ok' : health };
}

/** The `{ generation }` body of a generation route, or undefined. */
async function readGeneration(request: Request): Promise<number | undefined> {
  const generation = exactRecord(await readJsonBody(request), ['generation'])?.generation;
  return Number.isSafeInteger(generation) && (generation as number) >= 1 ? generation as number : undefined;
}

function runStatus(row: WatchRow, pendingHits: number): WatchRunStatus {
  const run = JSON.parse(row.run) as WatchRun;
  return {
    watchId: row.id, version: row.version, state: row.state, health: run.health,
    lastCheckedAt: run.lastCheckedAt, nextCheckAt: row.next_check_at, lastValue: run.last,
    lastAsOf: run.lastAsOf, lastError: run.lastError, pendingHits,
  };
}
