/** The tools that the app itself gives to its Bots: widgets and reports, pages, Outlook, and the check of a plugin. */
import { agentHomesDir } from '../../recovery/stores.ts';
import type { BotsContext } from '../domains.ts';
import { OUTLOOK_AGENDA_ROUTE, OUTLOOK_CREATE_DRAFT_ROUTE } from '../outlook/protocol.ts';
import { OutlookService } from '../outlook/service.ts';
import { PAGE_CREATE_ROUTE, PAGE_READ_ROUTE, PAGE_UPDATE_ROUTE } from '../pages/protocol.ts';
import { PageService } from '../pages/service.ts';
import { createPluginCheckService } from '../plugins/creator.ts';
import { composeReport, genUiRuntimeOf, patchReport, readReport } from '../reports/service.ts';
import { REPORT_PATCH_ROUTE, REPORT_READ_ROUTE, REPORT_ROUTE, WIDGET_ROUTE } from '../widgets/protocol.ts';
import { WidgetService } from '../widgets/service.ts';
import type { TaskCallers } from './contract.ts';

export interface OwnTools {
  readonly pages: PageService;
  /** Waits for the calls that have begun. */
  close(): Promise<void>;
}

/** Answers the routes of these tools from now on. */
export function serveOwnTools(context: BotsContext, callers: TaskCallers): OwnTools {
  const { store, daemon, daemonConfig, hostStorageRoot, microsoft, outlook, reportExtensions, shutdownSignal, changed } = context;
  /** A report that a Bot wrote goes to the places where the owner wants a copy. */
  const saved = <T extends { readonly ok: boolean }>(result: T): T => {
    if (result.ok) context.autoSave?.triggerAll();
    return result;
  };
  const widgets = new WidgetService({
    callers, daemon, store, changed, shutdownSignal,
    snapshotSources: context.snapshotSources,
    genui: genUiRuntimeOf(reportExtensions),
    widgetAssemblies: reportExtensions.widgetAssembly === undefined ? [] : [reportExtensions.widgetAssembly],
    composeReport: (args, caller) => saved(composeReport(args, caller, reportExtensions)),
    patchReport: (args, caller) => saved(patchReport(args, caller, reportExtensions)),
    readReport: (args, caller) => readReport(args, caller, store, reportExtensions),
  });
  const pages = new PageService({
    callers, hostStorageRoot, store, changed, shutdownSignal,
    hostInfo: { name: daemonConfig.productName, version: daemonConfig.localAgentRelease?.version ?? '1' },
  });
  const mail = new OutlookService({
    callers, store, shutdownSignal, ...(microsoft === undefined ? {} : { microsoft }), ...(outlook === undefined ? {} : { outlook }),
  });
  const plugins = createPluginCheckService({ callers, agentHomes: agentHomesDir(context), store, shutdownSignal });
  context.widgets?.bind({
    [WIDGET_ROUTE]: widgets.handle, [REPORT_ROUTE]: widgets.compose, [REPORT_PATCH_ROUTE]: widgets.patch, [REPORT_READ_ROUTE]: widgets.read,
  });
  context.pages?.bind({ [PAGE_CREATE_ROUTE]: pages.create, [PAGE_UPDATE_ROUTE]: pages.update, [PAGE_READ_ROUTE]: pages.read }, pages.nativeArtifacts);
  context.outlookTools?.bind({ [OUTLOOK_CREATE_DRAFT_ROUTE]: mail.createDraft, [OUTLOOK_AGENDA_ROUTE]: mail.agenda });
  context.pluginCheck?.bind(plugins.check);
  return {
    pages,
    close: async () => { await Promise.all([widgets.close(), pages.close(), mail.close(), plugins.close()]); },
  };
}
