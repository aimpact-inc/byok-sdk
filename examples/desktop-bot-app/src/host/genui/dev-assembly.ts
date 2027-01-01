import type { ReportDomainCatalog, ReportExtensions, ReportExtensionsFactory } from '../reports/extensions.ts';
import type { HostStore } from '../store/store.ts';
import { registerDesktopCatalog } from './catalogs.ts';
import catalogDocument from './dev-ui.catalog.json' with { type: 'json' };

/**
 * Single optional Host dev-ui assembly (#3405): the ONLY Host module that reads the pinned dev-ui catalog
 * (`dev-ui.catalog.json`, byte-pinned by `dev-ui.catalog.pin.json`). A build without dev-ui never imports this file;
 * this product wraps its report extensions in `withDevAssembly` in `extensions/host.ts` beside `registerDevUiPlugin()`
 * in `nsh-app/App.tsx`, and a fork drops both calls to omit it.
 *
 * dev-ui components are passive leaves that bind no snapshot, so they never carry verified figures.
 */

export const DEV_CATALOG_ID = 'aimpact-inc/nsh-dev-ui/dev/v1' as const;

const registered = registerDesktopCatalog(catalogDocument, 'dev-ui');
if (registered.catalogId !== DEV_CATALOG_ID) {
  throw new Error('The pinned dev-ui catalog does not carry the dev-ui catalog id');
}

/**
 * Registration data for the desktop gen-ui runtime: cards admit every dev-ui leaf; reports refuse them because
 * reports take no passive leaf. No adapters: dev-ui leaves bind no snapshot.
 */
export const DEV_GENUI_CATALOG: ReportDomainCatalog = {
  catalog: catalogDocument,
  adapters: {},
  rendererSupported: true,
  cardSupported: true,
};

/** Adds the dev-ui catalog to a product's report extensions, keeping its registry, outlet and widget assembly. */
export function withDevAssembly(factory: ReportExtensionsFactory): ReportExtensionsFactory {
  const composed = (store: HostStore): ReportExtensions => {
    const base = factory(store);
    return { ...base, genui: { ...base.genui, catalogs: [...(base.genui?.catalogs ?? []), DEV_GENUI_CATALOG] } };
  };
  return factory.widgetAssembly === undefined ? composed : Object.assign(composed, { widgetAssembly: factory.widgetAssembly });
}
