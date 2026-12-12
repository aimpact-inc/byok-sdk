import { FINANCE_CATALOG } from '@aimpact-inc/fin-ui-spec/catalog';
import { FINANCE_CATALOG_ID } from '@aimpact-inc/fin-ui-spec/adapters';
import { DEFAULT_STANDARD_CATALOG_ID, registerCatalog, type RegisteredCatalog } from '@aimpact-inc/gen-ui-host';
// The one import of gen-ui's standard catalog document: every desktop item installs it from here.
import standardCatalog from '@aimpact-inc/gen-ui-host/catalogs/standard' with { type: 'json' };

/**
 * The catalogs a desktop item installs (ADR-068 D4): gen-ui's standard catalog and fin-ui's finance catalog. The
 * desktop catalog policy then narrows the standard catalog (`policy.ts`).
 */

function register(document: unknown): RegisteredCatalog {
  const registered = registerCatalog(document, { profileEnabled: true });
  if (!registered.ok) throw new Error(`A catalog the desktop app installs does not register: ${registered.errors.map(error => error.code).join(', ')}`);
  return registered.catalog;
}

export const STANDARD_CATALOG_ID = DEFAULT_STANDARD_CATALOG_ID;
export { FINANCE_CATALOG_ID };

export const DESKTOP_CATALOGS: ReadonlyMap<string, RegisteredCatalog> = new Map(
  [register(standardCatalog), register(FINANCE_CATALOG)].map(catalog => [catalog.catalogId, catalog]),
);

if (!DESKTOP_CATALOGS.has(STANDARD_CATALOG_ID) || !DESKTOP_CATALOGS.has(FINANCE_CATALOG_ID)) {
  throw new Error('The installed catalogs do not carry the expected catalog ids');
}
