import {
  CATALOG_COMPONENTS, FINANCE_NUMBER_UNITS, financeAdapters, subjectCodeExemption, type CatalogComponent, type EvidenceNumber,
} from '@aimpact-inc/fin-ui-spec/adapters';
import {
  createNumberComparator, createPresentationPolicy, DEFAULT_LAYOUT_COMPONENTS, createReportNumberCheckHook, snapshotValidatorKey,
  type BindingResolver, type CheckTextHook, type DomainComponentAdapter, type HostItemConfig, type Presentation, type PresentationPolicy,
} from '@aimpact-inc/gen-ui-host';
import { redactSecrets } from '@byok-sdk/protocol';
import { REPORT_LIMITS } from '@byok-sdk/protocol/report-layout';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import { DESKTOP_CATALOGS, FINANCE_CATALOG_ID, STANDARD_CATALOG_ID } from './catalogs.ts';

/**
 * The gen-ui item configuration of the desktop Host (ADR-068 D2-D6): one policy per presentation, the finance adapters,
 * the number comparator with fin-ui's units and subject exemption, and the app's `checkText`. Each call supplies only
 * its item id and its binding resolver.
 */

/** The finance comparator: gen-ui's generic one with fin-ui's units (`bn`, `亿`, `倍`, ...). */
const COMPARATOR = createNumberComparator({ extraUnits: FINANCE_NUMBER_UNITS });

/** The numbers a line of data-tool text shows, read with the same comparator that checks a narrative quoting it. */
function textEvidence(text: string): EvidenceNumber[] {
  return COMPARATOR.extractNumbers(text, { cited: true }).map(token => (
    token.unit === 'percent' ? { value: token.value, unit: 'percent' } : { value: token.value * token.scale, unit: 'plain' }
  ));
}

const FINANCE = financeAdapters({ textEvidence });
const financeAdapter = (component: string) =>
  Object.hasOwn(CATALOG_COMPONENTS, component) ? FINANCE[component as CatalogComponent] as unknown as {
    validateSnapshot: DomainComponentAdapter['validateSnapshot'];
    deriveStatus(snapshot: unknown): ReturnType<DomainComponentAdapter['deriveStatus']>;
    extractEvidence(snapshot: unknown): readonly EvidenceNumber[];
    subjectCodes(snapshot: unknown): readonly string[];
  } : undefined;

const ADAPTERS: ReadonlyMap<string, DomainComponentAdapter> = new Map(Object.keys(CATALOG_COMPONENTS).map(component => {
  const adapter = financeAdapter(component)!;
  return [snapshotValidatorKey(FINANCE_CATALOG_ID, component), {
    validateSnapshot: raw => adapter.validateSnapshot(raw),
    deriveStatus: snapshot => adapter.deriveStatus(snapshot),
    extractEvidence: snapshot => adapter.extractEvidence(snapshot),
  }];
}));

/** The subject codes of a finance snapshot, from the bound snapshot only (ADR-068 D3.5). */
export function snapshotSubjectCodes(component: string, snapshot: unknown): readonly string[] {
  return financeAdapter(component)?.subjectCodes(snapshot) ?? [];
}

/**
 * Narrative and own-binding numbers: fin-ui's comparator, exempting a security code only when it is the `subject` of a
 * block that the checked text draws on.
 */
const NUMBER_CHECK = createReportNumberCheckHook({
  comparator: COMPARATOR,
  exemptionForScope: scope => subjectCodeExemption(scope.sourceBlocks.flatMap(block => snapshotSubjectCodes(block.componentType, block.snapshotRoot))),
});

/** Credential shapes only, the same shapes that `redactSecrets` removes from a task failure reason. */
export const checkText: CheckTextHook = ({ text }) =>
  redactSecrets(text) === text ? { ok: true } : { ok: false, reason: 'credential' };

/** The desktop catalog policy (ADR-068 D4): no free input, no media and no filter in a card. */
const CARD_EXCLUDED = new Set(['TextField', 'Image', 'Video', 'AudioPlayer', 'FilterBar']);
const CARD_COMPONENTS = new Set([
  ...[...DESKTOP_CATALOGS.get(STANDARD_CATALOG_ID)!.components.keys()].filter(name => !CARD_EXCLUDED.has(name)).map(name => `${STANDARD_CATALOG_ID}#${name}`),
  ...Object.keys(CATALOG_COMPONENTS).map(name => `${FINANCE_CATALOG_ID}#${name}`),
]);

/** Per-Turn quotas stay with the store, which persists them; these are the per-item limits. */
export const POLICIES: Readonly<Record<Presentation, PresentationPolicy>> = {
  card: createPresentationPolicy('card', {
    allowedComponents: CARD_COMPONENTS,
    limits: { maxHostBoundBlocks: 1, maxPayloadBytes: WIDGET_LIMITS.itemBytes, maxRevsPerItem: WIDGET_LIMITS.revsPerWidget },
  }),
  report: createPresentationPolicy('report', {
    // A block whose stored snapshot fin-ui no longer accepts stays in its report as the standard `UpgradeRequired`
    // (store migration to schema 18); the report translator itself never writes one.
    reportRoles: { layout: new Set([...DEFAULT_LAYOUT_COMPONENTS, 'UpgradeRequired']) },
    limits: {
      maxHostBoundBlocks: REPORT_LIMITS.maxBlocks,
      maxPayloadBytes: REPORT_LIMITS.maxPayloadBytes,
      maxFilters: REPORT_LIMITS.maxFilters,
      maxFilterOptions: REPORT_LIMITS.maxFilterOptions,
      maxRevsPerItem: WIDGET_LIMITS.revsPerReport,
      maxAttemptsPerBlock: REPORT_LIMITS.maxAttemptsPerBlock,
      requireReadyBlock: true,
    },
  }),
};

/** The source id that the desktop resolver gives every snapshot it admits: a data tool result of the calling task. */
export const TASK_OBSERVATION_SOURCE = 'task-observation';

export function itemConfig(itemId: string, presentation: Presentation, resolver: BindingResolver): HostItemConfig {
  return {
    itemId,
    defaultCatalogId: STANDARD_CATALOG_ID,
    standardCatalogId: STANDARD_CATALOG_ID,
    catalogs: DESKTOP_CATALOGS,
    adapters: ADAPTERS,
    policy: POLICIES[presentation],
    profileEnabled: true,
    resolver,
    trustedSources: new Set([TASK_OBSERVATION_SOURCE]),
    checkText,
    numberComparator: NUMBER_CHECK,
  };
}
