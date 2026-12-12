import { defaultReportExtensions } from '../host/reports/defaults.ts';
import { composeReport } from '../host/reports/service.ts';
import type { HostStore } from '../host/store/store.ts';
import type { WidgetCaller } from '../host/store/types.ts';
import { writeRenderedWidget } from '../host/widgets/service.ts';
import { GOLDEN } from '../widgets/fixtures.ts';

/**
 * Renders the golden `metric_compare` widget in the caller's Turn and composes a report of one section that cites it,
 * through the same tools a model calls. Throws if either is refused.
 */
export function seedReport(store: HostStore, caller: WidgetCaller, { title = 'Status', heading = 'Summary', markdown = 'Quarterly numbers.' } = {}) {
  const compare = GOLDEN.find(fixture => fixture.name === 'w01')!;
  const widget = writeRenderedWidget(store, caller, compare.args, compare.payload);
  if (!widget.ok) throw new Error(`The widget was refused: ${JSON.stringify(widget.failure)}`);
  const report = composeReport({
    schemaVersion: 'dynamic_report.v1', root: 'root',
    elements: [
      { id: 'root', type: 'report_root', props: { title, layout: 'report' }, children: ['section'] },
      { id: 'section', type: 'section', props: { heading }, children: ['text', 'compare'] },
      { id: 'text', type: 'narrative', props: { markdown, citations: ['b_compare'] } },
      { id: 'compare', type: 'data_block', props: { emphasis: 'primary', blockId: 'b_compare' } },
    ],
    blocks: [{ blockId: 'b_compare', kind: 'metric_compare', binding: { widgetId: widget.value.id } }],
  }, caller, defaultReportExtensions(store));
  if (!report.ok) throw new Error(`The report was refused: ${JSON.stringify(report.failure)}`);
  return { widgetId: widget.value.id, reportId: report.value.id };
}
