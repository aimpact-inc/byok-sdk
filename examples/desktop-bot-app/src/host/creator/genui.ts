/**
 * The Host's plugin GenUI checks and component descriptions, read from the one gen-ui runtime the Host renders with
 * (`createGenUiRuntime`): its registered catalogs and the plugin leaves their assemblies offer. The plugin loader's
 * checks and Creator's catalog search both come from here, so a component the search returns is one the loader accepts.
 */
import { isPlainObject, validateA2uiMessages, type JsonSchema } from '@aimpact-inc/gen-ui-host';
import type { PluginGenUiValidator } from '@byok-sdk/client/plugin-profile';
import { withReferencedDefs } from '../genui/catalogs.ts';
import type { GenUiRuntime } from '../genui/config.ts';

export type PluginGenUiSource = Pick<GenUiRuntime, 'catalogs' | 'pluginLeaves'>;

/** The surface IDs an A2UI message list creates, in order. */
function createdSurfaceIds(messages: readonly unknown[]): string[] {
  return messages.flatMap(message => {
    const created = isPlainObject(message) ? message.createSurface : undefined;
    return isPlainObject(created) && typeof created.surfaceId === 'string' ? [created.surfaceId] : [];
  });
}

/**
 * The plugin loader's GenUI checks on this Host. A surfaces file is an A2UI v1.0 message list checked against every
 * registered catalog; a leaf's props are checked by the assembly that offers the leaf, and a catalog that offers none
 * shows no plugin result.
 */
export function pluginGenUiValidator(source: PluginGenUiSource): PluginGenUiValidator {
  const catalogs = new Map([...source.catalogs].map(([catalogId, catalog]) => [catalogId, new Set(catalog.components.keys())] as const));
  return {
    catalogs,
    checkSurfaces(document) {
      const checked = validateA2uiMessages(document, source.catalogs);
      if (!checked.ok) {
        const [first, ...rest] = checked.errors;
        if (first === undefined) return { ok: false, detail: 'is not a valid A2UI message list' };
        const more = rest.length === 0 ? '' : ` (and ${rest.length} more)`;
        return { ok: false, detail: `is invalid at ${first.pointer === '' ? '/' : first.pointer}: ${first.message}${more}` };
      }
      const surfaceIds = Array.isArray(document) ? createdSurfaceIds(document) : [];
      return surfaceIds.length === 0 ? { ok: false, detail: 'creates no surface' } : { ok: true, surfaceIds };
    },
    checkLeafProps(catalogId, component, props) {
      const leaves = source.pluginLeaves.get(catalogId);
      if (leaves === undefined) return `is not a component a plugin can show from its own result on this Host (${catalogId} offers no plugin leaf)`;
      return leaves.checkLeafProps(catalogId, component, props);
    },
  };
}

/** One component as Creator's catalog search returns it. */
export interface CatalogComponentDescription {
  readonly catalogId: string;
  readonly component: string;
  /** The release its schema comes from, when the catalog states one. */
  readonly version?: string;
  /** Whether a plugin can show it from its own tool result (a slot's `catalogId` + `component` + `propsPointer`). */
  readonly leaf: boolean;
  readonly description?: string;
  /** The props schema the Host checks, with the catalog `$defs` it references. */
  readonly schema: JsonSchema;
}

/**
 * Every component this Host renders, in catalog registration order. A leaf takes the description its assembly states
 * for plugins; any other component its registered schema with the catalog `$defs` it references.
 */
export function catalogComponentDescriptions(source: PluginGenUiSource): readonly CatalogComponentDescription[] {
  return [...source.catalogs].flatMap(([catalogId, catalog]) => {
    const leaves = new Map((source.pluginLeaves.get(catalogId)?.descriptions ?? []).map(leaf => [leaf.component, leaf] as const));
    const defs = catalog.definition.$defs ?? {};
    return [...catalog.components.values()].map((registered): CatalogComponentDescription => {
      const leaf = leaves.get(registered.name);
      const schema = leaf?.schema ?? withReferencedDefs(registered.schema, defs);
      return {
        catalogId,
        component: registered.name,
        ...(leaf === undefined ? {} : { version: leaf.version }),
        leaf: leaf !== undefined,
        ...(schema.description === undefined ? {} : { description: schema.description }),
        schema,
      };
    });
  });
}
