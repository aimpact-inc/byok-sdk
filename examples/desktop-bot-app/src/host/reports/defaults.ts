import { catalogComponentOf, FINANCE_CATALOG_ID } from '@aimpact-inc/fin-ui-spec/adapters';
import type { FinanceComponent } from '@aimpact-inc/fin-ui-spec';
import type { JsonValue } from '@byok-sdk/core';
import { BASE_PROPS, FINANCE_PROPS, isPlainObject } from '../../widgets/spec.ts';
import type { HostStore } from '../store/store.ts';
import type { ReportBlockRegistry, ReportExtensions, ReportOutlet } from './extensions.ts';

/**
 * The public app's implementations of the report extension points (ADR-056 D12). None names a product: blocks are the
 * ADR-053 finance widgets of the composing Turn, and the outlet is the Host store.
 */

/** `{ widgetId: "w<n>" }` and nothing else. */
function widgetIdOf(binding: unknown): string | undefined {
  if (!isPlainObject(binding) || Object.keys(binding).length !== 1 || typeof binding.widgetId !== 'string') return undefined;
  return /^w(?:0|[1-9][0-9]*)$/.test(binding.widgetId) ? binding.widgetId : undefined;
}

/** What a data block does not take from the cited widget's component: its identity and its binding. */
const WIDGET_OWN = new Set(['id', 'component', '@catalogId', 'snapshot']);

/**
 * The default block registry: a block cites a finance widget that `render_widget` accepted earlier in the same Turn
 * (option D). Finance components are host-bound, base components model-filled (O11). A block pins the snapshot of the
 * widget's current rev and draws its fin-ui props, and its request is the data tool call of that rev. It cannot rerun a
 * binding: a finance snapshot resolves only in its own task's observation index, and the Host calls no data tool
 * itself (O3). A custom registry that owns its data tools reruns from that request.
 */
export function widgetBlockRegistry(store: Pick<HostStore, 'widgetSource'>): ReportBlockRegistry {
  return {
    kindClass: kind => Object.hasOwn(FINANCE_PROPS, kind) ? 'host_bound' : Object.hasOwn(BASE_PROPS, kind) ? 'model_filled' : undefined,
    sourceOf: block => widgetIdOf(block.binding),
    resolve: (block, scope) => {
      const widgetId = widgetIdOf(block.binding);
      if (widgetId === undefined) return { ok: false, rule: 'block_ref_binding' };
      const source = store.widgetSource(scope.botId, widgetId);
      if (!source) return { ok: false, rule: 'block_ref_not_found' };
      if (source.turnId !== scope.turnId) return { ok: false, rule: 'block_ref_other_turn' };
      if (source.folded) return { ok: false, rule: 'block_ref_folded' };
      if (source.component !== block.kind) return { ok: false, rule: 'block_ref_kind_mismatch' };
      // A finance widget draws one Host-bound component; a migrated one whose snapshot fin-ui no longer reads has none.
      const [componentId, bound] = Object.entries(source.record.hostBoundByComponentId)[0] ?? [];
      const drawn = source.record.components.find(component => component.id === componentId);
      const binding = bound === undefined ? undefined : source.record.bindings[bound.bindingName];
      if (drawn === undefined || binding === undefined || drawn.component !== catalogComponentOf(block.kind as FinanceComponent)) {
        return { ok: false, rule: 'block_ref_kind_mismatch' };
      }
      return {
        ok: true,
        value: {
          source: widgetId, catalogId: FINANCE_CATALOG_ID, component: drawn.component,
          props: Object.fromEntries(Object.entries(drawn).filter(([key]) => !WIDGET_OWN.has(key))),
          snapshot: binding.snapshotRoot,
          // SAFETY: a `snapshotRef` is part of the JSON arguments of `render_widget`.
          request: source.request as JsonValue | null,
        },
      };
    },
    rerun: async () => ({ kind: 'unavailable' }),
  };
}

/** The default outlet: the Host store's `reports` table. */
export function hostStoreOutlet(store: Pick<HostStore, 'writeReport' | 'patchReport' | 'updateReport'>): ReportOutlet {
  return {
    write: (caller, admit) => store.writeReport(caller, admit),
    patch: (caller, key, admit) => store.patchReport(caller, key, admit),
    update: (botId, key, stage) => store.updateReport(botId, key, stage),
  };
}

/** The public app's extension points. */
export function defaultReportExtensions(store: HostStore): ReportExtensions {
  return { registry: widgetBlockRegistry(store), outlet: hostStoreOutlet(store) };
}
