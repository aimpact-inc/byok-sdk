import type { BridgeDomain } from '../domain.ts';
import type {
  CatalogInstallItem, CatalogInstallKind, ToolsAddParams, ToolsAddResult, ToolsCatalogView, ToolsConnectParams, ToolsConnectResult, ToolsImportParams, ToolsImportResult,
  ToolsPrepareAddressParams, ToolsPrepareAddressResult, ToolsScanView,
} from '../../host/tools/types.ts';

export type {
  ToolConnection, CatalogCategory, CatalogEntryView, CatalogMissing, CatalogProgram, CatalogPublisher, FoundTool, FoundToolSource, ImportOutcome, ToolsAddParams, ToolsAddResult,
  CatalogInstallErrorCode, CatalogInstallItem, CatalogInstallKind, CatalogInstallPlan, CatalogInstallProgress,
  ToolsCatalogView, ToolsConnectParams, ToolsConnectResult, ToolsImportParams, ToolsImportResult, ToolsPrepareAddressParams,
  ToolsPrepareAddressRefusal, ToolsPrepareAddressResult, ToolsScanView,
} from '../../host/tools/types.ts';

/**
 * Settings › Tools (#2896): what the person's own Claude and Codex already have, and a one-button import into this app;
 * and the catalog this repository maintains, each entry added with one button.
 */
export interface ToolsMethods {
  'tools.scan': { params: undefined; result: ToolsScanView };
  'tools.import': { params: ToolsImportParams; result: ToolsImportResult };
  /** Settings › Custom tools: check an address and ask the server how it signs in; `tools.connect` then adds it. */
  'tools.prepareAddress': { params: ToolsPrepareAddressParams; result: ToolsPrepareAddressResult };
  'tools.connect': { params: ToolsConnectParams; result: ToolsConnectResult };
  'tools.cancelConnect': { params: ToolsConnectParams; result: { cancelled: boolean } };
  'tools.catalog': { params: undefined; result: ToolsCatalogView };
  'tools.add': { params: ToolsAddParams; result: ToolsAddResult };
  'tools.install': { params: ToolsAddParams; result: { queued: true } };
  'tools.installCancel': { params: ToolsAddParams; result: { cancelled: boolean } };
  'tools.installed': { params: undefined; result: { items: readonly CatalogInstallItem[] } };
  'tools.uninstall': { params: { kind: CatalogInstallKind }; result: { ok: true } | { ok: false; code: 'busy' | 'in_use' | 'uninstall_failed' } };
}

export const TOOLS_DOMAIN = {
  renderer: ['tools.scan', 'tools.import', 'tools.prepareAddress', 'tools.connect', 'tools.cancelConnect', 'tools.catalog', 'tools.add', 'tools.install', 'tools.installCancel', 'tools.installed', 'tools.uninstall'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<ToolsMethods>;
