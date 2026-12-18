import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CliConnectorId, CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import type { HostStore } from '../store/store.ts';
import type { CliResult, RunCli } from './cli.ts';
import type { Account, ConnectorCli } from './vendors.ts';

/**
 * Test-only prototype of the external-write recovery contract proposed in #3326. It is NOT production code:
 * the attempt ledger lives in its own SQLite file, the Host's `cli_artifact_saves` table stays the only
 * receipt store, and HostStore schema 19 is untouched. The isolation experiments in write-recovery.test.ts
 * drive it against the offline fake CLIs to show which failures can be recovered automatically and which
 * must stop at `pending_confirmation`.
 *
 * Contract, as tested:
 * - A logical operation is (Host, connector, account, container, artifact, format). Each attempt has its own id
 *   and a short marker derived from that id; a create puts the marker in the remote name.
 * - The intent row is committed before the vendor call. A row still `in_flight` when the ledger is reopened, or a
 *   call that timed out or failed after dispatch, becomes `unknown`; the only next step allowed is read-back.
 * - Read-back runs under the attempt's own account and lists the attempt's container. Exactly one complete entry
 *   carrying the marker settles the attempt. Zero hits, several hits, an incomplete commit, another signed-in
 *   account, a failed listing, or any unknown update move it to `pending_confirmation`. Nothing is claimed by title.
 * - While an attempt for the operation is unresolved, no new revision dispatches a write for it.
 * - Only the owner resolves `pending_confirmation`, by naming the current attempt id under a fresh authorization.
 */

export type WriteTrigger = 'manual' | 'bot' | 'routine';
export type AttemptState = 'in_flight' | 'unknown' | 'pending_confirmation' | 'settled' | 'abandoned';
export type AttemptKind = 'create' | 'update' | 'upload' | 'replace';
export type PendingReason =
  | 'zero_hits' | 'multiple_hits' | 'async_incomplete' | 'account_changed' | 'readback_failed' | 'update_unverifiable';

export interface WriteTarget {
  readonly host: string;
  readonly connector: CliConnectorId;
  readonly account: string;
  readonly container: string;
  readonly artifactId: string;
  readonly format: CliSaveParams['format'];
}

export interface Attempt {
  readonly attemptId: string;
  readonly target: WriteTarget;
  readonly rev: number;
  readonly kind: AttemptKind;
  readonly trigger: WriteTrigger;
  readonly marker: string;
  readonly remoteId: string | null;
  readonly state: AttemptState;
  readonly reason: PendingReason | null;
}

const UNRESOLVED: readonly AttemptState[] = ['in_flight', 'unknown', 'pending_confirmation'];

function targetKey(target: WriteTarget): string {
  return JSON.stringify([target.host, target.connector, target.account, target.container, target.artifactId, target.format]);
}

interface AttemptRow {
  attempt_id: string; target: string; rev: number; kind: AttemptKind; trigger: WriteTrigger; marker: string;
  remote_id: string | null; state: AttemptState; reason: PendingReason | null;
}

function attemptOf(row: AttemptRow): Attempt {
  const [host, connector, account, container, artifactId, format] = JSON.parse(row.target) as [
    string, CliConnectorId, string, string, string, CliSaveParams['format'],
  ];
  return {
    attemptId: row.attempt_id, target: { host, connector, account, container, artifactId, format }, rev: row.rev,
    kind: row.kind, trigger: row.trigger, marker: row.marker, remoteId: row.remote_id, state: row.state, reason: row.reason,
  };
}

/** The experiment's intent ledger: one SQLite file per test, separate from HostStore. */
export class AttemptLedger {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** Opens the ledger. `restart` turns every row left `in_flight` by an earlier process into `unknown`. */
  static open(file: string, options: { readonly restart: boolean }): AttemptLedger {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS experiment_write_attempts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL UNIQUE, target TEXT NOT NULL, rev INTEGER NOT NULL,
        kind TEXT NOT NULL, trigger TEXT NOT NULL, marker TEXT NOT NULL, remote_id TEXT, state TEXT NOT NULL, reason TEXT) STRICT;`);
    if (options.restart) db.prepare(`UPDATE experiment_write_attempts SET state = 'unknown' WHERE state = 'in_flight'`).run();
    return new AttemptLedger(db);
  }

  /**
   * Commits an intent row before dispatch. Returns the unresolved attempt instead when one exists for the
   * operation, so a later revision or a second writer never bypasses an unsettled write.
   */
  begin(input: Omit<Attempt, 'attemptId' | 'marker' | 'state' | 'reason'>): { readonly started: Attempt } | { readonly blocked: Attempt } {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const open = this.unresolved(input.target);
      if (open) {
        this.#db.exec('COMMIT');
        return { blocked: open };
      }
      const attemptId = randomUUID();
      const marker = createHash('sha256').update(attemptId).digest('hex').slice(0, 8);
      this.#db.prepare(`INSERT INTO experiment_write_attempts (attempt_id, target, rev, kind, trigger, marker, remote_id, state, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'in_flight', NULL)`)
        .run(attemptId, targetKey(input.target), input.rev, input.kind, input.trigger, marker, input.remoteId);
      this.#db.exec('COMMIT');
      return { started: this.get(attemptId)! };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  mark(attemptId: string, state: AttemptState, patch: { readonly remoteId?: string; readonly reason?: PendingReason } = {}): Attempt {
    this.#db.prepare(`UPDATE experiment_write_attempts SET state = ?, reason = ?, remote_id = COALESCE(?, remote_id) WHERE attempt_id = ?`)
      .run(state, patch.reason ?? null, patch.remoteId ?? null, attemptId);
    return this.get(attemptId)!;
  }

  get(attemptId: string): Attempt | undefined {
    const row = this.#db.prepare(`SELECT * FROM experiment_write_attempts WHERE attempt_id = ?`).get(attemptId) as AttemptRow | undefined;
    return row && attemptOf(row);
  }

  unresolved(target: WriteTarget): Attempt | undefined {
    const row = this.#db.prepare(`SELECT * FROM experiment_write_attempts WHERE target = ? AND state IN (${UNRESOLVED.map(() => '?').join(', ')})
      ORDER BY seq LIMIT 1`).get(targetKey(target), ...UNRESOLVED) as AttemptRow | undefined;
    return row && attemptOf(row);
  }

  all(): Attempt[] {
    return (this.#db.prepare(`SELECT * FROM experiment_write_attempts ORDER BY seq`).all() as unknown as AttemptRow[]).map(attemptOf);
  }

  close(): void {
    this.#db.close();
  }
}

export interface ListedEntry {
  readonly id: string;
  readonly name: string;
  readonly complete: boolean;
}

/** Container-scoped vendor calls the production adapters lack. Command shapes follow the 2026-12-14 research. */
export interface ContainerVendor {
  create(run: RunCli, account: Account, input: { readonly name: string; readonly content: string; readonly container: string }, cwd: string, signal: AbortSignal): Promise<{ readonly id: string; readonly url: string | null }>;
  upload(run: RunCli, account: Account, input: { readonly file: string; readonly name: string; readonly container: string }, cwd: string, signal: AbortSignal): Promise<{ readonly id: string; readonly url: string | null }>;
  list(run: RunCli, account: Account, container: string, signal: AbortSignal): Promise<ListedEntry[]>;
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {});

function parsed(result: CliResult): Json {
  if (!result.ok) throw new Error('Connector operation failed');
  try { return record(JSON.parse(result.stdout)); }
  catch { throw new Error('Connector response is not JSON'); }
}

function id(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new Error('Connector response is incomplete');
  return value;
}

const url = (value: unknown): string | null => (typeof value === 'string' && value.startsWith('https://') ? value : null);
const dwsTail = (account: Account) => ['--profile', id(account.profile), '--format', 'json'];

export const containerVendors: Readonly<Record<CliConnectorId, ContainerVendor>> = {
  // Unverified on a real tenant: user login is still blocked by policy 21001 (#3166).
  feishu: {
    async create(run, _account, input, cwd, signal) {
      const payload = parsed(await run(['docs', '+create', '--title', input.name, '--parent-token', input.container,
        '--as', 'user', '--doc-format', 'markdown', '--content', '-'], { signal, cwd, input: input.content }));
      if (payload.ok !== true) throw new Error('Feishu operation failed');
      const doc = record(record(payload.data).document);
      return { id: id(doc.document_id), url: url(doc.url) };
    },
    async upload(run, _account, input, cwd, signal) {
      const payload = parsed(await run(['drive', '+upload', '--as', 'user', '--file', input.file, '--name', input.name,
        '--folder-token', input.container], { signal, cwd }));
      if (payload.ok !== true) throw new Error('Feishu operation failed');
      const data = record(payload.data);
      return { id: id(data.file_token), url: url(data.url) };
    },
    async list(run, _account, container, signal) {
      const payload = parsed(await run(['api', 'GET', '/open-apis/drive/v1/files', '--as', 'user',
        '--params', JSON.stringify({ folder_token: container })], { signal }));
      if (payload.code !== 0) throw new Error('Feishu listing failed');
      const data = record(payload.data);
      if (data.has_more !== false || !Array.isArray(data.files)) throw new Error('Feishu listing is incomplete');
      return data.files.map(record).map(entry => ({ id: id(entry.token), name: String(entry.name ?? ''), complete: entry.status === undefined }));
    },
  },
  // Create, list, same-name rename and move-out ran on a real account on 2026-12-16 (#3166).
  dingtalk: {
    async create(run, account, input, cwd, signal) {
      const payload = parsed(await run(['doc', '+create', '--name', input.name, '--folder', input.container,
        '--doc-format', 'markdown', '--content', '-', ...dwsTail(account)], { signal, cwd, input: input.content }));
      if (payload.ok !== true || payload.complete !== true) throw new Error('DingTalk document write failed');
      const data = record(payload.data);
      return { id: id(data.nodeId), url: url(record(data.result).docUrl) };
    },
    async upload(run, account, input, cwd, signal) {
      const payload = parsed(await run(['drive', '+upload', '--file', input.file, '--file-name', input.name,
        '--folder', input.container, '--yes', ...dwsTail(account)], { signal, cwd }));
      if (payload.success !== true) throw new Error('DingTalk upload failed');
      return { id: id(payload.nodeId), url: url(record(payload.file).docUrl) };
    },
    async list(run, account, container, signal) {
      const payload = parsed(await run(['doc', '+list', '--folder', container, '--page-all', ...dwsTail(account)], { signal }));
      if (payload.success !== true || !Array.isArray(payload.nodes)) throw new Error('DingTalk listing failed');
      return payload.nodes.map(record).map(entry => ({ id: id(entry.nodeId), name: String(entry.name ?? ''), complete: entry.status === undefined }));
    },
  },
};

/** Thrown by a `beforeReceipt` seam to stand for the Host process dying: the ledger row stays `in_flight`. */
export class SimulatedCrash extends Error {}

/** How one trigger proves it may write now. Checked before dispatch and again when the owner confirms. */
export interface WriteAuthorization {
  readonly trigger: WriteTrigger;
  readonly allowed: () => boolean;
}

export type WriteOutcome =
  | { readonly state: 'settled'; readonly attemptId: string | null; readonly remoteId: string; readonly rev: number; readonly reused: boolean }
  | { readonly state: 'pending_confirmation'; readonly attemptId: string; readonly reason: PendingReason }
  | { readonly state: 'skipped'; readonly reason: 'not_connected' | 'not_authorized' | 'attempt_in_flight' };

export type OwnerDecision =
  /** The owner checked the remote object and names it as this attempt's result. */
  | { readonly kind: 'adopt'; readonly remoteId: string }
  /** The owner checked that the attempt left nothing to keep (or removed it); a later save may write again. */
  | { readonly kind: 'discard' };

export type ConfirmOutcome =
  | { readonly state: 'settled' | 'abandoned' }
  | { readonly state: 'rejected'; readonly reason: 'stale_attempt' | 'not_authorized' | 'account_changed' | 'not_found_in_container' };

export interface RecoveryWriterOptions {
  readonly connector: CliConnectorId;
  readonly host: string;
  readonly container: string;
  readonly run: RunCli;
  readonly vendor: ConnectorCli;
  readonly receipts: Pick<HostStore, 'cliArtifactSave' | 'putCliArtifactSave'>;
  readonly ledger: AttemptLedger;
  readonly scratchRoot: string;
  readonly timeoutMs?: number;
  readonly shutdown?: AbortSignal;
  /** Test seam: runs after the vendor reported success and before the receipt commit (a crash throws here). */
  readonly beforeReceipt?: (attempt: Attempt) => void;
}

/**
 * One prototype writer per connector. Calls are serialized like CliConnectorService's queue; a second writer
 * on the same ledger file sees the first writer's in-flight row and skips.
 */
export class RecoveryWriter {
  readonly #options: RecoveryWriterOptions;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: RecoveryWriterOptions) {
    this.#options = options;
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(operation);
    this.#queue = next.catch(() => {});
    return next;
  }

  #signal(): AbortSignal {
    const signals = [AbortSignal.timeout(this.#options.timeoutMs ?? 30_000)];
    if (this.#options.shutdown) signals.push(this.#options.shutdown);
    return AbortSignal.any(signals);
  }

  async #account(): Promise<Account | undefined> {
    const status = await this.#options.vendor.status(this.#options.run, AbortSignal.timeout(15_000));
    return status.state === 'connected' ? status.account : undefined;
  }

  #target(account: string, input: Pick<CliSaveParams, 'artifactId' | 'format'>): WriteTarget {
    return { host: this.#options.host, connector: this.#options.connector, account, container: this.#options.container, artifactId: input.artifactId, format: input.format };
  }

  #settle(attempt: Attempt, remoteId: string, url: string | null): WriteOutcome {
    const { connector, receipts } = this.#options;
    this.#options.beforeReceipt?.(attempt);
    receipts.putCliArtifactSave(connector, attempt.target.account, attempt.target, { id: remoteId, url, rev: attempt.rev });
    this.#options.ledger.mark(attempt.attemptId, 'settled', { remoteId });
    return { state: 'settled', attemptId: attempt.attemptId, remoteId, rev: attempt.rev, reused: false };
  }

  #pending(attempt: Attempt, reason: PendingReason): WriteOutcome {
    this.#options.ledger.mark(attempt.attemptId, 'pending_confirmation', { reason });
    return { state: 'pending_confirmation', attemptId: attempt.attemptId, reason };
  }

  /** Read-back for an `unknown` or `pending_confirmation` attempt. It never writes; it settles or stops at `pending_confirmation`. */
  async #readBack(attempt: Attempt, account: Account | undefined): Promise<WriteOutcome> {
    if (attempt.kind === 'update' || attempt.kind === 'replace') return this.#pending(attempt, 'update_unverifiable');
    if (!account || account.key !== attempt.target.account) return this.#pending(attempt, 'account_changed');
    let entries: ListedEntry[];
    try {
      entries = await containerVendors[this.#options.connector].list(this.#options.run, account, attempt.target.container, AbortSignal.timeout(15_000));
    } catch {
      return this.#pending(attempt, 'readback_failed');
    }
    const hits = entries.filter(entry => entry.name.includes(attempt.marker));
    if (hits.length === 0) return this.#pending(attempt, 'zero_hits');
    if (hits.length > 1) return this.#pending(attempt, 'multiple_hits');
    if (!hits[0]!.complete) return this.#pending(attempt, 'async_incomplete');
    return this.#settle(attempt, hits[0]!.id, null);
  }

  /** Startup recovery: read back every open attempt, including rows the ledger reopened as `unknown`. */
  recover(): Promise<WriteOutcome[]> {
    return this.#serial(async () => {
      const account = await this.#account();
      const outcomes: WriteOutcome[] = [];
      for (const attempt of this.#options.ledger.all()) {
        const open = attempt.state === 'unknown' || attempt.state === 'pending_confirmation';
        if (attempt.target.connector === this.#options.connector && open) outcomes.push(await this.#readBack(attempt, account));
      }
      return outcomes;
    });
  }

  save(input: CliSaveParams, auth: WriteAuthorization): Promise<WriteOutcome> {
    return this.#serial(async () => {
      const { ledger, connector, receipts, vendor, run } = this.#options;
      const account = await this.#account();
      if (!account) return { state: 'skipped', reason: 'not_connected' };
      if (!auth.allowed()) return { state: 'skipped', reason: 'not_authorized' };
      const target = this.#target(account.key, input);

      const open = ledger.unresolved(target);
      if (open) {
        if (open.state === 'in_flight') return { state: 'skipped', reason: 'attempt_in_flight' };
        // Read-back is read-only, so it is repeated on every trigger: a result that became visible late settles here.
        const resolved = await this.#readBack(open, account);
        if (resolved.state !== 'settled') return resolved;
        if (resolved.rev >= input.rev) return { ...resolved, reused: true };
      }

      const receipt = receipts.cliArtifactSave(connector, account.key, input);
      if (receipt && receipt.rev >= input.rev) {
        return { state: 'settled', attemptId: null, remoteId: receipt.id, rev: receipt.rev, reused: true };
      }
      if (!auth.allowed()) return { state: 'skipped', reason: 'not_authorized' };

      const document = input.format === 'markdown';
      const begun = ledger.begin({
        target, rev: input.rev, trigger: auth.trigger, remoteId: receipt?.id ?? null,
        kind: receipt ? (document ? 'update' : 'replace') : (document ? 'create' : 'upload'),
      });
      if ('blocked' in begun) return { state: 'skipped', reason: 'attempt_in_flight' };
      const attempt = begun.started;

      await mkdir(this.#options.scratchRoot, { recursive: true, mode: 0o700 });
      const cwd = await mkdtemp(path.join(this.#options.scratchRoot, 'attempt-'));
      try {
        const signal = this.#signal();
        let remote: { readonly id: string; readonly url: string | null };
        const name = `${input.title} · ${attempt.marker}`;
        if (document && receipt) remote = await vendor.document(run, account, input, receipt, cwd, signal);
        else if (document) remote = await containerVendors[connector].create(run, account, { name, content: input.content, container: target.container }, cwd, signal);
        else {
          const file = `artifact.${input.format}`;
          await writeFile(path.join(cwd, file), input.content, { encoding: input.format === 'pdf' ? 'base64' : 'utf8', mode: 0o600 });
          remote = receipt
            ? await vendor.upload(run, account, file, `${input.title}.${input.format}`, receipt, cwd, signal)
            : await containerVendors[connector].upload(run, account, { file, name: `${name}.${input.format}`, container: target.container }, cwd, signal);
        }
        return this.#settle(attempt, remote.id, remote.url);
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        // Dispatched and no receipt: the remote effect is unknown. Only read-back may follow, never a rewrite.
        ledger.mark(attempt.attemptId, 'unknown');
        return await this.#readBack(ledger.get(attempt.attemptId)!, await this.#account().catch(() => undefined));
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });
  }

  /** The owner resolves the current attempt. A decision naming any other attempt is stale and changes nothing. */
  confirm(attemptId: string, decision: OwnerDecision, auth: WriteAuthorization): Promise<ConfirmOutcome> {
    return this.#serial(async () => {
      const { ledger, connector } = this.#options;
      const attempt = ledger.get(attemptId);
      if (!attempt || attempt.state !== 'pending_confirmation' || ledger.unresolved(attempt.target)?.attemptId !== attemptId) {
        return { state: 'rejected', reason: 'stale_attempt' };
      }
      if (!auth.allowed()) return { state: 'rejected', reason: 'not_authorized' };
      const account = await this.#account();
      if (!account || account.key !== attempt.target.account) return { state: 'rejected', reason: 'account_changed' };
      if (decision.kind === 'discard') {
        ledger.mark(attemptId, 'abandoned');
        return { state: 'abandoned' };
      }
      const known = attempt.remoteId === decision.remoteId
        || (await containerVendors[connector].list(this.#options.run, account, attempt.target.container, AbortSignal.timeout(15_000)))
          .some(entry => entry.id === decision.remoteId && entry.complete);
      if (!known) return { state: 'rejected', reason: 'not_found_in_container' };
      this.#settle(attempt, decision.remoteId, null);
      return { state: 'settled' };
    });
  }
}
