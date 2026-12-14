/**
 * Pure, QuickJS-portable contract and projection for the desktop built-in Host-bound generic table catalog
 * (`aimpact-inc/byok/data/v1`, component `DataTable`).
 *
 * Shared by the desktop Host (`src/host/genui/data-catalog.ts`), Markdown exports (`src/widgets/report-markdown.ts`),
 * and the NSH renderer (`nsh-app/src/features/conversation/genui/`), so on-screen rendering, Data tab, Markdown, CSV,
 * and HTML/Print all project the exact same pinned snapshot, column order, formatting, and source provenance.
 * Zero Node or `fin-ui` imports.
 */

export const DATA_CATALOG_ID = 'aimpact-inc/byok/data/v1' as const;
export const DATA_TABLE_COMPONENT = 'DataTable' as const;

/**
 * Single source of truth for the A2UI v1.0 generic data table catalog (`aimpact-inc/byok/data/v1`).
 * Shared by the desktop Host (`registerCatalog`) and the NSH renderer (`CatalogRegistry.register`).
 */
export const DATA_CATALOG = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://github.com/aimpact-inc/byok-sdk/catalog/data.json',
  protocolVersion: '1.0',
  title: 'BYOK generic data catalog',
  description: 'Host-bound generic tabular components. Rows, column types, units, and source provenance live in the Host-pinned snapshot.',
  catalogId: DATA_CATALOG_ID,
  components: {
    [DATA_TABLE_COMPONENT]: {
      type: 'object',
      description: 'Host-bound generic tabular view whose rows, types, units, and provenance come exclusively from a pinned snapshot.',
      metadata: {
        extensions: {
          com_aimpact_genui: {
            hostBound: true,
            dataProp: 'snapshot',
            evidence: [],
            citable: true,
            asOf: '/asOf',
          },
        },
      },
      properties: {
        component: { const: DATA_TABLE_COMPONENT },
        snapshot: { $ref: 'common_types.json#/$defs/DataBinding' },
        columns: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 64 },
          minItems: 1,
          maxItems: 16,
          uniqueItems: true,
          description: 'Selected column keys, in display order. Each names a column of the bound snapshot.',
        },
        title: {
          type: 'string',
          minLength: 1,
          description: 'Plain table title written by the model.',
        },
        layout: {
          type: 'string',
          enum: ['compact', 'full'],
          description: 'Requested layout density.',
        },
        visibleWhen: { $ref: '#/$defs/VisibleWhen' },
      },
      required: ['component', 'snapshot', 'columns'],
      additionalProperties: false,
    },
  },
  $defs: {
    anyComponent: {
      oneOf: [{ $ref: `#/components/${DATA_TABLE_COMPONENT}` }],
      discriminator: { propertyName: 'component' },
    },
    anyFunction: {
      not: {},
    },
    VisibleWhen: {
      type: 'object',
      description: 'Shows the component only while the FilterBar whose filterId equals `filter` has one of the values in `in`. Copy this schema byte-for-byte into a catalog\'s $defs.VisibleWhen.',
      properties: {
        filter: { type: 'string', minLength: 1 },
        in: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
        },
      },
      required: ['filter', 'in'],
      additionalProperties: false,
    },
  },
} as const;

export const DATA_COLUMN_TYPES = ['text', 'number', 'percent', 'currency', 'date', 'identifier'] as const;
export type DataColumnType = (typeof DATA_COLUMN_TYPES)[number];

export interface DataTableColumnSchema {
  readonly key: string;
  readonly label: string;
  readonly type: DataColumnType;
  readonly unit?: string;
  readonly currency?: string;
  readonly align?: 'start' | 'end';
}

export interface DataTableSourceInfo {
  readonly label: string;
  readonly ref?: string;
}

export type DataTableCellValue = string | number | boolean | null;

export interface DataTableSnapshot {
  readonly asOf: string;
  readonly title?: string;
  readonly source?: DataTableSourceInfo;
  readonly columns: readonly DataTableColumnSchema[];
  readonly rows: readonly Readonly<Record<string, DataTableCellValue>>[];
}

export interface ProjectedDataCell {
  readonly text: string;
  readonly numeric?: boolean;
  readonly wide?: boolean;
  /** Unscaled numeric figure from a Host-typed numeric column (for CSV formulas/spreadsheets). */
  readonly value?: number;
}

export interface ProjectedDataTable {
  readonly title: string;
  readonly columns: readonly DataTableColumnSchema[];
  readonly header: readonly ProjectedDataCell[];
  readonly rows: readonly (readonly ProjectedDataCell[])[];
  readonly asOf: string;
  readonly source?: DataTableSourceInfo;
}

export interface SnapshotValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type DataTableValidationResult =
  | { readonly ok: true; readonly value: DataTableSnapshot }
  | { readonly ok: false; readonly issues: readonly SnapshotValidationIssue[] };

export type DataTableProjectionResult =
  | { readonly ok: true; readonly table: ProjectedDataTable }
  | { readonly ok: false; readonly reason: 'invalid_snapshot' | 'unknown_column'; readonly missingColumns?: readonly string[] };

const COLUMN_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const NUMERIC_COLUMN_TYPES: ReadonlySet<DataColumnType> = new Set(['number', 'percent', 'currency']);
const COLUMN_TYPE_SET: ReadonlySet<string> = new Set(DATA_COLUMN_TYPES);
const TOP_KEYS: ReadonlySet<string> = new Set(['asOf', 'title', 'source', 'columns', 'rows']);
const COLUMN_KEYS: ReadonlySet<string> = new Set(['key', 'label', 'type', 'unit', 'currency', 'align']);
const SOURCE_KEYS: ReadonlySet<string> = new Set(['label', 'ref']);

export const DATA_TABLE_LIMITS = {
  maxColumns: 32,
  maxRows: 200,
  maxAsOfChars: 64,
  maxTitleChars: 120,
  maxLabelChars: 80,
  maxSourceLabelChars: 120,
  maxSourceRefChars: 200,
  maxUnitChars: 24,
  maxCurrencyChars: 16,
  maxIdentifierChars: 120,
  maxDateChars: 64,
  maxTextChars: 500,
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function nonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

/** Validates a Host-owned `DataTableSnapshot` strictly (no undeclared keys, Host-typed columns & cells). */
export function validateDataTableSnapshot(raw: unknown): DataTableValidationResult {
  const issues: SnapshotValidationIssue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '', message: 'DataTable snapshot must be a plain object' }] };
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) issues.push({ path: `/${key}`, message: `Unknown field ${key}` });
  }
  if (!nonEmptyString(raw.asOf, DATA_TABLE_LIMITS.maxAsOfChars)) {
    issues.push({ path: '/asOf', message: 'asOf must be a non-empty string' });
  }
  if (raw.title !== undefined && !nonEmptyString(raw.title, DATA_TABLE_LIMITS.maxTitleChars)) {
    issues.push({ path: '/title', message: 'title must be a non-empty string' });
  }
  if (raw.source !== undefined) {
    if (!isPlainObject(raw.source)) {
      issues.push({ path: '/source', message: 'source must be an object' });
    } else {
      for (const key of Object.keys(raw.source)) {
        if (!SOURCE_KEYS.has(key)) issues.push({ path: `/source/${key}`, message: `Unknown source field ${key}` });
      }
      if (!nonEmptyString(raw.source.label, DATA_TABLE_LIMITS.maxSourceLabelChars)) {
        issues.push({ path: '/source/label', message: 'source.label must be a non-empty string' });
      }
      if (raw.source.ref !== undefined && !nonEmptyString(raw.source.ref, DATA_TABLE_LIMITS.maxSourceRefChars)) {
        issues.push({ path: '/source/ref', message: 'source.ref must be a non-empty string' });
      }
    }
  }

  const columnsByKey = new Map<string, DataTableColumnSchema>();
  const validColumns: DataTableColumnSchema[] = [];
  if (!Array.isArray(raw.columns) || raw.columns.length < 1 || raw.columns.length > DATA_TABLE_LIMITS.maxColumns) {
    issues.push({ path: '/columns', message: `columns must have 1 to ${DATA_TABLE_LIMITS.maxColumns} entries` });
  } else {
    for (const [i, col] of raw.columns.entries()) {
      if (!isPlainObject(col)) {
        issues.push({ path: `/columns/${i}`, message: 'column must be an object' });
        continue;
      }
      for (const key of Object.keys(col)) {
        if (!COLUMN_KEYS.has(key)) issues.push({ path: `/columns/${i}/${key}`, message: `Unknown column field ${key}` });
      }
      if (typeof col.key !== 'string' || !COLUMN_KEY_RE.test(col.key)) {
        issues.push({ path: `/columns/${i}/key`, message: 'column.key must match identifier pattern' });
      } else if (columnsByKey.has(col.key)) {
        issues.push({ path: `/columns/${i}/key`, message: `Duplicate column key ${col.key}` });
      }
      if (!nonEmptyString(col.label, DATA_TABLE_LIMITS.maxLabelChars)) {
        issues.push({ path: `/columns/${i}/label`, message: 'column.label must be a non-empty string' });
      }
      if (typeof col.type !== 'string' || !COLUMN_TYPE_SET.has(col.type)) {
        issues.push({ path: `/columns/${i}/type`, message: `column.type must be one of ${DATA_COLUMN_TYPES.join(', ')}` });
      }
      if (col.unit !== undefined && !nonEmptyString(col.unit, DATA_TABLE_LIMITS.maxUnitChars)) {
        issues.push({ path: `/columns/${i}/unit`, message: 'column.unit must be a non-empty string' });
      }
      if (col.currency !== undefined && !nonEmptyString(col.currency, DATA_TABLE_LIMITS.maxCurrencyChars)) {
        issues.push({ path: `/columns/${i}/currency`, message: 'column.currency must be a non-empty string' });
      }
      if (col.align !== undefined && col.align !== 'start' && col.align !== 'end') {
        issues.push({ path: `/columns/${i}/align`, message: 'column.align must be start or end' });
      }
      if (typeof col.key === 'string' && COLUMN_KEY_RE.test(col.key) && !columnsByKey.has(col.key)
        && typeof col.type === 'string' && COLUMN_TYPE_SET.has(col.type)
        && nonEmptyString(col.label, DATA_TABLE_LIMITS.maxLabelChars)) {
        const schema: DataTableColumnSchema = {
          key: col.key,
          label: col.label,
          type: col.type as DataColumnType,
          ...(typeof col.unit === 'string' ? { unit: col.unit } : {}),
          ...(typeof col.currency === 'string' ? { currency: col.currency } : {}),
          ...(col.align === 'start' || col.align === 'end' ? { align: col.align } : {}),
        };
        columnsByKey.set(schema.key, schema);
        validColumns.push(schema);
      }
    }
  }

  if (!Array.isArray(raw.rows) || raw.rows.length > DATA_TABLE_LIMITS.maxRows) {
    issues.push({ path: '/rows', message: `rows must be an array of at most ${DATA_TABLE_LIMITS.maxRows} entries` });
  } else {
    for (const [r, row] of raw.rows.entries()) {
      if (!isPlainObject(row)) {
        issues.push({ path: `/rows/${r}`, message: 'row must be a plain object' });
        continue;
      }
      for (const [key, value] of Object.entries(row)) {
        const column = columnsByKey.get(key);
        if (column === undefined) {
          issues.push({ path: `/rows/${r}/${key}`, message: `Unknown column key ${key}` });
          continue;
        }
        if (value === null || value === undefined) continue;
        switch (column.type) {
          case 'number':
          case 'percent':
          case 'currency':
            if (typeof value !== 'number' || !Number.isFinite(value)) {
              issues.push({ path: `/rows/${r}/${key}`, message: `Expected finite number for ${column.type} column ${key}` });
            }
            break;
          case 'identifier':
            if (!nonEmptyString(value, DATA_TABLE_LIMITS.maxIdentifierChars)) {
              issues.push({ path: `/rows/${r}/${key}`, message: `Expected non-empty string for identifier column ${key}` });
            }
            break;
          case 'date':
            if (!nonEmptyString(value, DATA_TABLE_LIMITS.maxDateChars)) {
              issues.push({ path: `/rows/${r}/${key}`, message: `Expected non-empty string for date column ${key}` });
            }
            break;
          case 'text':
            if (typeof value !== 'string' && typeof value !== 'boolean') {
              issues.push({ path: `/rows/${r}/${key}`, message: `Expected string or boolean for text column ${key}` });
            } else if (typeof value === 'string' && value.length > DATA_TABLE_LIMITS.maxTextChars) {
              issues.push({ path: `/rows/${r}/${key}`, message: `Text cell exceeds ${DATA_TABLE_LIMITS.maxTextChars} characters` });
            }
            break;
        }
      }
      if (issues.length >= 20) break;
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      asOf: raw.asOf as string,
      ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
      ...(raw.source !== undefined ? {
        source: {
          label: (raw.source as Record<string, unknown>).label as string,
          ...(typeof (raw.source as Record<string, unknown>).ref === 'string'
            ? { ref: (raw.source as Record<string, unknown>).ref as string }
            : {}),
        },
      } : {}),
      columns: validColumns,
      rows: (raw.rows as Record<string, DataTableCellValue>[]).map(row =>
        Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)),
      ),
    },
  };
}

export function isNumericColumn(column: DataTableColumnSchema): boolean {
  return column.align === 'end' || (column.align === undefined && NUMERIC_COLUMN_TYPES.has(column.type));
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  // Deterministic locale-independent formatting (thousands separators on integers >= 1000).
  const [intPart, fracPart] = String(value).split('.');
  const formattedInt = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fracPart === undefined ? formattedInt : `${formattedInt}.${fracPart}`;
}

/** Deterministic cell projection for one Host-typed column value. */
export function formatDataTableCell(value: DataTableCellValue | undefined, column: DataTableColumnSchema): ProjectedDataCell {
  const numeric = isNumericColumn(column);
  if (value === null || value === undefined || (typeof value === 'string' && value === '')) {
    return { text: '—', ...(numeric ? { numeric: true } : {}) };
  }
  switch (column.type) {
    case 'percent': {
      const n = value as number;
      return { text: `${formatNumber(n)}%`, numeric: true, value: n };
    }
    case 'currency': {
      const n = value as number;
      const prefix = column.currency ? `${column.currency} ` : '';
      const suffix = column.unit ? ` ${column.unit}` : '';
      return { text: `${prefix}${formatNumber(n)}${suffix}`, numeric: true, value: n };
    }
    case 'number': {
      const n = value as number;
      const suffix = column.unit ? ` ${column.unit}` : '';
      return { text: `${formatNumber(n)}${suffix}`, numeric: true, value: n };
    }
    case 'identifier':
    case 'date': {
      const s = String(value);
      return { text: s, ...(numeric ? { numeric: true } : {}) };
    }
    case 'text': {
      const s = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value);
      return { text: s, ...(numeric ? { numeric: true } : {}), ...(s.length > 32 ? { wide: true } : {}) };
    }
  }
}

/** Formats source provenance (`label` + optional `ref`) and `asOf` consistently across UI, Markdown, CSV, and HTML. */
export function formatDataTableProvenance(source: DataTableSourceInfo | undefined, asOf: string): string {
  const parts: string[] = [];
  if (source !== undefined) {
    parts.push(source.ref ? `${source.label} (${source.ref})` : source.label);
  }
  if (asOf !== '') {
    parts.push(asOf);
  }
  return parts.join(' · ');
}

/**
 * Projects a validated `DataTableSnapshot` against optional ordered `selectedColumns`.
 * Refuses missing/unknown column keys or invalid snapshots explicitly — never returns blank success.
 */
export function projectDataTable(
  rawSnapshot: unknown,
  selectedColumns?: readonly string[],
  titleOverride?: string,
): DataTableProjectionResult {
  const validated = validateDataTableSnapshot(rawSnapshot);
  if (!validated.ok) return { ok: false, reason: 'invalid_snapshot' };
  const snapshot = validated.value;
  const byKey = new Map(snapshot.columns.map(column => [column.key, column]));

  let ordered: DataTableColumnSchema[];
  if (selectedColumns !== undefined) {
    if (selectedColumns.length === 0) return { ok: false, reason: 'unknown_column', missingColumns: [] };
    const missing = selectedColumns.filter(key => !byKey.has(key));
    if (missing.length > 0) return { ok: false, reason: 'unknown_column', missingColumns: missing };
    ordered = selectedColumns.map(key => byKey.get(key)!);
  } else {
    ordered = [...snapshot.columns];
  }

  return {
    ok: true,
    table: {
      title: titleOverride !== undefined && titleOverride.trim() !== '' ? titleOverride : (snapshot.title ?? ''),
      columns: ordered,
      header: ordered.map(column => ({
        text: column.label,
        ...(isNumericColumn(column) ? { numeric: true } : {}),
      })),
      rows: snapshot.rows.map(row => ordered.map(column => formatDataTableCell(row[column.key], column))),
      asOf: snapshot.asOf,
      ...(snapshot.source === undefined ? {} : { source: snapshot.source }),
    },
  };
}
