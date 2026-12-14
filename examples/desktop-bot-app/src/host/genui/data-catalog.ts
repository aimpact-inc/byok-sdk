import type { DomainComponentAdapter, EvidenceNumber } from '@aimpact-inc/gen-ui-host';
import {
  DATA_CATALOG, DATA_CATALOG_ID, DATA_TABLE_COMPONENT, validateDataTableSnapshot,
  type DataTableSnapshot,
} from '../../widgets/data-table.ts';

export { DATA_CATALOG, DATA_CATALOG_ID, DATA_TABLE_COMPONENT };
export type { DataTableSnapshot };

/** A bare numeric/amount string must never be treated as an exempt identifier token (prevents negative-amount bypass). */
const BARE_NUMERIC_RE = /^[+-]?\d+(?:[.,]\d+)*%?$/;

/** Extracts numeric evidence strictly from Host-typed `number`, `percent`, and `currency` columns. */
export function extractDataTableEvidence(snapshot: DataTableSnapshot): EvidenceNumber[] {
  const evidence: EvidenceNumber[] = [];
  const numericColumns = snapshot.columns.filter(
    column => column.type === 'number' || column.type === 'percent' || column.type === 'currency',
  );
  for (const row of snapshot.rows) {
    for (const column of numericColumns) {
      const value = row[column.key];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      evidence.push({ value, unit: column.type === 'percent' ? 'percent' : 'plain' });
    }
  }
  return evidence;
}

/**
 * Extracts exact bound identifier tokens strictly from Host-typed `identifier` columns.
 * Used for exact-token narrative exemption (e.g. `CTR-1001`) without global hyphen-regex exemption.
 */
export function extractDataTableIdentifiers(snapshot: DataTableSnapshot): readonly string[] {
  const identifiers = new Set<string>();
  const idColumns = snapshot.columns.filter(column => column.type === 'identifier');
  for (const row of snapshot.rows) {
    for (const column of idColumns) {
      const raw = row[column.key];
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (trimmed === '' || BARE_NUMERIC_RE.test(trimmed)) continue;
      identifiers.add(trimmed);
    }
  }
  return [...identifiers];
}

/** Host-bound gen-ui domain adapter for `aimpact-inc/byok/data/v1#DataTable`. */
export const DATA_TABLE_ADAPTER: DomainComponentAdapter & {
  readonly boundIdentifiers: (snapshot: unknown) => readonly string[];
} = {
  validateSnapshot(raw: unknown) {
    const result = validateDataTableSnapshot(raw);
    return result.ok
      ? { ok: true }
      : { ok: false, error: result.issues.map(issue => `${issue.path}: ${issue.message}`).join('; ') };
  },
  deriveStatus(snapshot: unknown) {
    const parsed = validateDataTableSnapshot(snapshot);
    if (!parsed.ok) return 'failed';
    // An explicitly empty verified table (`rows: []`) is still a valid, reviewable report source.
    return 'ready';
  },
  extractEvidence(snapshot: unknown) {
    const parsed = validateDataTableSnapshot(snapshot);
    return parsed.ok ? extractDataTableEvidence(parsed.value) : [];
  },
  boundIdentifiers(snapshot: unknown) {
    const parsed = validateDataTableSnapshot(snapshot);
    return parsed.ok ? extractDataTableIdentifiers(parsed.value) : [];
  },
};
