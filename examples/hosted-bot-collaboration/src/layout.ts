import type { CollaborationState } from '@byok-sdk/bot-collaboration/host-kit';

// How H stores one `CollaborationState` (#793 D2a). Each map entry is one `entity` row and each list
// element is one `entry` row, keyed by stable identity. The `frame` is the state with each map emptied and
// each list cleared: it keeps the scalars, the key order and which optional fields exist, and it does not
// grow with history. Bodies are `JSON.stringify` text, so the stored bytes keep their key order.

/** Each keyed map of the state and its entity kind. */
export const MAPS = [
  ['thread', ['threads']], ['thread_view', ['threadViews']], ['reaction', ['reactions']], ['thread_cleanup', ['threadCleanups']], ['turn', ['turns']], ['budget', ['budgets']],
  ['mailbox_report', ['mailbox', 'reports']], ['reply', ['replies']], ['schema', ['schemas']], ['question', ['questions']], ['card', ['cards']],
  ['input', ['inputs']], ['input_batch', ['inputBatches']],
  ['bot', ['team', 'bots']],
  ['would_do', ['wouldDo']], ['inbound', ['channel', 'inbounds']], ['push_route', ['channel', 'pushRoutes']], ['delivery', ['channel', 'deliveries']],
] as const satisfies ReadonlyArray<readonly [string, readonly string[]]>;
/** Each list of the state and its entry kind. */
export const LISTS = [
  ['audit', ['audit']], ['rejected', ['rejected']], ['note', ['team', 'notes']], ['home_operation', ['team', 'homeOperations']],
] as const satisfies ReadonlyArray<readonly [string, readonly string[]]>;
export type EntityKind = typeof MAPS[number][0];
export type EntryKind = typeof LISTS[number][0];
/** The frame holds no history. A larger frame means a state field that this layout does not map. */
export const FRAME_MAX_BYTES = 4096;

/** A stored id is its JSON text: one form for any JavaScript string, also a lone surrogate or a NUL. */
export const storedKey = (id: string): string => JSON.stringify(id);
export const idOf = (key: string): string => {
  const id: unknown = JSON.parse(key);
  if (typeof id !== 'string') throw new Error('Invalid stored key');
  return id;
};

/** `root` is the #798 retention root of the record, when the record has one. */
export interface StoredCommand { evidence: string; result: string; root?: string }
const COMMAND_FIELDS = new Set(['evidence', 'result', 'root']);
/** The rows of one state. Each map keeps the iteration order of the state. */
export interface Split {
  frame: string;
  /** One scope row for the dream marks and open occurrences; they grow with the Bot count. */
  dreams?: string;
  /** One scope row for provider configuration, quota reads and exhaustion marks (ADR-064). */
  providers?: string;
  entities: Map<EntityKind, Map<string, string>>;
  entries: Map<EntryKind, string[]>;
  commands: Map<string, StoredCommand>;
}
type Container = Record<string, unknown>;
const own = (value: Container, name: string): unknown => Object.hasOwn(value, name) ? value[name] : undefined;
function parent(root: Container, path: readonly string[]): Container | undefined {
  let at: unknown = root;
  for (const name of path.slice(0, -1)) at = at && typeof at === 'object' ? own(at as Container, name) : undefined;
  return at && typeof at === 'object' ? at as Container : undefined;
}
const plain = (value: unknown): value is Container => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Splits a state into rows. It does not change `state`. */
export function split(state: CollaborationState): Split {
  const root = JSON.parse(JSON.stringify(state)) as Container;
  const out: Split = { frame: '', entities: new Map(), entries: new Map(), commands: new Map() };
  const list = (kind: EntryKind, values: unknown) => {
    if (!Array.isArray(values)) throw new Error(`Invalid ${kind} list`);
    out.entries.set(kind, values.map(value => JSON.stringify(value)));
  };
  for (const [kind, path] of MAPS) {
    const at = parent(root, path), name = path.at(-1)!, map = at && own(at, name);
    if (map === undefined) continue;
    if (!plain(map)) throw new Error(`Invalid ${kind} map`);
    const rows = new Map<string, string>();
    for (const [id, value] of Object.entries(map)) {
      rows.set(storedKey(id), JSON.stringify(value));
    }
    out.entities.set(kind, rows);
    at![name] = {};
  }
  for (const [kind, path] of LISTS) {
    const at = parent(root, path), name = path.at(-1)!;
    if (!at || own(at, name) === undefined) continue;
    list(kind, at[name]);
    at[name] = [];
  }
  const commands = own(root, 'commands');
  if (commands !== undefined) {
    if (!plain(commands)) throw new Error('Invalid command records');
    for (const [id, record] of Object.entries(commands)) {
      if (!plain(record) || typeof record.evidence !== 'string' || !plain(record.result)
        || (record.root !== undefined && typeof record.root !== 'string') || Object.keys(record).some(name => !COMMAND_FIELDS.has(name))) {
        throw new Error('Invalid command record');
      }
      out.commands.set(storedKey(id), { evidence: record.evidence, result: JSON.stringify(record.result), ...(record.root === undefined ? {} : { root: record.root }) });
    }
    root.commands = {};
  }
  if (root.dreams !== undefined) {
    out.dreams = JSON.stringify(root.dreams);
    root.dreams = {};
  }
  if (root.providers !== undefined) {
    out.providers = JSON.stringify(root.providers);
    root.providers = {};
  }
  out.frame = JSON.stringify(root);
  if (Buffer.byteLength(out.frame) > FRAME_MAX_BYTES) throw new Error('Collaboration frame is too large: a state field has no row layout');
  return out;
}

const define = (target: Container, id: string, value: unknown) =>
  Object.defineProperty(target, id, { value, enumerable: true, writable: true, configurable: true });
/** Builds a state from its rows. Rows of each kind arrive in insertion order. */
export function assemble(rows: Split): CollaborationState {
  const root = JSON.parse(rows.frame) as Container;
  if (Object.hasOwn(root, 'dreams') !== (rows.dreams !== undefined)) throw new Error('Stored dream row and frame disagree');
  if (rows.dreams !== undefined) root.dreams = JSON.parse(rows.dreams);
  if (Object.hasOwn(root, 'providers') !== (rows.providers !== undefined)) throw new Error('Stored provider row and frame disagree');
  if (rows.providers !== undefined) root.providers = JSON.parse(rows.providers);
  for (const [kind, path] of MAPS) {
    const entities = rows.entities.get(kind);
    if (!entities?.size) continue;
    const map = parent(root, path) && own(parent(root, path)!, path.at(-1)!);
    if (!plain(map)) throw new Error(`Stored ${kind} rows have no map in the frame`);
    for (const [key, body] of entities) define(map, idOf(key), JSON.parse(body));
  }
  for (const [kind, bodies] of rows.entries) {
    const path = LISTS.find(([name]) => name === kind)![1];
    const target = parent(root, path) && own(parent(root, path)!, path.at(-1)!);
    if (!Array.isArray(target) || target.length) throw new Error(`Stored ${kind} rows have no list in the frame`);
    for (const body of bodies) target.push(JSON.parse(body));
  }
  if (rows.commands.size) {
    const commands = own(root, 'commands');
    if (!plain(commands)) throw new Error('Stored command records have no map in the frame');
    for (const [key, { evidence, result, root: owner }] of rows.commands) {
      define(commands, idOf(key), { evidence, result: JSON.parse(result), ...(owner === undefined ? {} : { root: owner }) });
    }
  }
  return root as unknown as CollaborationState;
}
