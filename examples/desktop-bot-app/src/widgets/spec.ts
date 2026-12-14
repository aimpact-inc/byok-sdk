import { z } from 'zod';
import { WIDGET_LIMITS as L } from './limits.ts';
import type { WidgetOutcome } from './types.ts';

/**
 * Core widget spec v1 (ADR-053 D7, #3216): base model-filled widgets + the built-in Host-bound `data_table` widget
 * (`aimpact-inc/byok/data/v1#DataTable`). Zero `fin-ui` / `@aimpact-inc/fin-ui-spec` imports — optional domain widget
 * assemblies (such as finance widgets in `src/host/genui/finance-assembly.ts`) compose cleanly via
 * `buildWidgetCatalog(assemblies)`.
 */

type Ctx = z.RefinementCtx;
type Path = (string | number)[];

/** Adds one cross-member rule issue. `keyword` becomes the issue keyword the model sees. */
export function rule(ctx: Ctx, path: Path, keyword: string, message: string): void {
  ctx.addIssue({ code: 'custom', path, message, params: { keyword } });
}

export function unique(ctx: Ctx, values: readonly string[], at: (index: number) => Path): void {
  const seen = new Set<string>();
  values.forEach((value, index) => {
    if (seen.has(value)) rule(ctx, at(index), 'duplicate', 'Must be unique');
    seen.add(value);
  });
}

/** `format: date` states the same rule as zod's long leap-year pattern, which would repeat for every date. */
export const jsonSchemaOf = (schema: z.ZodType) => z.toJSONSchema(schema, {
  override: ({ jsonSchema }) => {
    if (jsonSchema.format === 'date') delete jsonSchema.pattern;
  },
});

/** Not an array, and not a `Date`, `Map` or other class instance: those do not serialize as their own members. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * An object with data-defined keys, and the only record schema in this module. `z.record` skips an own `__proto__`
 * key: it neither checks that member nor returns it. This checks every own member and returns the input object itself,
 * so the cross-member rules see every key too; `validate.ts` copies what it returns. `value` must not transform.
 */
export function record<V extends z.ZodType>(value: V, key?: z.ZodType): z.ZodType<Record<string, z.output<V>>> {
  const { $schema: _, ...additionalProperties } = jsonSchemaOf(value);
  const { $schema: __, ...propertyNames } = key ? jsonSchemaOf(key) : {};
  return z.unknown().superRefine((input, ctx) => {
    // `continue: false` keeps the cross-member rules from running on a value that is not a valid record.
    if (!isPlainObject(input)) {
      ctx.addIssue({ code: 'invalid_type', expected: 'record', input: input as never, continue: false });
      return;
    }
    let found = 0;
    for (const name of Object.keys(input)) {
      for (const issue of value.safeParse(input[name]).error?.issues ?? []) {
        found += 1;
        ctx.addIssue({ ...issue, path: [name, ...issue.path], continue: false } as Parameters<Ctx['addIssue']>[0]);
      }
      if (found > L.issues) return;
    }
  }).meta({ type: 'object', ...(key ? { propertyNames } : {}), additionalProperties }) as z.ZodType<Record<string, z.output<V>>>;
}

export const widgetLabel = z.string().max(L.labelChars);
const label = widgetLabel;
const cell = z.string().max(L.cellChars);
const actionLabel = z.string().max(L.actionLabelChars);
/** ADR-053 limits an identifier's length and sets no character set. */
export const widgetIdentifier = z.string().min(1).max(L.identifierChars);
const identifier = widgetIdentifier;
const isoDate = z.iso.date();

const variant = z.enum(['default', 'muted', 'positive', 'negative', 'warning']);
/** Host-rendered text only: `links.ts` alone decides whether the URL opens (D8), so no scheme or origin rule here. */
const linkValue = z.strictObject({ label, url: z.string().max(L.urlChars) });

export const snapshotWidgetCommon = {
  title: label.optional(),
  size: z.enum(['sm', 'md', 'lg']).optional(),
  layout: z.enum(['compact', 'full']).optional(),
};
/** A base widget draws in a gen-ui `Card`: a title, and `code` and `asOf` as its caption; it has no size or layout. */
const baseCommon = { title: label.optional(), code: label.optional(), asOf: isoDate.optional() };

// Base catalog (D7.3)

const actionSpec = z.strictObject({
  actionId: identifier,
  label: actionLabel,
  destructive: z.boolean().optional(),
  confirm: z.strictObject({ title: label, body: cell, confirmLabel: actionLabel, cancelLabel: actionLabel.optional() }).optional(),
});

const CELL = {
  text: cell,
  number: z.number(),
  percent: z.number(),
  date: isoDate,
} as const;

const table = z.strictObject({
  ...baseCommon,
  columns: z.array(z.strictObject({ key: identifier, label, type: z.enum(['text', 'number', 'percent', 'date']) })).min(1).max(L.tableColumns),
  rows: z.array(record(z.union([z.string(), z.number(), z.null()]))).max(L.tableRows),
  total: z.int().optional(),
}).superRefine((props, ctx) => {
  unique(ctx, props.columns.map(column => column.key), index => ['columns', index, 'key']);
  const types = new Map(props.columns.map(column => [column.key, column.type]));
  props.rows.forEach((row, index) => {
    for (const [key, value] of Object.entries(row)) {
      const type = types.get(key);
      if (type === undefined) rule(ctx, ['rows', index, key], 'unknown-key', 'Not a column key');
      else if (value !== null && !CELL[type].safeParse(value).success) rule(ctx, ['rows', index, key], 'cell-type', `Not a valid ${type} cell`);
    }
  });
  if (props.total !== undefined && props.total < props.rows.length) rule(ctx, ['total'], 'minimum', 'total must be at least the number of rows');
});

const choice = z.strictObject({
  ...baseCommon,
  prompt: label,
  mode: z.enum(['single', 'multi']),
  options: z.array(z.strictObject({ id: identifier, label })).min(1).max(L.options),
  submit: actionSpec,
}).superRefine((props, ctx) => unique(ctx, props.options.map(option => option.id), index => ['options', index, 'id']));

/** Preset options only: a model-defined form takes no typed input (D8, I1). A yes/no question is a two-option select. */
const formField = z.strictObject({
  id: identifier,
  type: z.literal('select'),
  label,
  options: z.array(z.strictObject({ value: identifier, label })).min(1).max(L.options),
  required: z.boolean().optional(),
  default: identifier.optional(),
});

const form = z.strictObject({
  ...baseCommon,
  fields: z.array(formField).min(1).max(L.formFields),
  submit: actionSpec,
}).superRefine((props, ctx) => {
  unique(ctx, props.fields.map(field => field.id), index => ['fields', index, 'id']);
  props.fields.forEach((field, index) => {
    unique(ctx, field.options.map(option => option.value), option => ['fields', index, 'options', option, 'value']);
    if (field.default !== undefined && !field.options.some(option => option.value === field.default)) {
      rule(ctx, ['fields', index, 'default'], 'enum', 'The default must be the value of an option');
    }
  });
});

const BLOCK_PROPS = {
  text: z.strictObject({ ...baseCommon, markdown: z.string().max(L.markdownChars) }),
  key_value: z.strictObject({
    ...baseCommon,
    rows: z.array(z.strictObject({ label, value: z.union([cell, z.number()]) })).min(1).max(L.keyValueRows),
  }),
  table,
  list: z.strictObject({
    ...baseCommon,
    items: z.array(z.strictObject({
      title: label, detail: cell.optional(), status: z.strictObject({ label, variant }).optional(),
    })).max(L.listItems),
  }),
  badge: z.strictObject({ ...baseCommon, items: z.array(z.strictObject({ label, variant })).min(1).max(L.badges) }),
  status: z.strictObject({ ...baseCommon, label, detail: cell.optional(), variant }),
  progress: z.strictObject({ ...baseCommon, label, value: z.number().min(0).max(100), detail: cell.optional() }),
  metric_tiles: z.strictObject({
    ...baseCommon,
    tiles: z.array(z.strictObject({
      label,
      value: label,
      delta: z.strictObject({
        value: z.number(),
        unit: z.enum(['percent', 'abs', 'pp']),
        direction: z.enum(['up', 'down', 'flat']),
        sentiment: z.enum(['positive', 'negative', 'neutral']).optional(),
      }).optional(),
      vs: label.optional(),
    })).min(L.tiles.min).max(L.tiles.max),
  }),
  link: z.strictObject({ ...baseCommon, links: z.array(linkValue).min(1).max(L.links) }),
};

function block<K extends keyof typeof BLOCK_PROPS>(component: K) {
  return z.strictObject({ component: z.literal(component), props: BLOCK_PROPS[component] });
}

/** No `tabs`, and no action surface: a widget has at most one, its own top-level component (D7.3). */
const tabs = z.strictObject({
  ...baseCommon,
  tabs: z.array(z.strictObject({
    label,
    blocks: z.array(z.discriminatedUnion('component', [
      block('text'), block('key_value'), block('table'), block('list'), block('badge'),
      block('status'), block('progress'), block('metric_tiles'), block('link'),
    ])),
  })).min(1).max(L.tabs),
}).superRefine((props, ctx) => {
  const blocks = props.tabs.reduce((sum, tab) => sum + tab.blocks.length, 0);
  if (blocks < 1 || blocks > L.blocks) rule(ctx, ['tabs'], 'blocks', `The tabs must hold 1 to ${L.blocks} blocks in total, received ${blocks}`);
});

export const BASE_PROPS = {
  ...BLOCK_PROPS,
  choice,
  form,
  confirm_action: z.strictObject({ ...baseCommon, description: cell, action: actionSpec }),
  tabs,
};

/** Built-in Host-bound generic data table widget (`aimpact-inc/byok/data/v1#DataTable`), zero `fin-ui`. */
export const DATA_TABLE_WIDGET_COMPONENT = 'data_table' as const;

const columnKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/);

export const DATA_TABLE_WIDGET_PROPS = z.strictObject({
  title: label.optional(),
  columns: z.array(columnKey).min(1).max(16).optional(),
  layout: z.enum(['compact', 'full']).optional(),
}).superRefine((props, ctx) => {
  if (props.columns !== undefined) unique(ctx, props.columns, index => ['columns', index]);
}).describe('Display options only (optional title, ordered column keys, layout); rows, types, units, and provenance come from the bound DataTable snapshot.');

// render_widget arguments (D7.1)

/** `w` and the Host counter in decimal, without zero padding. Also the transcript key and the `thread.act` itemKey. */
export type WidgetItemId = `w${number}`;
const widgetItemId = z.string().regex(/^w(?:0|[1-9][0-9]*)$/) as unknown as z.ZodType<WidgetItemId, WidgetItemId>;

export const snapshotRef = z.strictObject({
  snapshotId: z.string().regex(/^s_[a-f0-9]{24}$/).optional().describe('Only to select a matching call after SNAPSHOT_REF_AMBIGUOUS. Copy its exact id from the refusal.'),
  server: z.string(),
  tool: z.string(),
  input: record(z.unknown()),
  pointer: z.string().optional(),
});

const envelope = { specVersion: z.literal(1).optional(), replaces: widgetItemId.optional() };

/** One snapshot-bound component provided by an optional domain widget assembly (e.g. `fin-ui`). */
export interface WidgetDomainComponentSpec {
  readonly name: string;
  readonly props: z.ZodType;
  readonly snapshotBound: true;
  readonly catalogId: string;
  readonly catalogComponent: string;
}

/** Optional domain widget assembly (such as `FINANCE_WIDGET_ASSEMBLY` in `src/host/genui/finance-assembly.ts`). */
export interface WidgetDomainAssembly {
  readonly id: string;
  readonly components: readonly WidgetDomainComponentSpec[];
  /** Extra guidance appended to `render_widget` tool description when enabled. */
  readonly toolGuidance?: string;
  /** Extra description appended to `render_widget` `props` schema when enabled. */
  readonly propsDescription?: string;
  /** Validates and returns a private copy of a snapshot selected from a data tool result. */
  validateSnapshot(component: string, props: Readonly<Record<string, unknown>>, selected: unknown, basePointer: string): WidgetOutcome<unknown>;
}

interface ComponentEntry {
  readonly name: string;
  readonly props: z.ZodType;
  readonly snapshotBound: boolean;
}

/** The components that a Host accepts. `Args` is the arguments type that they validate to. */
export interface Catalog<Args extends ModelArgs> {
  /** The closed arguments schema of each component. */
  readonly argsSchemas: ReadonlyMap<string, z.ZodType<Args>>;
  /**
   * The `inputSchema` of `render_widget`. Its root is one object because strict JSON Schema providers refuse a root
   * union; `argsSchemas` enforces the exact pairing of `component`, `props`, and `snapshotRef`.
   */
  readonly inputSchema: ReturnType<typeof jsonSchemaOf>;
}

/** Derives the validator's schemas and the advertised JSON Schema from the same component list. */
function catalogOf<Args extends ModelArgs>(components: readonly ComponentEntry[], propsExtra?: string): Catalog<Args> {
  const snapshotBound = components.filter(component => component.snapshotBound).map(({ name }) => name);
  const propsBranches = [...new Set(components.map(({ props }) => props))].map(props =>
    props.meta({ title: components.filter(component => component.props === props).map(({ name }) => name).join(', ') }));
  const extra = propsExtra ? ` ${propsExtra}` : '';
  return {
    argsSchemas: new Map(components.map(component => [component.name, z.strictObject({
      ...envelope, component: z.literal(component.name), props: component.props, ...(component.snapshotBound ? { snapshotRef } : {}),
    }) as unknown as z.ZodType<Args>])),
    inputSchema: jsonSchemaOf(z.strictObject({
      ...envelope,
      replaces: envelope.replaces.describe('The id of an existing widget of the same component to update in place.'),
      component: z.enum(components.map(({ name }) => name)),
      props: z.union(propsBranches).describe(`The props of the chosen component; each schema is titled with its components.${snapshotBound.length === 0 ? '' : ` Snapshot-bound components (those taking snapshotRef) have no asOf and no figures: their date and figures come from the snapshot.${extra}`}`),
      ...(snapshotBound.length === 0 ? {} : {
        snapshotRef: snapshotRef.optional().describe(
          `Where the figures come from: the exact server, tool and input of a data tool call made earlier in this task, and an optional JSON Pointer into its result. Required for ${snapshotBound.join(', ')}; not allowed for any other component.`,
        ),
      }),
    })),
  };
}

const BASE_ENTRIES: readonly ComponentEntry[] = Object.entries(BASE_PROPS).map(([name, props]) => ({ name, props, snapshotBound: false }));
const DATA_TABLE_ENTRY: ComponentEntry = { name: DATA_TABLE_WIDGET_COMPONENT, props: DATA_TABLE_WIDGET_PROPS, snapshotBound: true };

/** Base model-filled widgets only (no snapshot-bound components). */
export const BASE_CATALOG = catalogOf<BaseModelArgs>(BASE_ENTRIES);

/** Core desktop widget catalog (no `fin-ui`): base widgets + Host-bound `data_table`. */
export const CORE_WIDGET_CATALOG = catalogOf<CoreModelArgs>([...BASE_ENTRIES, DATA_TABLE_ENTRY]);

/** Composes the core widget catalog with optional domain assemblies (e.g. `FINANCE_WIDGET_ASSEMBLY`). */
export function buildWidgetCatalog(assemblies: readonly WidgetDomainAssembly[] = []): Catalog<ModelArgs> {
  if (assemblies.length === 0) return CORE_WIDGET_CATALOG as Catalog<ModelArgs>;
  const seen = new Set<string>([...BASE_ENTRIES.map(c => c.name), DATA_TABLE_ENTRY.name]);
  const extraEntries: ComponentEntry[] = [];
  const descriptions: string[] = [];
  for (const assembly of assemblies) {
    if (assembly.propsDescription) descriptions.push(assembly.propsDescription);
    for (const component of assembly.components) {
      if (seen.has(component.name)) {
        throw new Error(`Widget domain assembly ${JSON.stringify(assembly.id)} collides on component ${JSON.stringify(component.name)}`);
      }
      seen.add(component.name);
      extraEntries.push({ name: component.name, props: component.props, snapshotBound: component.snapshotBound });
    }
  }
  return catalogOf<ModelArgs>([...BASE_ENTRIES, DATA_TABLE_ENTRY, ...extraEntries], descriptions.join(' '));
}

// Types

type Output<T extends Record<string, z.ZodType>> = { [K in keyof T]: z.output<T[K]> };

export type BasePropsMap = Output<typeof BASE_PROPS>;
export type BaseComponent = keyof BasePropsMap;
export type DataTableWidgetProps = z.output<typeof DATA_TABLE_WIDGET_PROPS>;
export type BlockComponent = keyof typeof BLOCK_PROPS;
export type Block = { [K in BlockComponent]: { component: K; props: BasePropsMap[K] } }[BlockComponent];
export type Variant = z.output<typeof variant>;
export type LinkValue = z.output<typeof linkValue>;
export type ActionSpec = z.output<typeof actionSpec>;
export type FormField = z.output<typeof formField>;
export type SnapshotRef = z.output<typeof snapshotRef>;
export type ISODate = z.output<typeof isoDate>;

interface Envelope { specVersion?: 1; replaces?: WidgetItemId }
export type BaseModelArgs = { [K in BaseComponent]: Envelope & { component: K; props: BasePropsMap[K] } }[BaseComponent];
export type DataTableModelArgs = Envelope & { component: typeof DATA_TABLE_WIDGET_COMPONENT; props: DataTableWidgetProps; snapshotRef: SnapshotRef };
export type DomainModelArgs = Envelope & { component: string; props: Record<string, unknown>; snapshotRef: SnapshotRef };
export type CoreModelArgs = BaseModelArgs | DataTableModelArgs;
export type SnapshotModelArgs = DataTableModelArgs | DomainModelArgs;
export type ModelArgs = BaseModelArgs | SnapshotModelArgs;
