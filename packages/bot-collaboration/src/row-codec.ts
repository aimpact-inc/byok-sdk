import type { ApplicationRowCodec, ApplicationRowEntry, Json } from '@byok-sdk/server/execution-core';

const K8_AREA_PREFIX = 'k8.';
const AREA_META = 'k8.meta';
const FRAME_MAX_BYTES = 8192;

const K8_MAPS = [
  ['k8.bot', ['team', 'bots']],
  ['k8.thread', ['threads']],
  ['k8.thread_view', ['threadViews']],
  ['k8.reaction', ['reactions']],
  ['k8.thread_cleanup', ['threadCleanups']],
  ['k8.turn', ['turns']],
  ['k8.budget', ['budgets']],
  ['k8.report', ['mailbox', 'reports']],
  ['k8.reply', ['replies']],
  ['k8.schema', ['schemas']],
  ['k8.question', ['questions']],
  ['k8.card', ['cards']],
  ['k8.rule', ['standingRules']],
  ['k8.input', ['inputs']],
  ['k8.batch', ['inputBatches']],
  ['k8.would_do', ['wouldDo']],
  ['k8.pending_card', ['pendingCards']],
  ['k8.inbound', ['channel', 'inbounds']],
  ['k8.push_route', ['channel', 'pushRoutes']],
  ['k8.delivery', ['channel', 'deliveries']],
  ['k8.command', ['commands']],
  ['k8.host_intent', ['hostIntents']],
  ['k8.topology', ['topology']],
] as const satisfies ReadonlyArray<readonly [string, readonly string[]]>;

const K8_LISTS = [
  ['k8.audit', ['audit']],
  ['k8.rejected', ['rejected']],
  ['k8.note', ['team', 'notes']],
  ['k8.home_op', ['team', 'homeOperations']],
] as const satisfies ReadonlyArray<readonly [string, readonly string[]]>;

type Container = Record<string, unknown>;
const own = (value: Container, name: string): unknown => (Object.hasOwn(value, name) ? value[name] : undefined);
const plain = (value: unknown): value is Container => value !== null && typeof value === 'object' && !Array.isArray(value);
const define = (target: Container, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

function parentOf(root: Container, path: readonly string[]): Container | undefined {
  let at: unknown = root;
  for (const name of path.slice(0, -1)) {
    at = plain(at) ? own(at, name) : undefined;
  }
  return plain(at) ? at : undefined;
}

/**
 * Row-based codec for K8 `CollaborationState` inside `HostLedger` (`extension_rows` + `extension_places`).
 * Stores every entity map entry and list element as its own row under `k8.*`, eliminating whole-state JSON blobs
 * while preserving exact JS property insertion order via `ord` places.
 */
export const botCollaborationRowCodec: ApplicationRowCodec = Object.freeze({
  areaPrefix: K8_AREA_PREFIX,

  read(areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>): Record<string, Json> {
    const metaRows = areas.get(AREA_META);
    if (!metaRows || metaRows.length === 0) return {};
    const metaByKey = new Map(metaRows.map(entry => [entry.key, entry.body]));
    const frameBody = metaByKey.get('frame');
    if (frameBody === undefined) throw new Error('Missing K8 collaboration frame row');
    const root = JSON.parse(frameBody) as Container;
    if (!plain(root)) throw new Error('Invalid K8 collaboration frame');

    const dreamsBody = metaByKey.get('dreams');
    if (Object.hasOwn(root, 'dreams') !== (dreamsBody !== undefined)) {
      throw new Error('Stored K8 dreams row and frame disagree');
    }
    if (dreamsBody !== undefined) root.dreams = JSON.parse(dreamsBody);

    const providersBody = metaByKey.get('providers');
    if (Object.hasOwn(root, 'providers') !== (providersBody !== undefined)) {
      throw new Error('Stored K8 providers row and frame disagree');
    }
    if (providersBody !== undefined) root.providers = JSON.parse(providersBody);

    const switchExportBody = metaByKey.get('switchExport');
    if (Object.hasOwn(root, 'switchExport') !== (switchExportBody !== undefined)) {
      throw new Error('Stored K8 switchExport row and frame disagree');
    }
    if (switchExportBody !== undefined) root.switchExport = JSON.parse(switchExportBody);

    const switchImportBody = metaByKey.get('switchImport');
    if (Object.hasOwn(root, 'switchImport') !== (switchImportBody !== undefined)) {
      throw new Error('Stored K8 switchImport row and frame disagree');
    }
    if (switchImportBody !== undefined) root.switchImport = JSON.parse(switchImportBody);

    for (const [area, path] of K8_MAPS) {
      const entries = areas.get(area);
      if (!entries || entries.length === 0) continue;
      const parent = parentOf(root, path);
      const map = parent && own(parent, path.at(-1)!);
      if (!plain(map)) throw new Error(`Stored ${area} rows have no map in the K8 frame`);
      for (const entry of entries) define(map, entry.key, JSON.parse(entry.body));
    }

    for (const [area, path] of K8_LISTS) {
      const entries = areas.get(area);
      if (!entries || entries.length === 0) continue;
      const parent = parentOf(root, path);
      const target = parent && own(parent, path.at(-1)!);
      if (!Array.isArray(target) || target.length > 0) throw new Error(`Stored ${area} rows have no list in the K8 frame`);
      for (const entry of entries) target.push(JSON.parse(entry.body));
    }

    return { collaboration: root as unknown as Json };
  },

  write(application: Record<string, Json>): {
    readonly areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>;
    readonly remaining: Record<string, Json>;
  } {
    const remaining: Record<string, Json> = {};
    for (const [key, value] of Object.entries(application)) {
      if (key !== 'collaboration') remaining[key] = value;
    }
    const areas = new Map<string, ApplicationRowEntry[]>();
    if (!Object.hasOwn(application, 'collaboration') || application.collaboration === undefined) {
      return { areas, remaining };
    }
    const root = JSON.parse(JSON.stringify(application.collaboration)) as Container;
    if (!plain(root)) throw new Error('Invalid K8 collaboration state');

    for (const [area, path] of K8_MAPS) {
      const parent = parentOf(root, path);
      const name = path.at(-1)!;
      const map = parent && own(parent, name);
      if (map === undefined) continue;
      if (!plain(map)) throw new Error(`Invalid K8 ${area} map`);
      const entries: ApplicationRowEntry[] = [];
      for (const [key, value] of Object.entries(map)) {
        if (value === undefined) continue;
        entries.push({ key, body: JSON.stringify(value) });
      }
      if (entries.length > 0) areas.set(area, entries);
      parent![name] = {};
    }

    for (const [area, path] of K8_LISTS) {
      const parent = parentOf(root, path);
      const name = path.at(-1)!;
      if (!parent || own(parent, name) === undefined) continue;
      const list = parent[name];
      if (!Array.isArray(list)) throw new Error(`Invalid K8 ${area} list`);
      const entries: ApplicationRowEntry[] = [];
      for (let i = 0; i < list.length; i++) {
        entries.push({ key: String(i), body: JSON.stringify(list[i]) });
      }
      if (entries.length > 0) areas.set(area, entries);
      parent[name] = [];
    }

    const metaEntries: ApplicationRowEntry[] = [];
    for (const singleton of ['dreams', 'providers', 'switchExport', 'switchImport'] as const) {
      if (Object.hasOwn(root, singleton) && root[singleton] !== undefined) {
        metaEntries.push({ key: singleton, body: JSON.stringify(root[singleton]) });
        root[singleton] = {};
      }
    }
    const frame = JSON.stringify(root);
    if (Buffer.byteLength(frame, 'utf8') > FRAME_MAX_BYTES) {
      throw new Error('K8 collaboration frame is too large: a state field has no row layout');
    }
    metaEntries.unshift({ key: 'frame', body: frame });
    areas.set(AREA_META, metaEntries);

    return { areas, remaining };
  },
});
