import { DEFAULT_STANDARD_CATALOG_ID, isPlainObject, registerCatalog, type RegisteredCatalog } from '@aimpact-inc/gen-ui-host';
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

/** The `$defs` a schema references, directly or through each other, by name. */
function referencedDefs<D>(schema: unknown, defs: Readonly<Record<string, D>>, into = new Map<string, D>()): Map<string, D> {
  if (Array.isArray(schema)) {
    for (const item of schema) referencedDefs(item, defs, into);
  } else if (isPlainObject(schema)) {
    for (const [key, member] of Object.entries(schema)) {
      const name = key === '$ref' && typeof member === 'string' && member.startsWith('#/$defs/') ? member.slice('#/$defs/'.length) : undefined;
      const def = name !== undefined && Object.hasOwn(defs, name) ? defs[name] : undefined;
      if (name !== undefined && def !== undefined) {
        if (!into.has(name)) {
          into.set(name, def);
          referencedDefs(def, defs, into);
        }
      } else {
        referencedDefs(member, defs, into);
      }
    }
  }
  return into;
}

/**
 * A private copy of one JSON Schema with the root `$defs` it references, so its `#/$defs/` references resolve inside it.
 * A reference to another document (such as A2UI's `common_types.json`) stays as it is.
 */
export function withReferencedDefs<S extends object, D>(schema: S, defs: Readonly<Record<string, D>>): S {
  const copy = structuredClone(schema);
  const used = referencedDefs(copy, defs);
  return used.size === 0 ? copy : { ...copy, $defs: Object.fromEntries([...used].map(([name, def]) => [name, structuredClone(def)])) };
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
