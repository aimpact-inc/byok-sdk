import type { PoolClient } from 'pg';
import { type Json, occurrenceOfIntentKey, time } from '@byok-sdk/host';
import type { LedgerDumpTombstone } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import {
  type CollaborationState,
  type RetentionInput,
  type RetentionLimits,
  RetentionRefused,
  type RetentionResult,
  type RetentionStore,
  promoteStaged,
  queueDelivery,
  retainRoots,
  withholdTaskStaged,
} from '@byok-sdk/bot-collaboration';
import {
  type AdmittedIds,
  type Command,
  type CommandPorts,
  type CommitRequest,
  type CommitResult,
  type RetiredNamespace,
  type Turn,
  refuseRetired,
  retiredIdentity,
} from '@byok-sdk/bot-collaboration/rules';
import { type CommandRecord, commitCommand } from '@byok-sdk/bot-collaboration/rules';
import { commandIntentFacts, intentConclusions, liveIntentKey } from './intents';
import { storedKey } from './layout';
import { loadSlice } from './routines';

type AcceptedReply = CollaborationState['replies'][string];

// The K4 application row limits (K4 ledger.ts:52-58), checked on the raw values.
const NAMESPACE_MAX = 128, ID_MAX = 1024;
function checkRow(namespace: string, id?: string): void {
  if (typeof namespace !== 'string' || !namespace || namespace.length > NAMESPACE_MAX) throw new Error('Invalid application row namespace');
  if (id !== undefined && (typeof id !== 'string' || !id || id.length > ID_MAX)) throw new Error('Invalid application row id');
}

/** One archived row of a scope: an expired row stays until a retention call removes it. */
export async function archivedRow(client: PoolClient, scopeKey: string, namespace: string, id: string): Promise<Json | undefined> {
  const found = await client.query<{ body: Json }>('SELECT body FROM archived_row WHERE scope = $1 AND namespace = $2 AND id = $3',
    [scopeKey, namespace, storedKey(id)]);
  return found.rows[0]?.body;
}
/** The accepted reply of a task: in the state, or archived with its Turn (K8 retention moves it with no expiry). */
export async function acceptedReply(client: PoolClient, scopeKey: string, state: CollaborationState, taskId: string): Promise<AcceptedReply | undefined> {
  return Object.hasOwn(state.replies, taskId) ? state.replies[taskId] : await archivedRow(client, scopeKey, 'replies', taskId) as AcceptedReply | undefined;
}

/** A kind of K4 `host_retired_identity`, `row` included. */
type TombstoneKind = LedgerDumpTombstone['kind'];
/**
 * The tombstones of `kind` among `hashes`. The expiry is not read, as K4's admission readers do not read it (`ledger.ts`
 * isRetired and the transaction guard). K4 `compact` does read it, and deletes expired tombstones; only K4's routine
 * kinds expire (an occurrence intent, a slot, an applied outcome), and H compacts no routine intent and no occurrence.
 * So H deletes no tombstone, and one it imported with an expiry stays as it is and moves on with that expiry (#975).
 */
async function retiredHashes(client: PoolClient, scopeKey: string, kind: TombstoneKind, hashes: string[]): Promise<Set<string>> {
  if (!hashes.length) return new Set();
  const found = await client.query<{ identity: string }>(
    'SELECT identity FROM retired_identity WHERE scope = $1 AND kind = $2 AND identity = ANY($3::text[])', [scopeKey, kind, hashes]);
  return new Set(found.rows.map(row => row.identity));
}
/** Loads the tombstones of `ids` and returns a lookup. A query outside `ids` throws. */
async function tombstones(client: PoolClient, scopeKey: string, ids: Array<[RetiredNamespace | 'root', string]>) {
  const asked = new Set(ids.map(([namespace, id]) => hash([namespace, id])));
  const retired = await retiredHashes(client, scopeKey, 'row', [...asked]);
  return (namespace: string, id: string): boolean => {
    checkRow(namespace, id);
    const identity = hash([namespace, id]);
    if (!asked.has(identity)) throw new Error('A tombstone was read that the store did not load');
    return retired.has(identity);
  };
}
const identities = (id: string): Array<[RetiredNamespace, string]> =>
  [['turn', id], ['input', id]];

/** The intent tombstone of a Turn id (#793 S8): compaction removed its intent row for good. K4's intent id, `hash(key)`. */
export const intentIdentity = (turnId: string): string => hash(turnId);
/** The Turn ids among `turnIds` whose intent compaction retired (#793 S8). */
export async function retiredIntents(client: PoolClient, scopeKey: string, turnIds: readonly string[]): Promise<Set<string>> {
  const retired = await retiredHashes(client, scopeKey, 'intent', turnIds.map(intentIdentity));
  return new Set(turnIds.filter(id => retired.has(intentIdentity(id))));
}
/** Writes permanent tombstones of `kind`. A tombstone already there becomes permanent. */
export async function retire(client: PoolClient, scopeKey: string, kind: TombstoneKind, identities: Iterable<string>): Promise<void> {
  for (const identity of identities) {
    await client.query(`INSERT INTO retired_identity (scope, kind, identity, expires_at) VALUES ($1, $2, $3, NULL)
      ON CONFLICT (scope, kind, identity) DO UPDATE SET expires_at = NULL`, [scopeKey, kind, identity]);
  }
}

/** The Turn ids among `turnIds` that retention retired (#798). */
export async function retiredTurns(client: PoolClient, scopeKey: string, turnIds: readonly string[]): Promise<Set<string>> {
  const isRetired = await tombstones(client, scopeKey, turnIds.flatMap(identities));
  return new Set(turnIds.filter(id => retiredIdentity(id, isRetired)));
}

/**
 * One command through the commit contract in the store's transaction (#798): a record that
 * retention moved still answers a replay, and an id that retention retired is refused at admission. A throw rolls back.
 */
export async function commitStored(client: PoolClient, scope: string, state: CollaborationState, request: CommitRequest<Command>,
  ports: Omit<CommandPorts, 'intents' | 'deliver' | 'promote' | 'withholdStaged'>,
  channel: boolean, threadLink?: (threadId: string) => string): Promise<CommitResult> {
  const command = request.command;
  // The channel outbox port of a K4 callback (K8 host.ts `deliverPort`). The delivery rules read the intent
  // conclusions committed before this command, so the view is read here, before any write of this transaction (#793 D2b-out-2).
  const taskId = command.kind === 'message' ? command.message.taskId : command.kind === 'outcome' ? command.taskId : undefined;
  const conclusions = channel && taskId !== undefined
    ? await intentConclusions(client, scope, Object.keys(state.turns).map(id => liveIntentKey(state.turns, id)))
    : undefined;
  const deliver = conclusions && taskId !== undefined
    ? {
      deliver: (turn: Turn, key: string, text: string, staged: boolean) => queueDelivery(conclusions, state, turn, taskId, key, text, ports.now(), staged, threadLink)?.id,
      promote: (id: string) => promoteStaged(state, id),
      withholdStaged: (id: string) => withholdTaskStaged(state, id),
    } : {};
  // The intent facts come from the intent rows in this transaction, never from the caller (#793 D2f-4).
  const intents = await commandIntentFacts(client, scope, state.turns);
  return commitInStore(client, scope, state, request, true,
    { ...ports, ...deliver, intents });
}
/**
 * H's command store for one command (#798): the moved record of the command id is loaded before the commit, and the
 * tombstones of the ids that `decide` added are loaded after it, in the same transaction. A throw rolls back.
 */
export async function commitInStore(client: PoolClient, scope: string, state: CollaborationState, request: CommitRequest<Command>,
  recordCallbacks: boolean, ports: CommandPorts): Promise<CommitResult> {
  const scopeKey = storedKey(scope);
  const archived = typeof request.commandId === 'string' && request.commandId
    ? await archivedRow(client, scopeKey, 'commands', request.commandId) as CommandRecord | undefined : undefined;
  let admitted: AdmittedIds | undefined;
  const result = commitCommand(state, request, { scope, recordCallbacks,
    // A keyed command that is not in the state checks its row id here, and an over-limit id throws.
    archived: (id: string) => { checkRow('commands', id); return id === request.commandId ? archived : undefined; },
    admitted: ids => { admitted = ids; } }, ports);
  if (admitted) {
    const ids = admitted as AdmittedIds;
    const isRetired = await tombstones(client, scopeKey, [...ids.turn, ...ids.input].flatMap(identities));
    refuseRetired(ids, isRetired);
  }
  return result;
}

/**
 * K8 `retainRoots` in the store's transaction, under the scope lock (#793 D2g). The rule is synchronous, so the store loads
 * what it reads first (the command expiry, the root tombstones it can ask for, the intent rows) and writes its rows after
 * it returns. A moved command record leaves the `command` table in the same transaction. A throw writes nothing.
 */
export async function decideRetention(client: PoolClient, scopeKey: string, state: CollaborationState, input: RetentionInput,
  limits: RetentionLimits): Promise<RetentionResult> {
  const now = time(input.now);
  const expired = (await client.query(`DELETE FROM archived_row WHERE scope = $1 AND namespace = 'commands' AND expires_at <= $2`,
    [scopeKey, now])).rowCount ?? 0;
  const roots = [...(Array.isArray(input.acknowledgedRoots) ? input.acknowledgedRoots : []),
    ...Object.values(state.commands ?? {}).flatMap(record => record.root === undefined ? [] : [record.root])]
    .filter((root): root is string => typeof root === 'string' && !!root && root.length <= ID_MAX);
  const loaded = await tombstones(client, scopeKey, roots.map(root => ['root', root]));
  const intentKey = (id: string) => storedKey(liveIntentKey(state.turns, id));
  const intents = new Set((await client.query<{ key: string }>('SELECT key FROM intent WHERE scope = $1 AND key = ANY($2::text[])',
    [scopeKey, Object.keys(state.turns).map(intentKey)])).rows.map(row => row.key));
  // The occurrences that are not concluded: K8 refuses a routine root while its occurrence is open (#793 D2f).
  const openOccurrences = new Set(Object.keys((await loadSlice(client, scopeKey)).state.occurrences));
  const puts = new Map<string, { namespace: string; id: string; value: Json; expiresAt: number | null }>(), retired = new Set<string>();
  const store: RetentionStore = {
    put(namespace, id, value, expiresAt) {
      checkRow(namespace, id);
      puts.set(JSON.stringify([namespace, id]), { namespace, id, value, expiresAt: expiresAt === undefined ? null : time(expiresAt) });
    },
    expire(namespace) {
      if (namespace !== 'commands') throw new Error('H expires only command records');
      return expired;
    },
    retire(namespace, id) { checkRow(namespace, id); retired.add(hash([namespace, id])); },
    isRetired(namespace, id) { checkRow(namespace, id); return retired.has(hash([namespace, id])) || loaded(namespace, id); },
  };
  // The root of each Turn before K8 moves it, for a refusal of the delivery outbox check below.
  const rootOf = new Map(Object.values(state.turns).map(turn => [turn.id, turn.root]));
  const result = retainRoots(state, input, limits, {
    hasIntent: turnId => intents.has(intentKey(turnId)),
    occurrenceOpen: turnId => { const key = occurrenceOfIntentKey(turnId); return key !== undefined && openOccurrences.has(key); },
  }, store);
  // The reply of a concluded Host intent (#1362) leaves the state as a Turn's reply does: archived with no expiry, where the
  // replay check and the switch export receipt check read it. Compaction may have removed the concluded row first: then its
  // intent tombstone, with no Turn of that id, marks it.
  const owners = [...new Set(Object.values(state.replies).map(reply => reply.turnId))].filter(turnId => !Object.hasOwn(state.turns, turnId));
  const concluded = new Set((await client.query<{ key: string }>(`SELECT key FROM intent WHERE scope = $1 AND key = ANY($2::text[])
    AND handler IS NOT NULL AND conclusion IS NOT NULL`, [scopeKey, owners.map(storedKey)])).rows.map(row => JSON.parse(row.key) as string));
  for (const turnId of await retiredIntents(client, scopeKey, owners)) concluded.add(turnId);
  for (const [taskId, reply] of Object.entries(state.replies)) {
    if (!concluded.has(reply.turnId)) continue;
    store.put('replies', taskId, reply as unknown as Json);
    delete state.replies[taskId];
  }
  for (const row of puts.values()) {
    const body = JSON.stringify(row.value);
    if (typeof body !== 'string') throw new Error('An application row must be JSON');
    await client.query(`INSERT INTO archived_row (scope, namespace, id, body, expires_at) VALUES ($1, $2, $3, $4::json, $5)
      ON CONFLICT (scope, namespace, id) DO UPDATE SET body = excluded.body, expires_at = excluded.expires_at`,
    [scopeKey, row.namespace, storedKey(row.id), body, row.expiresAt]);
    // A delivery leaves the state only after the sender settled its outbox row (#793 D2b-out E7). K8 already refuses an
    // unsettled delivery entity; this keeps the index from losing a row that the sender still needs.
    if (row.namespace === 'deliveries' && (await client.query(`SELECT 1 FROM outbox WHERE scope = $1 AND key = $2 AND kind = 'delivery'
      AND settled_at IS NULL`, [scopeKey, storedKey(row.id)])).rowCount) {
      const turnId = (row.value as { turnId: string }).turnId;
      throw new RetentionRefused('protected_root', rootOf.get(turnId) ?? turnId, 'A delivery outbox row of the root is not settled');
    }
    if (row.namespace === 'commands') await client.query('DELETE FROM command WHERE scope = $1 AND key = $2', [scopeKey, storedKey(row.id)]);
  }
  await retire(client, scopeKey, 'row', retired);
  return result;
}
