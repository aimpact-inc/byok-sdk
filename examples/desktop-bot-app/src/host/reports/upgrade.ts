import type { HostItemRecord } from '@aimpact-inc/gen-ui-host';
import { translateReportSpec, type ReportLayoutSpec } from '@byok-sdk/protocol/report-layout';
import { isPlainObject } from '../../widgets/spec.ts';
import { FINANCE_CATALOG_ID, STANDARD_CATALOG_ID } from '../genui/catalogs.ts';

/**
 * A report block whose stored snapshot fin-ui no longer reads (store migration to schema 18) stays in its report as the
 * standard `UpgradeRequired`, with no binding. Its spec keeps the data block, so the migration and every later patch
 * draw the spec the same way and then put these mounts back over it.
 */

/** What an upgrade-only data block names: the catalog and component that would draw it. */
export interface UpgradeMount {
  readonly missingCatalogId: string;
  readonly missingComponent: string;
}

type Submission = { readonly components: readonly Record<string, unknown>[]; readonly bindings: Readonly<Record<string, unknown>> };

/** The block a translated data block component draws, from its `/bindings/<blockId>` snapshot path. */
export function boundBlockOf(component: Readonly<Record<string, unknown>>): string | undefined {
  const snapshot = component.snapshot;
  return isPlainObject(snapshot) && typeof snapshot['@path'] === 'string' && snapshot['@path'].startsWith('/bindings/')
    ? snapshot['@path'].slice('/bindings/'.length) : undefined;
}

/** An upgrade-only mount of a stored report, with the block that its data block element mounts in the stored spec. */
export interface StoredUpgradeMount extends UpgradeMount {
  readonly blockId: string;
}

/**
 * The upgrade-only mounts of a stored report, by component id. The translator names each data block's component, so
 * its own output maps a mount back to its block.
 */
export function upgradeMountsOf(record: HostItemRecord, spec: ReportLayoutSpec): Map<string, StoredUpgradeMount> {
  const upgraded = record.components.filter(component => component.component === 'UpgradeRequired');
  if (upgraded.length === 0) return new Map();
  // Never admitted: only the component ids and binding paths of this translation are read.
  const translated = translateReportSpec(spec, () => ({ ok: true, catalogId: FINANCE_CATALOG_ID, component: 'UpgradeRequired' }));
  if (!translated.ok) throw new Error(`The report translator refused stored block ${translated.index}: ${translated.rule}`);
  const blockOf = new Map(translated.value.components.flatMap(component => {
    const blockId = boundBlockOf(component);
    return blockId === undefined ? [] : [[component.id as string, blockId] as const];
  }));
  return new Map(upgraded.map(component => {
    const blockId = blockOf.get(component.id);
    if (blockId === undefined) throw new Error(`Stored report ${record.itemId} draws ${component.id} as UpgradeRequired, which its spec mounts no block at`);
    return [component.id, { blockId, missingCatalogId: component.missingCatalogId as string, missingComponent: component.missingComponent as string }];
  }));
}

/**
 * The stored mounts that a translated patch still draws as the same block. A patch may give an upgraded element's id
 * to an element that shows something else; that element then draws as itself, so the spec and the record agree.
 */
export function keptUpgradeMounts(submission: Submission, mounts: ReadonlyMap<string, StoredUpgradeMount>): Map<string, UpgradeMount> {
  return new Map(submission.components.flatMap(component => {
    const mount = mounts.get(component.id as string);
    return mount !== undefined && boundBlockOf(component) === mount.blockId ? [[component.id as string, mount] as const] : [];
  }));
}

/**
 * Replaces each translated data block in `mounts` by `UpgradeRequired` in place, keeping its id and `visibleWhen`, and
 * drops its binding. A citation must name a ready Host-bound block (gen-ui `citation_invalid`), so a narrative or
 * callout loses its citations of such a block, and the whole list when none is left.
 */
export function withUpgradeMounts<S extends Submission>(submission: S, mounts: ReadonlyMap<string, UpgradeMount>): S {
  if (mounts.size === 0) return submission;
  const bindings: Record<string, unknown> = { ...submission.bindings };
  const components = submission.components.map(component => {
    const mount = mounts.get(component.id as string);
    if (mount === undefined) return component;
    const blockId = boundBlockOf(component);
    if (blockId !== undefined) delete bindings[blockId];
    return {
      id: component.id, component: 'UpgradeRequired', '@catalogId': STANDARD_CATALOG_ID,
      missingCatalogId: mount.missingCatalogId, missingComponent: mount.missingComponent,
      ...(component.visibleWhen === undefined ? {} : { visibleWhen: component.visibleWhen }),
    };
  }).map(component => {
    if (!Array.isArray(component.citations)) return component;
    const citations = (component.citations as string[]).filter(cited => !mounts.has(cited));
    if (citations.length === component.citations.length) return component;
    const { citations: _dropped, ...rest } = component;
    return citations.length === 0 ? rest : { ...rest, citations };
  });
  return { ...submission, components, bindings };
}
