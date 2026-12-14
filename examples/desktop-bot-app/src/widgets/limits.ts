/**
 * The size limits of widget spec v1 (ADR-053 D6, D7). A number may change here with its fixture; changing `argsBytes`
 * or `itemBytes` needs an ADR revision. The Host store enforces the per-Turn quotas `widgetsPerTurn`, `reportsPerTurn`
 * and `reportPatchesPerTurn` (ADR-056 O9); gen-ui enforces `itemBytes` and the revs per item (`genui/config.ts`). A finance snapshot's bounds are fin-ui's `FIN_UI_LIMITS`. The report layout limits are L1's `REPORT_LIMITS`; `REPORT_LIMITS.maxSources` must stay at or
 * below `widgetsPerTurn`, because each report block cites one widget of its Turn (ADR-056 D6).
 */
export const WIDGET_LIMITS = {
  argsBytes: 32 * 1024,
  itemBytes: 64 * 1024,
  widgetsPerTurn: 8,
  revsPerWidget: 100,
  reportsPerTurn: 1,
  reportPatchesPerTurn: 4,
  revsPerReport: 100,
  issues: 20,

  /** Containers on one path of the arguments; the arguments object itself is 1. */
  jsonDepth: 8,
  blocks: 16,
  tabs: 6,
  tableRows: 50,
  tableColumns: 8,
  listItems: 50,
  keyValueRows: 30,
  options: 12,
  formFields: 12,
  badges: 12,
  links: 12,
  tiles: { min: 2, max: 4 },

  labelChars: 120,
  cellChars: 200,
  markdownChars: 4000,
  actionLabelChars: 40,
  identifierChars: 64,
  urlChars: 2048,
} as const;
