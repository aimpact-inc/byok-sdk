import type { JsonValue } from '@byok-sdk/wire';
import { DATA_CATALOG_ID, DATA_TABLE_COMPONENT } from '../../widgets/data-table.ts';
import { BASE_PROPS, DATA_TABLE_WIDGET_COMPONENT, isPlainObject } from '../../widgets/spec.ts';
import type { HostStore } from '../store/store.ts';
import type { ReportExtensions, ReportOutlet, ReportSourceRegistry } from './extensions.ts';

/**
 * Core non-finance report extension points (zero `fin-ui` / `@aimpact-inc/fin-ui-spec` imports).
 *
 * Supports Host-bound generic `data_table` widgets rendered earlier in the same Turn (via `aimpact-inc/byok/data/v1#DataTable`)
 * and stores reports in `HostStore`. Optional finance widgets & charts live exclusively in `genui/finance-assembly.ts`.
 */

/** `{ widgetId: "w<n>" }` and nothing else. */
export function widgetIdOf(binding: unknown): string | undefined {
  if (!isPlainObject(binding) || Object.keys(binding).length !== 1 || typeof binding.widgetId !== 'string') return undefined;
  return /^w(?:0|[1-9][0-9]*)$/.test(binding.widgetId) ? binding.widgetId : undefined;
}

/** What a report data element does not copy from a cited widget's component: its identity, binding, and table layout props. */
export const WIDGET_OWN = new Set(['id', 'component', '@catalogId', 'snapshot', 'columns', 'title', 'layout', 'visibleWhen']);

/**
 * Core source registry for no-finance desktop builds: resolves Host-bound `data_table` widgets from the composing Turn
 * to `aimpact-inc/byok/data/v1#DataTable`, and classifies base `render_widget` components as `model_filled`.
 */
export function dataTableSourceRegistry(store: Pick<HostStore, 'widgetSource'>): ReportSourceRegistry {
  return {
    hostBoundKinds: [DATA_TABLE_WIDGET_COMPONENT],
    kindClass: kind =>
      kind === DATA_TABLE_WIDGET_COMPONENT
        ? 'host_bound'
        : Object.hasOwn(BASE_PROPS, kind)
          ? 'model_filled'
          : undefined,
    sourceOf: source => widgetIdOf(source.binding),
    resolve: (source, scope) => {
      const widgetId = widgetIdOf(source.binding);
      if (widgetId === undefined) return { ok: false, rule: 'source_ref_binding' };
      const widget = store.widgetSource(scope.botId, widgetId, scope.clearedAt);
      if (!widget) return { ok: false, rule: 'source_ref_not_found' };
      if (widget.turnId !== scope.turnId) return { ok: false, rule: 'source_ref_other_turn' };
      if (widget.folded) return { ok: false, rule: 'source_ref_folded' };
      if (widget.component !== source.kind || source.kind !== DATA_TABLE_WIDGET_COMPONENT) {
        return { ok: false, rule: 'source_ref_kind_mismatch' };
      }
      const [componentId, bound] = Object.entries(widget.record.hostBoundByComponentId)[0] ?? [];
      const drawn = widget.record.components.find(component => component.id === componentId);
      const binding = bound === undefined ? undefined : widget.record.bindings[bound.bindingName];
      if (
        drawn === undefined
        || binding === undefined
        || bound?.catalogId !== DATA_CATALOG_ID
        || drawn.component !== DATA_TABLE_COMPONENT
      ) {
        return { ok: false, rule: 'source_ref_kind_mismatch' };
      }
      return {
        ok: true,
        value: {
          source: widgetId,
          catalogId: DATA_CATALOG_ID,
          component: DATA_TABLE_COMPONENT,
          props: {},
          snapshot: binding.snapshotRoot,
          // SAFETY: a `snapshotRef` is part of the JSON arguments of `render_widget`.
          request: widget.request as JsonValue | null,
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

/** Default no-finance desktop report extensions (zero `fin-ui` loaded). */
export function defaultReportExtensions(store: HostStore): ReportExtensions {
  return { registry: dataTableSourceRegistry(store), outlet: hostStoreOutlet(store) };
}
