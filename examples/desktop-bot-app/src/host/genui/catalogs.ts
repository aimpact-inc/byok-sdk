import { DEFAULT_STANDARD_CATALOG_ID, registerCatalog, type RegisteredCatalog } from '@aimpact-inc/gen-ui-host';
// The one import of gen-ui's standard catalog document: every desktop item installs it from here.
import standardCatalog from '@aimpact-inc/gen-ui-host/catalogs/standard' with { type: 'json' };
import { DATA_CATALOG, DATA_CATALOG_ID } from './data-catalog.ts';

/**
 * Core catalogs installed by every desktop build (including no-finance builds): gen-ui's standard layout catalog and
 * the desktop built-in Host-bound generic data table catalog (`aimpact-inc/byok/data/v1`).
 *
 * Optional domain catalogs (such as `fin-ui`) are registered through optional assembly modules (`finance-assembly.ts`),
 * keeping core desktop builds free of `fin-ui` / `@aimpact-inc/fin-ui-spec`.
 */
export function registerDesktopCatalog(document: unknown, label = 'desktop'): RegisteredCatalog {
  const registered = registerCatalog(document, { profileEnabled: true });
  if (!registered.ok) {
    throw new Error(`A ${label} catalog does not register: ${registered.errors.map(error => error.code).join(', ')}`);
  }
  return registered.catalog;
}

export const STANDARD_CATALOG_ID = DEFAULT_STANDARD_CATALOG_ID;
export { DATA_CATALOG_ID };

export const CORE_DESKTOP_CATALOGS: ReadonlyMap<string, RegisteredCatalog> = new Map(
  [registerDesktopCatalog(standardCatalog, 'standard'), registerDesktopCatalog(DATA_CATALOG, 'data')]
    .map(catalog => [catalog.catalogId, catalog]),
);

if (!CORE_DESKTOP_CATALOGS.has(STANDARD_CATALOG_ID) || !CORE_DESKTOP_CATALOGS.has(DATA_CATALOG_ID)) {
  throw new Error('The installed core desktop catalogs do not carry the expected catalog ids');
}
