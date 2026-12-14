import type { RendererReadEnvelope } from '@aimpact-inc/gen-ui-host';
import type { ReportRecord } from '../host/store/types.ts';

const literal = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/[\\*`_~\[\]<>|]/g, '\\$&');
const cell = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');

export interface ReportBlockMarkdownContext {
  readonly blockId: string;
  readonly kind: string;
  readonly emphasis: 'primary' | 'compact';
  readonly catalogId?: string;
  readonly component?: string;
  readonly title?: string;
  readonly snapshot: unknown;
}

/** Optional domain-supplied Markdown renderer for one ready Host-bound report block. Return `undefined` to fall back to built-in table formatting. */
export type ReportBlockMarkdownRenderer = (context: ReportBlockMarkdownContext) => string | undefined;

export type ReportMarkdownInput = Pick<ReportRecord, 'spec'> & {
  readonly record?: Pick<ReportRecord['record'], 'bindings' | 'components' | 'hostBoundByComponentId'>;
  readonly surface?: RendererReadEnvelope;
};

export interface ReportMarkdownOptions {
  readonly renderBlock?: ReportBlockMarkdownRenderer;
}

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function formatScalar(value: unknown): string | undefined {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value.trim() === '' ? '—' : value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (isPlainObject(value) && (typeof value.value === 'string' || typeof value.value === 'number')) {
    const unit = typeof value.unit === 'string' && value.unit !== '' ? ` ${value.unit}` : '';
    return `${value.value}${unit}`;
  }
  return undefined;
}

function gfmTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const head = `| ${headers.map(cell).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map(row => `| ${row.map(cell).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

function withOptionalTitle(title: string | undefined, level: number, body: string): string {
  if (title === undefined || title.trim() === '') return body;
  return `${'#'.repeat(Math.min(level, 4))} ${literal(title)}\n\n${body}`;
}

/**
 * Deterministic Markdown projection for structured Host-bound snapshots (tables, KPI strips, and key-value lists).
 * Non-tabular snapshots (such as price-history chart series) return `undefined` unless a domain `renderBlock` supplies one.
 */
function defaultDataBlockMarkdown(context: ReportBlockMarkdownContext, level: number): string | undefined {
  const { snapshot } = context;
  if (!isPlainObject(snapshot)) return undefined;
  const title = context.title ?? (typeof snapshot.title === 'string' ? snapshot.title : undefined);

  // 1. Explicit tabular snapshots: `{ columns, rows }`.
  if (Array.isArray(snapshot.columns) && snapshot.columns.length > 0 && Array.isArray(snapshot.rows) && snapshot.rows.length > 0) {
    const cols: { key: string; label: string }[] = [];
    for (const col of snapshot.columns) {
      if (typeof col === 'string' && col !== '') cols.push({ key: col, label: col });
      else if (isPlainObject(col) && typeof col.key === 'string' && col.key !== '') {
        cols.push({ key: col.key, label: typeof col.label === 'string' && col.label !== '' ? col.label : col.key });
      } else {
        return undefined;
      }
    }
    const rows: string[][] = [];
    for (const row of snapshot.rows) {
      if (Array.isArray(row)) {
        rows.push(cols.map((_, idx) => formatScalar(row[idx]) ?? '—'));
      } else if (isPlainObject(row)) {
        rows.push(cols.map(({ key }) => formatScalar(row[key]) ?? '—'));
      } else {
        return undefined;
      }
    }
    return withOptionalTitle(title, level, gfmTable(cols.map(col => col.label), rows));
  }

  // 2. KPI / metric strip snapshots: `{ items: [{ label, value, unit?, change? }] }`.
  if (Array.isArray(snapshot.items) && snapshot.items.length > 0
    && snapshot.items.every(item => isPlainObject(item) && typeof item.label === 'string' && item.value !== undefined)) {
    const items = snapshot.items as readonly Readonly<Record<string, unknown>>[];
    const hasChange = items.some(item => item.change !== undefined);
    const headers = hasChange ? ['Metric', 'Value', 'Change'] : ['Metric', 'Value'];
    const rows = items.map(item => {
      const value = formatScalar(item.unit !== undefined && typeof item.unit === 'string' ? { value: item.value, unit: item.unit } : item.value) ?? '—';
      if (!hasChange) return [item.label as string, value];
      const change = formatScalar(item.change) ?? '—';
      return [item.label as string, value, change];
    });
    return withOptionalTitle(title, level, gfmTable(headers, rows));
  }

  // 3. Key-value summary snapshots: `{ entries: [{ label, value }] }`.
  if (Array.isArray(snapshot.entries) && snapshot.entries.length > 0
    && snapshot.entries.every(entry => isPlainObject(entry) && typeof entry.label === 'string' && entry.value !== undefined)) {
    const entries = snapshot.entries as readonly Readonly<Record<string, unknown>>[];
    const rows = entries.map(entry => [entry.label as string, formatScalar(entry.value) ?? '—']);
    return withOptionalTitle(title, level, gfmTable(['Field', 'Value'], rows));
  }

  // 4. Generic record arrays: `{ rows: [{ ...scalarFields }] }`.
  if (Array.isArray(snapshot.rows) && snapshot.rows.length > 0 && snapshot.rows.every(isPlainObject)) {
    const rowObjects = snapshot.rows as readonly Readonly<Record<string, unknown>>[];
    const keys: string[] = [];
    for (const row of rowObjects) {
      for (const [key, val] of Object.entries(row)) {
        if (!keys.includes(key) && formatScalar(val) !== undefined) keys.push(key);
      }
    }
    if (keys.length === 0) return undefined;
    const rows = rowObjects.map(row => keys.map(key => formatScalar(row[key]) ?? '—'));
    return withOptionalTitle(title, level, gfmTable(keys, rows));
  }

  return undefined;
}

function resolveBlockContext(
  report: ReportMarkdownInput,
  blockId: string,
  kind: string,
  emphasis: 'primary' | 'compact',
): ReportBlockMarkdownContext | undefined {
  if (report.record !== undefined) {
    const binding = Object.hasOwn(report.record.bindings, blockId) ? report.record.bindings[blockId] : undefined;
    if (binding === undefined || binding.status !== 'ready') return undefined;
    const componentEntry = Object.entries(report.record.hostBoundByComponentId)
      .find(([, identity]) => identity.bindingName === blockId);
    const drawn = componentEntry === undefined
      ? undefined
      : report.record.components.find(component => component.id === componentEntry[0]);
    const title = drawn !== undefined && typeof drawn.title === 'string' ? drawn.title : undefined;
    return {
      blockId,
      kind,
      emphasis,
      catalogId: binding.catalogId,
      component: binding.componentType,
      ...(title === undefined ? {} : { title }),
      snapshot: binding.snapshotRoot,
    };
  }
  if (report.surface?.kind === 'surface') {
    const surface = report.surface.createSurface.createSurface;
    const { bindings, status } = surface.dataModel;
    if (!Object.hasOwn(bindings, blockId)) return undefined;
    const targetPath = `/bindings/${blockId}`;
    const drawn = surface.components.find(component =>
      Object.values(component).some(value => isPlainObject(value) && value['@path'] === targetPath),
    );
    if (drawn === undefined || typeof drawn.id !== 'string') return undefined;
    const blockStatus = Object.hasOwn(status, drawn.id) ? status[drawn.id] : undefined;
    if (blockStatus !== 'ready') return undefined;
    const catalogId = typeof drawn['@catalogId'] === 'string' ? drawn['@catalogId'] : undefined;
    const component = typeof drawn.component === 'string' ? drawn.component : undefined;
    const title = typeof drawn.title === 'string' ? drawn.title : undefined;
    return {
      blockId,
      kind,
      emphasis,
      ...(catalogId === undefined ? {} : { catalogId }),
      ...(component === undefined ? {} : { component }),
      ...(title === undefined ? {} : { title }),
      snapshot: bindings[blockId],
    };
  }
  return undefined;
}

/**
 * A report as Markdown (Notion pages, 飞书 and 钉钉 documents): walks the stored layout spec in document order and
 * renders ready Host-bound data blocks via an optional domain renderer or deterministic GFM tables.
 */
export function reportMarkdown(report: ReportMarkdownInput, options?: ReportMarkdownOptions): { title: string; markdown: string } {
  const { spec } = report;
  const elements = new Map(spec.elements.map(element => [element.id, element]));
  const blocksById = new Map(spec.blocks.map(block => [block.blockId, block]));
  const sections: string[] = [];
  const walk = (id: string, level: number) => {
    const node = elements.get(id)!;
    const heading = '#'.repeat(Math.min(level, 4));
    switch (node.type) {
      case 'report_root':
        if (node.props.subtitle) sections.push(literal(node.props.subtitle));
        break;
      case 'section':
        sections.push(`${heading} ${literal(node.props.heading)}`);
        if (node.props.description) sections.push(literal(node.props.description));
        level++;
        break;
      case 'tab_panel':
        sections.push(`${heading} ${literal(node.props.label)}`);
        level++;
        break;
      case 'narrative':
        sections.push(node.props.markdown);
        break;
      case 'callout':
        if (node.props.title) sections.push(`${heading} ${literal(node.props.title)}`);
        sections.push(node.props.body);
        break;
      case 'data_block': {
        const specBlock = blocksById.get(node.props.blockId);
        if (specBlock !== undefined) {
          const context = resolveBlockContext(report, node.props.blockId, specBlock.kind, node.props.emphasis);
          if (context !== undefined) {
            const custom = options?.renderBlock?.(context);
            const rendered = custom !== undefined ? custom : defaultDataBlockMarkdown(context, level);
            if (rendered !== undefined && rendered.trim() !== '') sections.push(rendered.trim());
          }
        }
        break;
      }
    }
    if ('children' in node) for (const child of node.children) walk(child, level);
  };
  const root = elements.get(spec.root)!;
  if (root.type !== 'report_root') throw new Error('Report has no root');
  walk(root.id, 2);
  return { title: root.props.title, markdown: sections.join('\n\n') };
}
