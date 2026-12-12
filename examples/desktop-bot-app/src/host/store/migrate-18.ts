import { closeSync, constants, fchmodSync, fsyncSync, linkSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { validateSnapshot as validateFinanceSnapshot, type FinanceComponent } from '@aimpact-inc/fin-ui-spec';
import { catalogComponentOf, FINANCE_CATALOG_ID } from '@aimpact-inc/fin-ui-spec/adapters';
import { HostSurfaceItem, type HostItemConfig, type HostItemRecord } from '@aimpact-inc/gen-ui-host';
import { readSqliteSnapshot } from '@byok-sdk/core/sqlite-node';
import { reportLayoutSpec, translateReportSpec, validateReportLayout, type ReportLayoutSpec } from '@byok-sdk/protocol/report-layout';
import { z } from 'zod';
import { FINANCE_PROPS, FULL_CATALOG, isPlainObject, type ModelArgs } from '../../widgets/spec.ts';
import { translateWidget, type WidgetActionTable } from '../../widgets/translate.ts';
import { validateWidgetArgs } from '../../widgets/validate.ts';
import { boundBlockOf, withUpgradeMounts, type UpgradeMount } from '../reports/upgrade.ts';
import { itemConfig, TASK_OBSERVATION_SOURCE } from '../genui/config.ts';

/**
 * The one-shot conversion of schema-17 widget and report rows into gen-ui item records (#2975 decision 5). Pure: the
 * store reads the rows and writes the results.
 *
 * Each record is built by `create()` under the live item config, the one the Host admits and reads with (number check
 * and `checkText` included), without the Turn quota; its rev and edit count are then the stored ones, and `restore()`
 * under the same config is the check that it reads back. A widget row, or a report block, with no faithful form under
 * that config, for any reason, becomes the standard `UpgradeRequired`: a finance snapshot without the `subject` that
 * fin-ui 0.3.0 requires is one such reason, and the subject is never filled from the model-written `code`. A report
 * that gen-ui still does not admit once its blocks are placeholders (no ready block left, a narrative number or a
 * title the live checks refuse) is not written, with its save receipts. Every such row stays in `<store>.schema17`.
 * What refuses the migration is a row that is not a schema-17 row, and damage to the store: its table set, foreign
 * keys or the copy.
 */

/** The one older store schema that this build moves to its own. */
export const MIGRATABLE_SCHEMA = 17;

export class StoreMigrationRefused extends Error {
  readonly row: string;
  readonly rule: string;
  constructor(row: string, rule: string, detail: string) {
    super(`Host store row ${row} cannot move to schema 18 (${rule}): ${detail}`);
    this.name = 'StoreMigrationRefused';
    this.row = row;
    this.rule = rule;
  }
}

export interface MigratedWidget {
  /** The `render_widget` component the row was written with. */
  readonly component: string;
  readonly record: HostItemRecord;
  readonly actions: WidgetActionTable;
}

export interface MigratedReport {
  readonly spec: ReportLayoutSpec;
  readonly record: HostItemRecord;
}

/** A report with no admissible form: the rule of the refusal, and nothing of its content. */
export interface DroppedReport {
  readonly dropped: string;
}

interface Submission {
  readonly components: readonly Record<string, unknown>[];
  readonly bindings?: Readonly<Record<string, unknown>>;
}

/** The live item config (the one the Host admits and reads with), resolving each binding to its stored snapshot. */
function migrationConfig(itemId: string, presentation: 'card' | 'report', snapshots: ReadonlyMap<string, unknown>): HostItemConfig {
  return itemConfig(itemId, presentation, (_entry, bindingName) => (
    snapshots.has(bindingName)
      ? { ok: true, snapshotRoot: snapshots.get(bindingName), sourceId: TASK_OBSERVATION_SOURCE }
      : { ok: false, reason: 'unresolved' }
  ));
}

type Admission = { readonly ok: true; readonly record: HostItemRecord } | { readonly ok: false; readonly errors: readonly { readonly code: string; readonly pointer: string }[] };

/** Creates the record at rev 1, stamps the stored rev, and reads it back under the live config. */
function admit(row: string, presentation: 'card' | 'report', rev: number, submission: Submission,
  uiInitial: Readonly<Record<string, unknown>>, snapshots: ReadonlyMap<string, unknown>): Admission {
  const created = HostSurfaceItem.create(migrationConfig(row, presentation, snapshots),
    { components: submission.components, ...(submission.bindings === undefined ? {} : { bindings: submission.bindings }) }, { uiInitial });
  if (!created.ok) return created;
  const record: HostItemRecord = { ...created.item.record(), rev, editsUsed: rev - 1 };
  const restored = HostSurfaceItem.restore(migrationConfig(row, presentation, new Map()), JSON.parse(JSON.stringify(record)));
  return restored.ok ? { ok: true, record } : restored;
}

function commit(row: string, presentation: 'card' | 'report', rev: number, submission: Submission,
  uiInitial: Readonly<Record<string, unknown>>, snapshots: ReadonlyMap<string, unknown>): HostItemRecord {
  const admitted = admit(row, presentation, rev, submission, uiInitial, snapshots);
  if (!admitted.ok) throw new StoreMigrationRefused(row, admitted.errors[0]?.code ?? 'rejected', JSON.stringify(admitted.errors.slice(0, 3)));
  return admitted.record;
}

const YES_NO = [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] as const;

/** A schema-17 block's props in the narrowed shapes: removed fields are dropped, a toggle becomes a yes/no select. */
function narrowProps(component: string, props: Record<string, unknown>): Record<string, unknown> {
  const { size: _size, layout: _layout, ...rest } = props;
  switch (component) {
    case 'choice': {
      const { min: _min, max: _max, ...choice } = rest;
      return choice;
    }
    case 'form':
      return {
        ...rest,
        // Schema 17 required every toggle to be answered.
        fields: (rest.fields as Record<string, unknown>[]).map(field => field.type !== 'toggle' ? field : {
          id: field.id, type: 'select', label: field.label, options: YES_NO, required: true,
          ...(field.default === undefined ? {} : { default: field.default === true ? 'yes' : 'no' }),
        }),
      };
    case 'key_value':
      return { ...rest, rows: (rest.rows as Record<string, unknown>[]).map(({ variant: _variant, ...cells }) => cells) };
    case 'tabs':
      return {
        ...rest,
        tabs: (rest.tabs as Record<string, unknown>[]).map(tab => ({
          ...tab,
          blocks: (tab.blocks as Record<string, unknown>[]).map(block => ({
            component: block.component, props: narrowProps(block.component as string, block.props as Record<string, unknown>),
          })),
        })),
      };
    default:
      return rest;
  }
}

/**
 * The live schema requires a progress `value`; a schema-17 progress may lack it. The schema check runs on a copy that
 * stands in 0 for each missing one, and the translation then reads the row itself, where `translateWidget` draws a
 * progress without value as a partial `Status`.
 */
function withProgressValues(args: { component: string; props: Record<string, unknown> }): unknown {
  const fill = (component: unknown, props: Record<string, unknown>) => (component === 'progress' && props.value === undefined ? { ...props, value: 0 } : props);
  const props = fill(args.component, args.props);
  if (args.component !== 'tabs' || !Array.isArray(props.tabs)) return { ...args, props };
  return {
    ...args,
    props: {
      ...props,
      tabs: (props.tabs as Record<string, unknown>[]).map(tab => ({
        ...tab,
        blocks: Array.isArray(tab.blocks)
          ? (tab.blocks as Record<string, unknown>[]).map(block => (isPlainObject(block.props) ? { ...block, props: fill(block.component, block.props) } : block))
          : tab.blocks,
      })),
    },
  };
}

const financeSnapshotValid = (component: string, snapshot: unknown) => validateFinanceSnapshot(component as FinanceComponent, snapshot).ok;

/** `code · asOf`, whichever exist: what the old finance card showed of its subject and date. */
function upgradeCaption(code: unknown, asOf: unknown): string | undefined {
  const parts = [code, asOf].filter((part): part is string => typeof part === 'string' && part !== '');
  return parts.length === 0 ? undefined : parts.join(' · ');
}

/** What `UpgradeRequired` names for a finance component; a base widget's content has no catalog to name. */
const upgradeMount = (component: string) => (Object.hasOwn(FINANCE_PROPS, component)
  ? { missingCatalogId: FINANCE_CATALOG_ID, missingComponent: catalogComponentOf(component as FinanceComponent) } : {});

/** A finance widget whose snapshot fin-ui no longer accepts: the old frame title over `UpgradeRequired` and its caption. */
function upgradeCard(component: string, props: Record<string, unknown>, asOf: unknown): Submission {
  const caption = upgradeCaption(props.code, asOf);
  return {
    components: [
      { id: 'root', component: 'Card', ...(typeof props.title === 'string' && props.title !== '' ? { title: props.title } : {}), child: 'c1' },
      { id: 'c1', component: 'Column', children: caption === undefined ? ['c2'] : ['c2', 'c3'] },
      { id: 'c2', component: 'UpgradeRequired', ...upgradeMount(component) },
      ...(caption === undefined ? [] : [{ id: 'c3', component: 'Text', variant: 'caption', text: caption }]),
    ],
  };
}

/** The card of a row with no faithful form. It carries none of the row's text: that text may be what failed. */
const placeholderCard = (component: string): Submission => ({
  components: [{ id: 'root', component: 'Card', child: 'c1' }, { id: 'c1', component: 'UpgradeRequired', ...upgradeMount(component) }],
});

function faithfulWidget(row: string, rev: number, component: string, item: Record<string, unknown> & { props: Record<string, unknown> }): MigratedWidget {
  if (Object.hasOwn(FINANCE_PROPS, component)) {
    if (!financeSnapshotValid(component, item.snapshot)) {
      const asOf = isPlainObject(item.source) ? item.source.asOf : undefined;
      return { component, record: commit(row, 'card', rev, upgradeCard(component, item.props, asOf), {}, new Map()), actions: {} };
    }
    // A finance item's subject code now comes from its snapshot only (ADR-068 D3.5).
    const { code: _code, ...props } = item.props;
    const args = { component, props, snapshotRef: { server: 'host-store', tool: 'schema-17', input: {} } };
    const valid = validateWidgetArgs(args, FULL_CATALOG);
    if (!valid.ok) throw new StoreMigrationRefused(row, valid.failure.reason, JSON.stringify(valid.failure.issues.slice(0, 3)));
    const submission = translateWidget(valid.value, rev);
    const snapshots = new Map(Object.keys(submission.bindings ?? {}).map(name => [name, item.snapshot]));
    return { component, record: commit(row, 'card', rev, submission, submission.uiInitial, snapshots), actions: submission.actions };
  }
  const args = { component, props: narrowProps(component, item.props) };
  const valid = validateWidgetArgs(withProgressValues(args), FULL_CATALOG);
  if (!valid.ok) throw new StoreMigrationRefused(row, valid.failure.reason, JSON.stringify(valid.failure.issues.slice(0, 3)));
  // SAFETY: `args` passed the live schema but for the progress values that `withProgressValues` stood in.
  const submission = translateWidget(args as ModelArgs, rev);
  return { component, record: commit(row, 'card', rev, submission, submission.uiInitial, new Map()), actions: submission.actions };
}

/**
 * One schema-17 `widgets.item`: the record of its current rev, its component and the app's action table. Content with
 * no faithful form, a throw while narrowing it included, becomes a placeholder card with no actions.
 */
export function migrateWidget(id: number, itemJson: string): MigratedWidget {
  const row = `w${id}`;
  let item: unknown;
  try { item = JSON.parse(itemJson); } catch { throw new StoreMigrationRefused(row, 'json', 'item is not JSON'); }
  if (!isPlainObject(item) || item.id !== row || !Number.isSafeInteger(item.rev) || (item.rev as number) < 1
    || typeof item.component !== 'string' || !isPlainObject(item.props)) {
    throw new StoreMigrationRefused(row, 'envelope', 'not a schema-17 widget item');
  }
  const rev = item.rev as number;
  const component = item.component;
  try {
    return faithfulWidget(row, rev, component, item as Record<string, unknown> & { props: Record<string, unknown> });
  } catch {
    return { component, record: commit(row, 'card', rev, placeholderCard(component), {}, new Map()), actions: {} };
  }
}

/** The schema-17 report payload, frozen here: only this migration reads it. */
const storedAttempt = z.object({
  attemptId: z.string(),
  status: z.enum(['ready', 'failed', 'unavailable']),
  snapshot: z.object({ ref: z.string() }).loose().optional(),
}).loose();
const storedPayload = z.object({
  schemaVersion: z.literal('dynamic_report.v1'),
  reportId: z.string(),
  spec: reportLayoutSpec,
  blocks: z.array(z.strictObject({ blockId: z.string(), attempts: z.array(storedAttempt).min(1) })).min(1),
}).strict();

type Pinned =
  | { readonly kind: 'bound'; readonly component: FinanceComponent; readonly props: Record<string, unknown>; readonly snapshot: unknown }
  | { readonly kind: 'upgrade'; readonly component: FinanceComponent };

/**
 * The block an admission error is about: the bound component at its `/components/<i>` pointer, or the one a citation
 * at `/components/<i>/citations/<j>` names (gen-ui cites only ready blocks, and a schema-17 report could cite a
 * degraded one).
 */
function blockAt(components: readonly Record<string, unknown>[], pointer: string): string | undefined {
  const match = /^\/components\/(\d+)(?:\/citations\/(\d+))?(?:\/|$)/.exec(pointer);
  let component = match === null ? undefined : components[Number(match[1])];
  if (match?.[2] !== undefined) {
    const cited = Array.isArray(component?.citations) ? component.citations[Number(match[2])] : undefined;
    component = components.find(candidate => candidate.id === cited);
  }
  return component === undefined ? undefined : boundBlockOf(component);
}

/**
 * One schema-17 report row. A block that this app stored has one ready attempt that pins a copy of the cited finance
 * widget (`widgetBlockRegistry`), and the block keeps that copy, never the widget's current rev. A block without such
 * a copy, or whose copy fin-ui or admission refuses, becomes `UpgradeRequired` in place, named by its spec `kind`.
 * A report that is still not admitted, for any reason, is dropped.
 */
export function migrateReport(id: number, rev: number, payloadJson: string, itemsJson: string): MigratedReport | DroppedReport {
  const row = `r${id}`;
  let payload: unknown, items: unknown;
  try { [payload, items] = [JSON.parse(payloadJson), JSON.parse(itemsJson)]; } catch { throw new StoreMigrationRefused(row, 'json', 'payload or items is not JSON'); }
  const parsed = storedPayload.safeParse(payload);
  if (!parsed.success || parsed.data.reportId !== row || !Array.isArray(items)) throw new StoreMigrationRefused(row, 'envelope', 'not a schema-17 report');
  try {
    return admitReport(row, rev, parsed.data, items);
  } catch (error) {
    return { dropped: error instanceof StoreMigrationRefused ? error.rule : 'exception' };
  }
}

function admitReport(row: string, rev: number, payload: z.infer<typeof storedPayload>, items: readonly unknown[]): MigratedReport {
  const spec = validateReportLayout(payload.spec);
  if (!spec.ok) throw new StoreMigrationRefused(row, 'spec', JSON.stringify(spec.error));
  const copies = new Map<string, Record<string, unknown>>();
  for (const copy of items) if (isPlainObject(copy) && typeof copy.ref === 'string' && isPlainObject(copy.item)) copies.set(copy.ref, copy.item);
  const attempts = new Map(payload.blocks.map(block => [block.blockId, block.attempts]));
  const pinned = new Map<string, Pinned>();
  for (const block of spec.value.blocks) {
    if (!Object.hasOwn(FINANCE_PROPS, block.kind)) throw new StoreMigrationRefused(row, 'block_kind', `block ${block.blockId} is not a finance block`);
    const component = block.kind as FinanceComponent;
    // gen-ui pins a snapshot on a block's first attempt; a first attempt without one has no faithful form.
    const [attempt, ...retries] = attempts.get(block.blockId) ?? [];
    const copy = attempt?.status === 'ready' && attempt.snapshot !== undefined && retries.length === 0 ? copies.get(attempt.snapshot.ref) : undefined;
    if (copy === undefined || copy.component !== component || !isPlainObject(copy.props) || !financeSnapshotValid(component, copy.snapshot)) {
      pinned.set(block.blockId, { kind: 'upgrade', component });
      continue;
    }
    const { code: _code, ...props } = copy.props;
    pinned.set(block.blockId, { kind: 'bound', component, props, snapshot: copy.snapshot });
  }
  // Each pass that fails only on bound blocks, or on citations of them, makes those blocks upgrades: it ends by the block count.
  for (;;) {
    const translated = translateReportSpec(spec.value, block => {
      const pin = pinned.get(block.blockId)!;
      return { ok: true, catalogId: FINANCE_CATALOG_ID, component: catalogComponentOf(pin.component), ...(pin.kind === 'bound' ? { props: pin.props } : {}) };
    });
    if (!translated.ok) throw new StoreMigrationRefused(row, translated.rule, `block ${translated.index}`);
    const mounts = new Map(translated.value.components.flatMap(component => {
      const pin = pinned.get(boundBlockOf(component) ?? '');
      return pin?.kind === 'upgrade' ? [[component.id as string, upgradeMount(pin.component) as UpgradeMount] as const] : [];
    }));
    const submission = withUpgradeMounts(translated.value, mounts);
    const snapshots = new Map([...pinned].flatMap(([blockId, pin]) => (pin.kind === 'bound' ? [[blockId, pin.snapshot] as const] : [])));
    const admitted = admit(row, 'report', rev, submission, {}, snapshots);
    if (admitted.ok) return { spec: spec.value, record: admitted.record };
    const failed = admitted.errors.map(error => blockAt(submission.components, error.pointer));
    if (failed.length === 0 || failed.some(blockId => blockId === undefined || pinned.get(blockId)?.kind !== 'bound')) {
      throw new StoreMigrationRefused(row, admitted.errors[0]?.code ?? 'rejected', JSON.stringify(admitted.errors.slice(0, 3)));
    }
    for (const blockId of failed as string[]) pinned.set(blockId, { kind: 'upgrade', component: pinned.get(blockId)!.component });
  }
}

export interface ConvertedRows {
  readonly widgets: ReadonlyMap<number, MigratedWidget>;
  readonly reports: ReadonlyMap<number, MigratedReport>;
  /** Each dropped report's rule, by row id. */
  readonly dropped: ReadonlyMap<number, string>;
}

/** Every widget and report row of a schema-17 store, converted; the first row that is not a schema-17 row refuses them all. */
export function convertStoreRows(db: DatabaseSync): ConvertedRows {
  const widgets = new Map<number, MigratedWidget>();
  for (const row of db.prepare('SELECT id, item FROM widgets ORDER BY id').all() as unknown as { id: number; item: string }[]) {
    widgets.set(row.id, migrateWidget(row.id, row.item));
  }
  const reports = new Map<number, MigratedReport>();
  const dropped = new Map<number, string>();
  for (const row of db.prepare('SELECT id, rev, payload, items FROM reports ORDER BY id').all() as unknown as { id: number; rev: number; payload: string; items: string }[]) {
    const migrated = migrateReport(row.id, row.rev, row.payload, row.items);
    if ('dropped' in migrated) dropped.set(row.id, migrated.dropped);
    else reports.set(row.id, migrated);
  }
  return { widgets, reports, dropped };
}

/**
 * The rows that name a report by `r<id>` and its Bot rather than by foreign key: the receipts of its saved copies, as
 * the Drive and OneDrive saves (`artifact_saves`), Notion (`notion_saves`) and the CLI connectors (`cli_artifact_saves`,
 * whose renderer-given id is `<botId>/r<id>`) write them. A dropped report takes them along.
 */
const REPORT_RECEIPTS = [
  `DELETE FROM main.artifact_saves WHERE bot_id = :bot AND artifact_key = :key AND kind IN ('report_pdf', 'report_table')`,
  `DELETE FROM main.notion_saves WHERE bot_id = :bot AND artifact_key = :key AND kind = 'report'`,
  `DELETE FROM main.cli_artifact_saves WHERE artifact_id = :bot || '/' || :key`,
];

/**
 * Save receipts that schema 17 gained a required `rev` for without a version bump. A store written before has no rev
 * for them, and the copy cannot know which rev was saved, so it keeps none of them: the item shows as not saved, and
 * the switch or a manual save writes it again.
 */
const REV_RECEIPTS = new Set(['notion_saves', 'cli_artifact_saves']);

const userTables = (db: DatabaseSync, schema: string): string[] =>
  (db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as unknown as { name: string }[])
    .map(row => row.name);

function createPrivateFile(file: string): void {
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
  } catch (error) {
    closeSync(fd);
    rmSync(file, { force: true });
    throw error;
  }
  closeSync(fd);
}

/**
 * Keeps the checkpointed schema-17 main file as `<file>.schema17` before the swap, so a reverted Host can be given its
 * store back. A hard link shares the file and its mode; where linking fails, a private copy takes the original mode
 * before exposure. The main path never lacks a complete store, and a backup from an earlier run is replaced.
 */
function keepSchema17Backup(file: string, mode: number): void {
  const backup = `${file}.schema17`;
  rmSync(backup, { force: true });
  try {
    linkSync(file, backup);
  } catch {
    const fd = openSync(backup, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const source = openSync(file, 'r');
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (let offset = 0; ;) {
          const bytes = readSync(source, buffer, 0, buffer.length, offset);
          if (bytes === 0) break;
          for (let written = 0; written < bytes;) written += writeSync(fd, buffer, written, bytes - written);
          offset += bytes;
        }
      } finally {
        closeSync(source);
      }
      if (process.platform !== 'win32') fchmodSync(fd, mode);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      rmSync(backup, { force: true });
      throw error;
    }
    closeSync(fd);
    return;
  }
  // Windows flushes a file only through a handle with write access (FlushFileBuffers).
  const fd = openSync(backup, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Moves the schema-17 store at `file` to schema 18. It reads a private snapshot of the file and its WAL, writes the new
 * store beside it from `schemaSql`, copies every table but `widgets` and `reports` as it is, and writes those two from
 * `convert`. Only then does it touch the old store: a checkpoint folds its WAL into the main file, so no old WAL can be
 * replayed onto the new file, `<file>.schema17` keeps it, and a rename replaces it. A refusal or a failure before the
 * checkpoint leaves the old files as they were. A checkpoint that another connection keeps busy refuses: the WAL stays
 * and the main file holds the same schema-17 store. A failure or a crash after the checkpoint and before the rename
 * leaves a complete schema-17 store, which migrates again.
 */
export function migrateHostStore(file: string, schemaSql: string, convert: (db: DatabaseSync) => ConvertedRows): void {
  const mode = statSync(file).mode & 0o777;
  const target = `${file}.schema-18`;
  rmSync(target, { force: true });
  let dropped: ReadonlyMap<number, string> = new Map();
  let unrevved = 0;
  readSqliteSnapshot(file, (old, copyPath) => {
    const rows = convert(old);
    dropped = rows.dropped;
    let built = false;
    let db: DatabaseSync | undefined;
    try {
      createPrivateFile(target);
      // Tables copy in name order, children before parents; `foreign_key_check` checks the whole store once at the end.
      db = new DatabaseSync(target, { enableForeignKeyConstraints: false });
      db.prepare('ATTACH DATABASE ? AS old').run(copyPath);
      db.exec('BEGIN');
      db.exec(schemaSql);
      // Schema 17 gained tables without a version bump (standing_rules, hidden_roots): a store written before one joined
      // starts it empty. A table this build does not know refuses the store.
      const known = new Set(userTables(db, 'main'));
      const tables = userTables(db, 'old');
      const unknown = tables.filter(table => !known.has(table));
      if (unknown.length > 0) throw new StoreMigrationRefused('schema', 'tables', `the store has tables schema 17 lacks: ${unknown.join(', ')}`);
      for (const table of tables) {
        if (table === 'meta') db.exec(`INSERT OR REPLACE INTO main.meta SELECT key, value FROM old.meta WHERE key <> 'schema'`);
        else if (table !== 'widgets' && table !== 'reports') {
          // By name: a store written before a column with a default joined schema 17 (topics.budget, topic_posts.kind)
          // leaves it at that default.
          const names = (db.prepare(`PRAGMA old.table_info("${table}")`).all() as unknown as { name: string }[]).map(c => c.name);
          if (REV_RECEIPTS.has(table) && !names.includes('rev')) {
            unrevved += (db.prepare(`SELECT count(*) AS n FROM old."${table}"`).get() as { n: number }).n;
            continue;
          }
          const columns = names.map(name => `"${name}"`).join(', ');
          db.exec(`INSERT INTO main."${table}" (${columns}) SELECT ${columns} FROM old."${table}"`);
        }
      }
      db.exec('DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM old.sqlite_sequence');
      const widget = db.prepare(`INSERT INTO main.widgets (id, bot_id, thread_id, turn_id, anchor, component, record, actions)
        SELECT id, bot_id, thread_id, turn_id, anchor, ?, ?, ? FROM old.widgets WHERE id = ?`);
      for (const [id, { component, record, actions }] of rows.widgets) widget.run(component, JSON.stringify(record), JSON.stringify(actions), id);
      const report = db.prepare(`INSERT INTO main.reports (id, bot_id, thread_id, turn_id, anchor, spec, record)
        SELECT id, bot_id, thread_id, turn_id, anchor, ?, ? FROM old.reports WHERE id = ?`);
      for (const [id, { spec, record }] of rows.reports) report.run(JSON.stringify(spec), JSON.stringify(record), id);
      const receipts = REPORT_RECEIPTS.map(sql => db!.prepare(sql));
      for (const id of rows.dropped.keys()) {
        const { bot_id: bot } = db.prepare('SELECT bot_id FROM old.reports WHERE id = ?').get(id) as { bot_id: string };
        for (const receipt of receipts) receipt.run({ bot, key: `r${id}` });
      }
      if (db.prepare('PRAGMA main.foreign_key_check').all().length > 0) throw new StoreMigrationRefused('schema', 'foreign_keys', 'a row names a missing parent');
      db.exec('COMMIT');
      db.exec('DETACH DATABASE old');
      built = true;
    } finally {
      db?.close();
      if (!built) rmSync(target, { force: true });
    }
  });
  let swapped = false;
  try {
    const fd = openSync(target, 'r+');
    try {
      if (process.platform !== 'win32') fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const live = new DatabaseSync(file);
    try {
      // Another connection's read or write keeps WAL frames the checkpoint cannot fold: the backup would miss them and the
      // sidecar removal below would drop them.
      const { busy } = live.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
      if (busy !== 0) throw new StoreMigrationRefused('schema', 'checkpoint_busy', 'another connection holds the store open');
    } finally {
      live.close();
    }
    keepSchema17Backup(file, mode);
    renameSync(target, file);
    swapped = true;
  } finally {
    if (!swapped) rmSync(target, { force: true });
  }
  for (const sidecar of [`${file}-wal`, `${file}-shm`]) rmSync(sidecar, { force: true });
  // Once per report, after the swap: the precheck converts the same rows and must not log them again.
  for (const [id, rule] of dropped) console.error(`Host store report r${id} has no admissible form in schema 18 and was dropped (${rule})`);
  if (unrevved > 0) console.error(`Host store dropped ${unrevved} Notion, 飞书 and 钉钉 save receipts that name no saved rev; those copies save again`);
}
