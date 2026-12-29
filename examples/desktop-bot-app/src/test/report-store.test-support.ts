import { FINANCE_GENUI_RUNTIME, FINANCE_WIDGET_ASSEMBLY, financeReportExtensions } from '../host/genui/finance-assembly.ts';
import { botId, threadId, turnId } from '@byok-sdk/bot-collaboration/next';
import { type Caller, mainThread } from '../host/bots/contract.ts';
import { composeReport } from '../host/reports/service.ts';
import type { HostStore } from '../host/store/store.ts';
import { writeRenderedWidget } from '../host/widgets/service.ts';
import { GOLDEN } from '../widgets/fixtures.ts';

/** A running turn that answers the owner in the main thread of a Bot, or what `rest` says. */
export function testCaller(bot: string, turn: string, { thread, ...rest }: Partial<Omit<Caller, 'bot' | 'thread' | 'turn'>> & { readonly thread?: string } = {}): Caller {
  const id = botId(bot);
  return {
    bot: id, thread: thread === undefined ? mainThread(id) : threadId(thread), turn: turnId(turn),
    ordinal: 1, source: 'owner', authority: 'owner', clearedAt: null, ...rest,
  };
}

/**
 * Renders the golden `metric_compare` widget in the caller's Turn and composes a `dynamic_report.v2` report of one
 * section that cites it, through the same tools a model calls. Throws if either is refused.
 */
export function seedReport(store: HostStore, caller: Caller, { title = 'Status', heading = 'Summary', markdown = 'Quarterly numbers.' } = {}) {
  const compare = GOLDEN.find(fixture => fixture.name === 'w01')!;
  const widget = writeRenderedWidget(store, caller, compare.args, compare.payload, {
    runtime: FINANCE_GENUI_RUNTIME,
    widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY],
  });
  if (!widget.ok) throw new Error(`The widget was refused: ${JSON.stringify(widget.failure)}`);
  const report = composeReport({
    schemaVersion: 'dynamic_report.v2', root: 'root',
    elements: [
      { id: 'root', type: 'report_root', props: { title, layout: 'report' }, children: ['section'] },
      { id: 'section', type: 'section', props: { heading }, children: ['text', 'compare'] },
      { id: 'text', type: 'narrative', props: { markdown, citations: ['s_compare'] } },
      { id: 'compare', type: 'data_block', props: { emphasis: 'primary', sourceId: 's_compare' } },
    ],
    sources: [{ sourceId: 's_compare', kind: 'metric_compare', binding: { widgetId: widget.value.id } }],
  }, caller, financeReportExtensions(store));
  if (!report.ok) throw new Error(`The report was refused: ${JSON.stringify(report.failure)}`);
  return { widgetId: widget.value.id, reportId: report.value.id };
}
