import { catalogComponentOf, FINANCE_CATALOG_ID } from '@aimpact-inc/fin-ui-spec/adapters';
import type { ActionSpec, BaseModelArgs, Block, FinanceModelArgs, ModelArgs, SnapshotRef, Variant } from './spec.ts';

/**
 * The one translation of a validated `render_widget` call into a gen-ui card submission (ADR-068 D2, #2975 O1 (b)).
 * Every component it writes is a gen-ui standard or fin-ui catalog component, so admission sees only catalog shapes.
 * A model-written typed value (a table cell, a tile delta, a row total) becomes deterministic text: verified figures
 * belong to fin-ui's snapshot components. `asOf` and `code` stay visible as a caption.
 */

/**
 * A finance widget's bound component and its binding are named for the widget revision that bound them (`f2`, `d2`):
 * gen-ui freezes a Host-bound component's id and binding name (ADR-068 D3.7), so `replaces` binds a new snapshot under
 * a new pair and the `root` wrapper stays.
 */
export const widgetBinding = (rev: number) => `d${rev}`;

/**
 * The app-owned facts of an action that the catalog `Action` does not carry: its label, whether it is destructive, its
 * confirm, and the form fields that must be answered (`required`, by field id).
 */
export interface WidgetActionFacts extends Pick<ActionSpec, 'destructive' | 'confirm' | 'label'> {
  readonly required?: readonly string[];
}
export type WidgetActionTable = Readonly<Record<string, WidgetActionFacts>>;

export interface WidgetSubmission {
  readonly components: readonly Record<string, unknown>[];
  readonly bindings?: Readonly<Record<string, { readonly snapshotRef: SnapshotRef }>>;
  /** Reader input paths under `/ui` and their initial values. */
  readonly uiInitial: Readonly<Record<string, unknown>>;
  readonly actions: WidgetActionTable;
  /** Each component id to the JSON Pointer of the argument it draws, so a refusal points into the model's arguments. */
  readonly pointers: Readonly<Record<string, string>>;
}

type Tone = 'neutral' | 'positive' | 'warning' | 'negative';
const TONE: Readonly<Record<Variant, Tone>> = { default: 'neutral', muted: 'neutral', positive: 'positive', negative: 'negative', warning: 'warning' };

/**
 * Builds components with ids that are unique within one submission: `root`, then `c1`, `c2`, ... Each component is
 * recorded against `at`, the argument the translation is drawing.
 */
class Tree {
  readonly components: Record<string, unknown>[] = [];
  readonly pointers: Record<string, string> = {};
  at = '/props';
  #next = 0;

  add(component: Record<string, unknown>, id = `c${++this.#next}`): string {
    this.components.push({ id, ...component });
    this.pointers[id] = this.at;
    return id;
  }

  /** Runs `draw` with `at` set to `pointer`. */
  within<T>(pointer: string, draw: () => T): T {
    const outer = this.at;
    this.at = pointer;
    try {
      return draw();
    } finally {
      this.at = outer;
    }
  }
}

const text = (value: number): string => String(value);

/** A table cell as the reader sees it. `null` is a missing value. */
function cellText(value: string | number | null, type: 'text' | 'number' | 'percent' | 'date'): string | undefined {
  if (value === null || value === '') return undefined;
  if (typeof value === 'string') return value;
  return type === 'percent' ? `${text(value)}%` : text(value);
}

const DELTA_UNIT = { percent: '%', pp: 'pp', abs: '' } as const;
const ARROW = { up: '▲', down: '▼', flat: '–' } as const;
const SENTIMENT_TONE = { positive: 'positive', negative: 'negative', neutral: 'neutral' } as const;

/** The caption that keeps a widget's `code` and `asOf` visible: `HBLH · 2026-11-27`. */
function captionOf(props: { code?: string | undefined; asOf?: string | undefined }): string | undefined {
  const parts = [props.code, props.asOf].filter((part): part is string => part !== undefined && part !== '');
  return parts.length === 0 ? undefined : parts.join(' · ');
}

function eventOf(action: ActionSpec, context?: Record<string, unknown>) {
  return { event: { name: action.actionId, ...(context === undefined ? {} : { context }) } };
}

/** One base block into the tree; returns its id. `at` is the pointer of the block's props. */
function addBlock(tree: Tree, block: Block, at: string, id?: string): string {
  return tree.within(at, () => drawBlock(tree, block, at, id));
}

function drawBlock(tree: Tree, block: Block, at: string, id?: string): string {
  switch (block.component) {
    case 'text':
      return tree.add({ component: 'Text', text: block.props.markdown }, id);
    case 'key_value':
      return tree.add({
        component: 'KeyValue',
        entries: block.props.rows.map(row => ({ label: row.label, valueText: typeof row.value === 'number' ? text(row.value) : row.value })),
      }, id);
    case 'table': {
      const { columns, rows, total } = block.props;
      const table = tree.add({
        component: 'Table',
        columns: columns.map(column => ({ label: column.label, align: column.type === 'number' || column.type === 'percent' ? 'end' : 'start' })),
        rows: rows.map(row => columns.map(column => {
          const value = cellText(row[column.key] ?? null, column.type);
          return value === undefined ? {} : { valueText: value };
        })),
      });
      if (total === undefined || total === rows.length) return id === undefined ? table : tree.add({ component: 'Column', children: [table] }, id);
      const count = tree.add({ component: 'Text', variant: 'caption', text: `${rows.length}/${total}` });
      return tree.add({ component: 'Column', children: [table, count] }, id);
    }
    case 'list':
      return tree.add({
        component: 'List',
        children: block.props.items.map((item, index) => tree.within(`${at}/items/${index}`, () => {
          const parts = [tree.add({ component: 'Text', text: item.title })];
          if (item.detail !== undefined) parts.push(tree.add({ component: 'Text', variant: 'caption', text: item.detail }));
          if (item.status !== undefined) parts.push(tree.add({ component: 'Badge', label: item.status.label, tone: TONE[item.status.variant] }));
          return tree.add({ component: 'Column', children: parts });
        })),
      }, id);
    case 'badge':
      return tree.add({
        component: 'Row',
        children: block.props.items.map((item, index) =>
          tree.within(`${at}/items/${index}`, () => tree.add({ component: 'Badge', label: item.label, tone: TONE[item.variant] }))),
      }, id);
    case 'status': {
      const badge = tree.add({ component: 'Badge', label: block.props.label, tone: TONE[block.props.variant] });
      if (block.props.detail === undefined) return id === undefined ? badge : tree.add({ component: 'Column', children: [badge] }, id);
      const detail = tree.add({ component: 'Text', variant: 'caption', text: block.props.detail });
      return tree.add({ component: 'Column', children: [badge, detail] }, id);
    }
    case 'progress': {
      // The live schema requires `value`; only a schema-17 row that the store migration translates lacks it.
      const bar = block.props.value === undefined
        ? tree.add({ component: 'Status', state: 'partial', label: block.props.label })
        : tree.add({ component: 'Progress', label: block.props.label, fraction: block.props.value / 100 });
      if (block.props.detail === undefined) return id === undefined ? bar : tree.add({ component: 'Column', children: [bar] }, id);
      const detail = tree.add({ component: 'Text', variant: 'caption', text: block.props.detail });
      return tree.add({ component: 'Column', children: [bar, detail] }, id);
    }
    case 'metric_tiles':
      return tree.add({
        component: 'Row',
        children: block.props.tiles.map((tile, index) => tree.within(`${at}/tiles/${index}`, () => {
          const delta = tile.delta === undefined ? undefined : `${ARROW[tile.delta.direction]}${text(Math.abs(tile.delta.value))}${DELTA_UNIT[tile.delta.unit]}`;
          const caption = [delta, tile.vs].filter(part => part !== undefined).join(' ');
          return tree.add({
            component: 'MetricTile', label: tile.label, valueText: tile.value,
            ...(caption === '' ? {} : { caption }),
            ...(tile.delta?.sentiment === undefined ? {} : { tone: SENTIMENT_TONE[tile.delta.sentiment] }),
          });
        })),
      }, id);
    case 'link':
      return tree.add({
        component: 'Column',
        children: block.props.links.map((link, index) =>
          tree.within(`${at}/links/${index}`, () => tree.add({ component: 'Link', label: link.label, url: link.url }))),
      }, id);
  }
}

/** The common frame of a base widget: its body under a titled `Card`, with the `code`/`asOf` caption under the body. */
function frame(tree: Tree, props: { title?: string | undefined; code?: string | undefined; asOf?: string | undefined }, body: string): void {
  const caption = captionOf(props);
  const child = caption === undefined ? body : tree.add({ component: 'Column', children: [body, tree.add({ component: 'Text', variant: 'caption', text: caption })] });
  tree.add({ component: 'Card', ...(props.title === undefined ? {} : { title: props.title }), child }, 'root');
}

function translateBase(args: BaseModelArgs): WidgetSubmission {
  const tree = new Tree();
  const uiInitial: Record<string, unknown> = {};
  // Model-chosen ids such as `__proto__` become keys: collect them, then let fromEntries create own properties.
  const actions = new Map<string, WidgetActionFacts>();
  const intake = (action: ActionSpec, required: readonly string[] = []) => {
    actions.set(action.actionId, {
      label: action.label,
      ...(action.destructive === undefined ? {} : { destructive: action.destructive }),
      ...(action.confirm === undefined ? {} : { confirm: action.confirm }),
      ...(required.length === 0 ? {} : { required }),
    });
  };
  let body: string;
  switch (args.component) {
    case 'choice': {
      const { prompt, mode, options, submit } = args.props;
      // The submitted values keep the shape of today's `thread.act`: `{ choice }` for one pick, `{ choices }` for several.
      const key = mode === 'single' ? 'choice' : 'choices';
      uiInitial[key] = mode === 'single' ? '' : [];
      const picker = tree.add({
        component: 'ChoicePicker', label: prompt, selectionMode: mode === 'single' ? 'single' : 'multiple',
        options: options.map(option => ({ label: option.label, value: option.id })), value: { '@path': `/ui/${key}` },
      });
      intake(submit);
      body = tree.add({ component: 'Form', children: [picker], submitLabel: submit.label, action: eventOf(submit, { [key]: { '@path': `/ui/${key}` } }) });
      break;
    }
    case 'form': {
      const { fields, submit } = args.props;
      const context = new Map<string, unknown>();
      const children = fields.map((field, index) => {
        const path = `/ui/f${index}`;
        uiInitial[`f${index}`] = field.default ?? '';
        context.set(field.id, { '@path': path });
        return tree.within(`/props/fields/${index}`, () => tree.add({
          component: 'ChoicePicker', label: field.label, selectionMode: 'single',
          options: field.options.map(option => ({ label: option.label, value: option.value })), value: { '@path': path },
        }));
      });
      intake(submit, fields.filter(field => field.required === true).map(field => field.id));
      body = tree.add({ component: 'Form', children, submitLabel: submit.label, action: eventOf(submit, Object.fromEntries(context)) });
      break;
    }
    case 'confirm_action': {
      const { description, action } = args.props;
      // A confirm_action always asks before it sends (ADR-053 D4). Without its own confirmation it gets an empty one,
      // which the app fills with its own words; only the model's `destructive` makes the submit red.
      intake({ ...action, confirm: action.confirm ?? { title: '', body: '', confirmLabel: '' } });
      body = tree.add({
        component: 'Confirm', message: description, confirmLabel: action.label,
        ...(action.confirm === undefined ? {} : { title: action.confirm.title, ...(action.confirm.cancelLabel === undefined ? {} : { cancelLabel: action.confirm.cancelLabel }) }),
        action: eventOf(action),
      });
      break;
    }
    case 'tabs':
      body = tree.add({
        component: 'Tabs',
        tabs: args.props.tabs.map((tab, t) => ({
          title: tab.label,
          child: tree.within(`/props/tabs/${t}`, () =>
            tree.add({ component: 'Column', children: tab.blocks.map((block, b) => addBlock(tree, block, `/props/tabs/${t}/blocks/${b}/props`)) })),
        })),
      });
      break;
    default:
      body = addBlock(tree, args as Block, '/props');
  }
  frame(tree, args.props, body);
  return { components: tree.components, uiInitial, actions: Object.fromEntries(actions), pointers: tree.pointers };
}

function translateFinance(args: FinanceModelArgs, rev: number): WidgetSubmission {
  const bound = `f${rev}`;
  return {
    components: [
      { id: 'root', component: 'Column', children: [bound] },
      {
        id: bound, component: catalogComponentOf(args.component), '@catalogId': FINANCE_CATALOG_ID,
        snapshot: { '@path': `/bindings/${widgetBinding(rev)}` }, ...args.props,
      },
    ],
    bindings: { [widgetBinding(rev)]: { snapshotRef: args.snapshotRef } },
    uiInitial: {},
    actions: {},
    pointers: { root: '/props', [bound]: '/props' },
  };
}

/** `rev` is the widget revision this call writes: 1 for a new widget, one more for each `replaces`. */
export function translateWidget(args: ModelArgs, rev: number): WidgetSubmission {
  return 'snapshotRef' in args ? translateFinance(args, rev) : translateBase(args);
}

