import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Runs, Work } from '@byok-sdk/host';
import { type TenantId, runId } from '@byok-sdk/kernel';
import { JoinRefusedError } from '@byok-sdk/store';
import type { RuntimeId } from '@byok-sdk/wire';
import { BetaError, WINDOW_MS, agentScope, canonicalJson, freeze, hash, keySpec, taskArguments,
  type Caller, type KeyInfo, type KeySpec, type QuotaSnapshot, type Scope, type TaskArguments } from './model';
import { type Row, Rows, changeOf, checkOf, newestPlace } from './rows';

const KEYS = 'mcp.keys';
const USAGE = 'mcp.usage';
const READS = 'mcp.status-reads';
const TASKS = 'mcp.tasks';
const RECENT = 'mcp.recent-tasks';
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

interface KeyRow { readonly salt: string; readonly digest: string; readonly info: KeyInfo }
/**
 * What a key uses now. Every submit and every new routine of a key changes this row, so two of them at
 * the same time cannot both take the last free slot.
 */
export interface Usage {
  /** When the submits of the last hour came. */
  readonly submits: readonly number[];
  /** The runs that had not ended at the last submit. */
  readonly tasks: readonly string[];
  readonly routines: readonly string[];
}
const UNUSED: Usage = { submits: [], tasks: [], routines: [] };

/** Which key owns a run. The run itself has the instruction, the state and the result. */
interface TaskRow {
  readonly keyId: string;
  readonly argsHash: string;
  readonly deviceId: string;
  readonly runtime: RuntimeId;
  readonly createdAt: number;
}
export interface Task extends Omit<TaskRow, 'argsHash'> { readonly taskId: string }

function digest(tenant: string, keyId: string, salt: string, secret: string): Buffer {
  return createHash('sha256').update(canonicalJson(['byok-bot-key-v1', tenant, keyId, salt, secret])).digest();
}
/** The times in a window that ends now. Take the clock after the times are read, or a call that came meanwhile does not count. */
const within = (times: readonly number[], now: number, window: number) => times.filter(at => at > now - window && at <= now);
/** Seconds until the oldest of these times leaves its window. */
const retryAfter = (times: readonly number[], now: number, window: number) => Math.max(1, Math.ceil((Math.min(...times) + window - now) / 1000));
const taskOf = (taskId: string, { argsHash: _hash, ...row }: TaskRow): Task => freeze({ taskId, ...row });

/** The keys of the Bots, what each key may use, and which tasks it owns. */
export class BetaLedger {
  readonly rows: Rows;
  readonly #runs: Runs;
  readonly #now: () => number;
  readonly #callers = new WeakMap<Caller, string>();
  readonly #revocations = new Set<(keyId: string) => void>();

  constructor(host: { readonly tenant: TenantId; readonly runs: Runs }, options: { readonly now?: () => number } = {}) {
    this.#runs = host.runs;
    this.#now = options.now ?? Date.now;
    this.rows = new Rows(host.runs.store, host.tenant);
  }

  now(): number { return this.#now(); }

  // Keys. The token is shown once. The store has only a salted hash of its secret.

  async issueKey(value: KeySpec): Promise<{ token: string; key: KeyInfo }> {
    const keyId = `byok_bot_${randomBytes(16).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const salt = randomBytes(32).toString('hex');
    const info: KeyInfo = freeze({ ...keySpec(value), keyId, tenant: this.rows.tenant, createdAt: this.now() });
    const row: KeyRow = { salt, digest: digest(info.tenant, keyId, salt, secret).toString('hex'), info };
    await this.rows.write(async () => ({ result: undefined, rows: [changeOf({ area: KEYS, key: keyId, revision: null, value: row }, row)] }));
    return { token: `${keyId}.${secret}`, key: info };
  }
  async getKey(keyId: string): Promise<KeyInfo | undefined> { return (await this.#key(keyId))?.value.info; }
  #key(keyId: string): Promise<Row<KeyRow> | null> { return this.rows.read<KeyRow>(KEYS, keyId); }

  async authenticate(authorization: string | null): Promise<Caller> {
    const header = /^(\S+) +(\S+)$/.exec(authorization ?? '');
    const token = header?.[1]?.toLowerCase() === 'bearer' ? /^(byok_bot_[a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(header[2]!) : null;
    const entry = token ? (await this.#key(token[1]!))?.value : undefined;
    const candidate = digest(this.rows.tenant, token?.[1] ?? '', entry?.salt ?? '0'.repeat(64), token?.[2] ?? '');
    const matched = timingSafeEqual(candidate, entry ? Buffer.from(entry.digest, 'hex') : Buffer.alloc(32));
    if (!matched || !entry || entry.info.revokedAt !== undefined) throw new BetaError('unauthorized', 'Invalid byok bot key');
    const caller = freeze(entry.info);
    this.#callers.set(caller, caller.keyId); return caller;
  }
  /** The grants of the caller as they are now. Only the object that `authenticate` returned is a caller. */
  async authorize(caller: Caller, required?: Scope): Promise<KeyInfo> {
    const keyId = this.#callers.get(caller);
    const info = keyId === undefined ? undefined : await this.getKey(keyId);
    if (!info || info.revokedAt !== undefined) throw new BetaError('unauthorized', 'Invalid byok bot key');
    if (required && (!info.scopes.includes(required) || agentScope(required) && !info.agentRef)) {
      throw new BetaError('forbidden', 'Scope not granted');
    }
    return info;
  }
  /** For the commit that starts work of a key: it fails when the key is revoked, also in the last moment. */
  async liveKey(keyId: string): Promise<ReturnType<typeof checkOf>> {
    const row = await this.#key(keyId);
    if (!row || row.value.info.revokedAt !== undefined) throw new BetaError('unauthorized', 'Invalid byok bot key');
    return checkOf(row);
  }
  onRevocation(listener: (keyId: string) => void): () => void {
    this.#revocations.add(listener); return () => { this.#revocations.delete(listener); };
  }
  /** The key starts no new work. What a device already does for it goes on. */
  async revokeKey(keyId: string): Promise<boolean> {
    const changed = await this.rows.write(async () => {
      const row = await this.#key(keyId);
      if (!row || row.value.info.revokedAt !== undefined) return { result: false, rows: [] };
      return { result: true, rows: [changeOf(row, { ...row.value, info: { ...row.value.info, revokedAt: this.now() } })] };
    });
    if (changed) for (const listener of this.#revocations) {
      try { listener(keyId); } catch { /* The key is revoked in the store, so its next request is refused anyway. */ }
    }
    return changed;
  }

  // Quota.

  usage(keyId: string): Promise<Row<Usage>> { return this.rows.read(USAGE, keyId, UNUSED); }
  /** A slot is free when the run has ended. A cancelled run ends when its device says that it stopped. */
  async #openTasks(usage: Usage): Promise<string[]> {
    const runs = await Promise.all(usage.tasks.map(id => this.#runs.get(this.rows.tenant, runId(id))));
    return usage.tasks.filter((_id, index) => runs[index]?.ended === null);
  }
  async quota(caller: Caller): Promise<QuotaSnapshot> {
    const key = await this.authorize(caller);
    const { value: usage } = await this.usage(key.keyId);
    const { value: reads } = await this.rows.read<number[]>(READS, key.keyId, []);
    const runningTasks = (await this.#openTasks(usage)).length;
    const now = this.now();
    return { runningTasks, routines: usage.routines.length,
      remainingSubmits: Math.max(0, key.quota.submitsPerHour - within(usage.submits, now, HOUR_MS).length),
      remainingStatusReads: Math.max(0, key.quota.statusPerMinute - within(reads, now, MINUTE_MS).length) };
  }
  async consumeStatusRead(caller: Caller, taskId: string): Promise<void> {
    await this.requireTask(caller, taskId);
    await this.rows.write(async () => {
      const key = await this.authorize(caller);
      const row = await this.rows.read<number[]>(READS, key.keyId, []);
      const now = this.now();
      const reads = within(row.value, now, MINUTE_MS);
      if (reads.length >= key.quota.statusPerMinute) throw new BetaError('rate_limited', 'Status rate limit reached', retryAfter(reads, now, MINUTE_MS));
      return { result: undefined, rows: [changeOf(row, [...reads, now])] };
    });
  }

  // Tasks. The id of a run follows from the key and the request, so a repeated request finds its run.

  /** The task that an earlier call with the same request started. */
  async findTask(caller: Caller, input: TaskArguments): Promise<Task | undefined> {
    const key = await this.authorize(caller, 'tasks.dispatch');
    return this.#find(key.keyId, taskArguments(input));
  }
  async #find(keyId: string, args: TaskArguments): Promise<Task | undefined> {
    const { argsHash, requestId } = identity(args);
    if (requestId !== undefined) {
      const taskId = this.#taskId(keyId, requestId);
      const row = await this.rows.read<TaskRow>(TASKS, taskId);
      if (row && row.value.argsHash !== argsHash) throw new BetaError('idempotency_conflict', 'Request identity has different arguments');
      return row ? taskOf(taskId, row.value) : undefined;
    }
    const recent = await this.rows.read<string>(RECENT, `${keyId}.${argsHash}`);
    const row = recent && await this.rows.read<TaskRow>(TASKS, recent.value);
    return recent && row && within([row.value.createdAt], this.now(), WINDOW_MS).length > 0 ? taskOf(recent.value, row.value) : undefined;
  }
  #taskId(keyId: string, request: string): string { return hash(['byok-mcp-task-v1', this.rows.tenant, keyId, request]); }

  /**
   * Starts the work of a request, once. The run, its owner and the used quota are one commit: after a
   * crash there is all of it or nothing, and the caller just repeats the request.
   */
  async submitTask(caller: Caller, input: TaskArguments, deviceId: string, work: (taskId: string) => Work): Promise<{ task: Task; deduplicated: boolean }> {
    const args = taskArguments(input);
    const { argsHash, requestId } = identity(args);
    const key = await this.authorize(caller, 'tasks.dispatch');
    const earlier = await this.#find(key.keyId, args);
    if (earlier) return { task: earlier, deduplicated: true };
    const createdAt = this.now();
    if (!key.deviceIds.includes(deviceId) || !key.runtimes.includes(args.runtime)) throw new BetaError('forbidden', 'Device or runtime not granted');
    const taskId = this.#taskId(key.keyId, requestId ?? `auto:${argsHash}:${createdAt}`);
    const row: TaskRow = { keyId: key.keyId, argsHash, deviceId, runtime: args.runtime, createdAt };
    try {
      const applied = await this.#runs.apply(this.rows.tenant, { kind: 'submit', work: work(taskId) }, BigInt(createdAt), async () => {
        try {
          const owner = await this.liveKey(key.keyId);
          const usage = await this.usage(key.keyId);
          // Another call with the same arguments can have come first.
          if (await this.#find(key.keyId, args)) throw new BetaError('idempotency_conflict', 'The request is already admitted');
          const tasks = await this.#openTasks(usage.value);
          const now = this.now();
          const submits = within(usage.value.submits, now, HOUR_MS);
          if (tasks.length >= key.quota.runningTasks) throw new BetaError('quota_exceeded', 'Task slots are full', 1);
          if (submits.length >= key.quota.submitsPerHour) throw new BetaError('quota_exceeded', 'Hourly submit quota is full', retryAfter(submits, now, HOUR_MS));
          const recent = await this.rows.read<string>(RECENT, `${key.keyId}.${argsHash}`, taskId);
          return { checks: [owner], rows: [
            changeOf({ area: TASKS, key: taskId, revision: null, value: row }, row, { places: [newestPlace(key.keyId, createdAt)] }),
            changeOf(usage, { ...usage.value, tasks: [...tasks, taskId], submits: [...submits, now] }),
            ...(requestId === undefined ? [changeOf(recent, taskId)] : []),
          ] };
        } catch (error) {
          throw error instanceof BetaError ? new JoinRefusedError(error) : error;
        }
      });
      // The same run came first, and its row says when.
      return applied === 'replayed' ? { task: await this.requireTask(caller, taskId, 'tasks.dispatch'), deduplicated: true }
        : { task: taskOf(taskId, row), deduplicated: false };
    } catch (error) {
      const other = await this.#find(key.keyId, args);
      if (other) return { task: other, deduplicated: true };
      throw error instanceof JoinRefusedError ? error.refusal : error;
    }
  }
  async requireTask(caller: Caller, taskId: string, required: Scope = 'tasks.read'): Promise<Task> {
    const key = await this.authorize(caller, required);
    const row = await this.rows.read<TaskRow>(TASKS, taskId);
    if (row?.value.keyId !== key.keyId) throw new BetaError('not_found', 'Resource not found');
    return taskOf(taskId, row.value);
  }
  async listTasks(caller: Caller, query: { cursor?: string; limit: number }): Promise<{ tasks: Task[]; nextCursor?: string }> {
    const key = await this.authorize(caller, 'tasks.read');
    const { rows, ...rest } = await this.rows.newest<TaskRow>(TASKS, key.keyId, query);
    return { tasks: rows.map(row => taskOf(row.key, row.value)), ...rest };
  }
}

/** A `clientRequestId` names one request for ever. Without it, the same arguments are the same request for some minutes. */
function identity({ clientRequestId, ...payload }: TaskArguments): { argsHash: string; requestId?: string } {
  return { argsHash: hash(payload), ...(clientRequestId === undefined ? {} : { requestId: `explicit:${clientRequestId}` }) };
}
