import type { RendererReadEnvelope } from '@aimpact-inc/gen-ui-host';
import type { ReportRecord } from '../host/store/types.ts';
import { DATA_CATALOG_ID, DATA_TABLE_COMPONENT, formatDataTableProvenance, projectDataTable } from './data-table.ts';

const literal = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/[\\*`_~\[\]<>|]/g, '\\$&');
const cell = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');

export interface ReportBlockMarkdownContext {
  readonly sourceId: string;
  readonly kind: string;
  readonly elementType: 'data_block' | 'table';
  readonly emphasis: 'primary' | 'compact';
  readonly columns?: readonly string[];
  readonly catalogId?: string;
  readonly component?: string;
  readonly title?: string;
  readonly snapshot: unknown;
}

/**
 * Optional domain-supplied Markdown renderer for one ready Host-bound report source.
 * Return `undefined` to fall back to built-in formatting.
 */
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
 * Deterministic Markdown projection for structured non-`DataTable` Host-bound `data_block` snapshots
 * (custom tables, KPI strips, and key-value lists). Non-tabular snapshots (such as chart series) return `undefined`.
 */
function defaultDataBlockMarkdown(context: ReportBlockMarkdownContext, level: number): string | undefined {
  const { snapshot } = context;
  if (!isPlainObject(snapshot)) return undefined;
  const title = context.title ?? (typeof snapshot.title === 'string' ? snapshot.title : undefined);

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

  if (Array.isArray(snapshot.entries) && snapshot.entries.length > 0
    && snapshot.entries.every(entry => isPlainObject(entry) && typeof entry.label === 'string' && entry.value !== undefined)) {
    const entries = snapshot.entries as readonly Readonly<Record<string, unknown>>[];
    const rows = entries.map(entry => [entry.label as string, formatScalar(entry.value) ?? '—']);
    return withOptionalTitle(title, level, gfmTable(['Field', 'Value'], rows));
  }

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

function renderDataTableMarkdown(context: ReportBlockMarkdownContext, level: number): string {
  const projected = projectDataTable(context.snapshot, context.columns, context.title);
  if (!projected.ok) {
    throw new Error(
      projected.reason === 'unknown_column'
        ? `Table source ${context.sourceId} references unknown column(s): ${(projected.missingColumns ?? []).join(', ')}`
        : `Table source ${context.sourceId} snapshot is invalid`,
    );
  }
  const { table } = projected;
  const headers = table.header.map(header => header.text);
  const rows = table.rows.length > 0
    ? table.rows.map(row => row.map(entry => entry.text))
    : [headers.map((_, index) => (index === 0 ? '—' : ''))];
  const provenance = formatDataTableProvenance(table.source, table.asOf);
  const parts = [gfmTable(headers, rows)];
  if (table.rows.length === 0) parts.push('_No rows._');
  if (provenance !== '') parts.push(`_Source: ${literal(provenance)}_`);
  return withOptionalTitle(table.title || undefined, level, parts.join('\n\n'));
}

function resolveSourceContext(
  report: ReportMarkdownInput,
  sourceId: string,
  kind: string,
  elementType: 'data_block' | 'table',
  emphasis: 'primary' | 'compact',
  columns: readonly string[] | undefined,
  specTitle: string | undefined,
): { readonly status: 'ready'; readonly context: ReportBlockMarkdownContext } | { readonly status: 'unavailable' } {
  if (report.record !== undefined) {
    const binding = Object.hasOwn(report.record.bindings, sourceId) ? report.record.bindings[sourceId] : undefined;
    if (binding === undefined || binding.status !== 'ready') return { status: 'unavailable' };
    const componentEntry = Object.entries(report.record.hostBoundByComponentId)
      .find(([, identity]) => identity.bindingName === sourceId);
    const drawn = componentEntry === undefined
      ? undefined
      : report.record.components.find(component => component.id === componentEntry[0]);
    const title = specTitle ?? (drawn !== undefined && typeof drawn.title === 'string' ? drawn.title : undefined);
    return {
      status: 'ready',
      context: {
        sourceId,
        kind,
        elementType,
        emphasis,
        ...(columns === undefined ? {} : { columns }),
        catalogId: binding.catalogId,
        component: binding.componentType,
        ...(title === undefined ? {} : { title }),
        snapshot: binding.snapshotRoot,
      },
    };
  }
  if (report.surface?.kind === 'surface') {
    const surface = report.surface.createSurface.createSurface;
    const { bindings, status } = surface.dataModel;
    if (!Object.hasOwn(bindings, sourceId)) return { status: 'unavailable' };
    const targetPath = `/bindings/${sourceId}`;
    const drawn = surface.components.find(component =>
      Object.values(component).some(value => isPlainObject(value) && value['@path'] === targetPath),
    );
    if (drawn === undefined || typeof drawn.id !== 'string') return { status: 'unavailable' };
    const blockStatus = Object.hasOwn(status, drawn.id) ? status[drawn.id] : undefined;
    if (blockStatus !== 'ready') return { status: 'unavailable' };
    const catalogId = typeof drawn['@catalogId'] === 'string' ? drawn['@catalogId'] : undefined;
    const component = typeof drawn.component === 'string' ? drawn.component : undefined;
    const title = specTitle ?? (typeof drawn.title === 'string' ? drawn.title : undefined);
    return {
      status: 'ready',
      context: {
        sourceId,
        kind,
        elementType,
        emphasis,
        ...(columns === undefined ? {} : { columns }),
        ...(catalogId === undefined ? {} : { catalogId }),
        ...(component === undefined ? {} : { component }),
        ...(title === undefined ? {} : { title }),
        snapshot: bindings[sourceId],
      },
    };
  }
  return { status: 'unavailable' };
}

/**
 * A `dynamic_report.v2` report as Markdown (Notion pages, 飞书 and 钉钉 documents, local saves):
 * walks the stored layout spec in document order and renders Host-bound `table` elements from the exact pinned
 * `DataTableSnapshot` and selected `columns` order (preserving empty tables, special characters, and source provenance).
 * Non-tabular `data_block` sources delegate to an optional domain `renderSource`.
 */
export function reportMarkdown(report: ReportMarkdownInput, options?: ReportMarkdownOptions): { title: string; markdown: string } {
  const { spec } = report;
  const elements = new Map(spec.elements.map(element => [element.id, element]));
  const sourcesById = new Map(spec.sources.map(source => [source.sourceId, source]));
  const hasBindings = report.record !== undefined || report.surface !== undefined;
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
      case 'table': {
        const specSource = sourcesById.get(node.props.sourceId);
        if (specSource === undefined) {
          throw new Error(`Table element ${node.id} references unknown source ${node.props.sourceId}`);
        }
        const resolved = resolveSourceContext(
          report,
          node.props.sourceId,
          specSource.kind,
          'table',
          node.props.emphasis ?? 'primary',
          node.props.columns,
          node.props.title,
        );
        if (resolved.status !== 'ready') {
          if (hasBindings) {
            throw new Error(`Table source ${node.props.sourceId} is unavailable for Markdown export`);
          }
          break;
        }
        const custom = options?.renderBlock?.(resolved.context);
        if (custom !== undefined) {
          if (custom.trim() !== '') sections.push(custom.trim());
        } else if (
          resolved.context.catalogId === DATA_CATALOG_ID
          || resolved.context.component === DATA_TABLE_COMPONENT
        ) {
          sections.push(renderDataTableMarkdown(resolved.context, level));
        } else {
          throw new Error(`Table source ${node.props.sourceId} uses unsupported component ${resolved.context.component ?? 'unknown'}`);
        }
        break;
      }
      case 'data_block': {
        const specSource = sourcesById.get(node.props.sourceId);
        if (specSource === undefined) break;
        const resolved = resolveSourceContext(
          report,
          node.props.sourceId,
          specSource.kind,
          'data_block',
          node.props.emphasis,
          undefined,
          undefined,
        );
        if (resolved.status === 'ready') {
          const custom = options?.renderBlock?.(resolved.context);
          if (custom !== undefined) {
            if (custom.trim() !== '') sections.push(custom.trim());
          } else if (resolved.context.catalogId === DATA_CATALOG_ID && resolved.context.component === DATA_TABLE_COMPONENT) {
            sections.push(renderDataTableMarkdown(resolved.context, level));
          } else {
            const rendered = defaultDataBlockMarkdown(resolved.context, level);
            if (rendered !== undefined && rendered.trim() !== '') sections.push(rendered.trim());
          }
        }
        break;
      }
    }
    if ('children' in node) for (const child of node.children) walk(child, level);
  };

  const root = elements.get(spec.root);
  if (root?.type !== 'report_root') throw new Error('Report has no root');
  walk(root.id, 2);
  return { title: root.props.title, markdown: sections.join('\n\n') };
}
