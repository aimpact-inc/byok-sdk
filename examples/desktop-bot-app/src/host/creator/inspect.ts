/**
 * Creator introspection (#3408, PRD §6.1): the answers of `byok_creator_inspect`, each read from a definition the Host
 * already enforces: the manifest JSON Schema (Stage 1), the plugin policy and the Stage 2 capability rules, the gen-ui
 * registrations the GenUI checks use, and `inspectOperation` as Bridge `extension.dryRun` runs it. Pure: nothing here
 * reads or writes a file, opens a connection or touches a secret.
 */
import { isPlainObject } from '@aimpact-inc/gen-ui-host';
import {
  PLUGIN_BUILTIN_WIDGET_CAPABILITIES, PLUGIN_RUNTIME_CAPABILITIES, pluginCapabilityAvailable, type HostPluginPolicy,
} from '@byok-sdk/client/plugin-profile';
import {
  inspectOperation, type OperationBlocker, type OperationDependency, type OperationInspection,
} from '@byok-sdk/protocol/extension-preview';
import {
  PLUGIN_MANIFEST_JSON_SCHEMA, type HostCapabilityDependency, type PluginLogicalRuntime, type PluginUiSlotName,
} from '@byok-sdk/protocol/plugin-manifest';
import { withReferencedDefs } from '../genui/catalogs.ts';
import { catalogComponentDescriptions, type CatalogComponentDescription, type PluginGenUiSource } from './genui.ts';

// --- The manifest schema, read once ------------------------------------------------

type SchemaNode = Readonly<Record<string, unknown>>;

function nodeAt(value: unknown, ...keys: readonly string[]): SchemaNode {
  let node = value;
  for (const key of keys) node = isPlainObject(node) ? node[key] : undefined;
  if (!isPlainObject(node)) throw new Error(`The plugin manifest schema has no ${keys.join('/')}`);
  return node;
}

function stringsAt(value: unknown, ...keys: readonly string[]): readonly string[] {
  const parent = nodeAt(value, ...keys.slice(0, -1));
  const list = parent[keys.at(-1) ?? ''];
  if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) {
    throw new Error(`The plugin manifest schema has no string list at ${keys.join('/')}`);
  }
  return list;
}

const DEFS = nodeAt(PLUGIN_MANIFEST_JSON_SCHEMA, '$defs');

/** One `$defs` entry of the plugin manifest schema; throws when the schema has none by that name. */
export const manifestSchemaDefinition = (name: string): SchemaNode => nodeAt(DEFS, name);
const DEF_REF = '#/$defs/';
const defNameOf = (ref: unknown): string => {
  if (typeof ref !== 'string' || !ref.startsWith(DEF_REF)) throw new Error('A plugin manifest schema reference is not local');
  return ref.slice(DEF_REF.length);
};

/** Every slot the protocol defines (`PluginUiSlotName`), in schema order. */
const SLOT_NAMES = stringsAt(DEFS, 'SlotName', 'enum') as readonly PluginUiSlotName[];
/** Every capability a manifest may require (`HostCapabilityDependency`). */
const CAPABILITIES = stringsAt(DEFS, 'HostCapabilityDependency', 'enum') as readonly HostCapabilityDependency[];
/** Every logical runtime a stdio toolset may name (`PluginLogicalRuntime`). */
const LOGICAL_RUNTIMES = stringsAt(DEFS, 'StdioToolsetDeclaration', 'properties', 'runtime', 'enum') as readonly PluginLogicalRuntime[];

interface BindingDefinition {
  readonly mode: string;
  readonly slots: readonly PluginUiSlotName[];
  /** The fields that open the binding, by the protocol's naming: `whenOperation`, `whenArtifactMime`. */
  readonly trigger: readonly string[];
  /** The binding's own JSON Schema with the `$defs` it references. */
  readonly schema: SchemaNode;
}

/** The slot binding definitions `ui.slots[]` accepts, one per mode, from the schema's `oneOf`. */
const BINDINGS: readonly BindingDefinition[] = (() => {
  const branches = nodeAt(DEFS, 'UiDeclaration', 'properties', 'slots', 'items').oneOf;
  if (!Array.isArray(branches)) throw new Error('The plugin manifest schema has no slot binding list');
  return branches.map((branch: unknown): BindingDefinition => {
    const definition = nodeAt(DEFS, defNameOf(nodeAt(branch).$ref));
    const properties = nodeAt(definition, 'properties');
    const mode = nodeAt(properties, 'mode').const;
    if (typeof mode !== 'string') throw new Error('A plugin slot binding has no fixed mode');
    const slot = nodeAt(properties, 'slot');
    const slots = typeof slot.const === 'string' ? [slot.const]
      : Array.isArray(slot.enum) ? slot.enum.filter((name): name is string => typeof name === 'string')
        : stringsAt(DEFS, defNameOf(slot.$ref), 'enum');
    return {
      mode,
      slots: slots as PluginUiSlotName[],
      trigger: Object.keys(properties).filter(name => /^when[A-Z]/u.test(name)),
      schema: withReferencedDefs(definition, DEFS),
    };
  });
})();

// --- list_ui_slots -------------------------------------------------------------------

/**
 * The slots the desktop shows plugin content in now: plugin cards under a tool call in the conversation (#3406). The
 * other slots have no mount on this Host yet.
 */
export const DESKTOP_MOUNTED_PLUGIN_SLOTS: ReadonlySet<PluginUiSlotName> = new Set(['chat.toolview']);

/** Whether Stage 2 loads a binding mode on this Host, and why not. */
function modeLoads(mode: string, policy: HostPluginPolicy): { readonly loads: boolean; readonly why?: string } {
  const missing = (capabilities: readonly HostCapabilityDependency[]) =>
    capabilities.filter(capability => !pluginCapabilityAvailable(policy, capability));
  switch (mode) {
    case 'a2ui': {
      const absent = missing(['genUi']);
      return absent.length === 0 ? { loads: true } : { loads: false, why: 'this Host has no plugin UI checks' };
    }
    case 'builtin': {
      // One editor per widget: the mode loads when this Host has any of them.
      const absent = missing(Object.values(PLUGIN_BUILTIN_WIDGET_CAPABILITIES));
      return absent.length < Object.keys(PLUGIN_BUILTIN_WIDGET_CAPABILITIES).length
        ? { loads: true, ...(absent.length === 0 ? {} : { why: `this Host does not provide ${absent.join(', ')}` }) }
        : { loads: false, why: `the office editors are not in this build (this Host does not provide ${absent.join(', ')})` };
    }
    case 'nshpkg':
      // `PluginNshpkgSlotBinding`: Stage 2 refuses it on every Host with `phase_b_dynamic_ui_disabled`.
      return { loads: false, why: 'dynamic panels open in Phase B' };
    default:
      throw new Error(`The plugin manifest schema has a slot binding mode this Host does not describe: ${mode}`);
  }
}

export interface UiSlotsAnswer {
  readonly slots: readonly {
    readonly slot: PluginUiSlotName;
    /** Whether this Host shows a plugin's content in this slot now: it mounts the slot and loads a mode it takes. */
    readonly shownNow: boolean;
    readonly why?: string;
    /** The binding modes the slot takes. */
    readonly modes: readonly string[];
  }[];
  readonly modes: readonly {
    readonly mode: string;
    /** Whether the plugin loader accepts this mode on this Host. */
    readonly loads: boolean;
    readonly why?: string;
    readonly trigger: readonly string[];
    /** The `ui.slots[]` entry's JSON Schema for this mode. */
    readonly schema: SchemaNode;
  }[];
}

export function listUiSlots(policy: HostPluginPolicy): UiSlotsAnswer {
  const modes = BINDINGS.map(binding => ({ mode: binding.mode, ...modeLoads(binding.mode, policy), trigger: binding.trigger, schema: binding.schema }));
  const loads = new Set(modes.filter(mode => mode.loads).map(mode => mode.mode));
  return {
    slots: SLOT_NAMES.map(slot => {
      const taken = BINDINGS.filter(binding => binding.slots.includes(slot)).map(binding => binding.mode);
      const mounted = DESKTOP_MOUNTED_PLUGIN_SLOTS.has(slot);
      const shownNow = mounted && taken.some(mode => loads.has(mode));
      const why = shownNow ? undefined
        : mounted ? 'this Host loads none of the modes this slot takes'
          : 'this Host does not show plugin content in this slot yet';
      return { slot, shownNow, ...(why === undefined ? {} : { why }), modes: taken };
    }),
    modes,
  };
}

// --- search_nsh_catalog ----------------------------------------------------------------

/** The most components a search returns with their schemas. */
export const CATALOG_SEARCH_MAX_SCHEMAS = 8;
/** The most bytes of schema a search returns, so an answer stays readable and inside one MCP frame. */
export const CATALOG_SEARCH_SCHEMA_BUDGET = 48 * 1024;
/** The most further matches a search names without their schemas. */
export const CATALOG_SEARCH_MAX_NAMES = 64;

export interface CatalogSearchAnswer {
  readonly catalogs: readonly { readonly catalogId: string; readonly components: number; readonly leaves: number }[];
  readonly total: number;
  readonly results: readonly CatalogComponentDescription[];
  /** Further matches, by name only; a narrower query returns their schemas. */
  readonly more: readonly { readonly catalogId: string; readonly component: string; readonly leaf: boolean }[];
}

const utf8 = new TextEncoder();

/** The words of a query, lower-cased; `undefined` when it has none. */
export function catalogQueryWords(query: string): readonly string[] | undefined {
  const words = query.toLowerCase().split(/\s+/u).filter(word => word.length > 0);
  return words.length === 0 ? undefined : words;
}

/**
 * Components whose catalog, name or description holds every word, the closest names first: an exact name, then a name
 * that holds a word, then the rest, each in catalog order.
 */
export function searchNshCatalog(source: PluginGenUiSource, words: readonly string[]): CatalogSearchAnswer {
  const all = catalogComponentDescriptions(source);
  const rank = (entry: CatalogComponentDescription) => {
    const name = entry.component.toLowerCase();
    return words.some(word => word === name) ? 0 : words.some(word => name.includes(word)) ? 1 : 2;
  };
  const matches = all
    .filter(entry => {
      const text = `${entry.catalogId} ${entry.component} ${entry.description ?? ''}`.toLowerCase();
      return words.every(word => text.includes(word));
    })
    .map((entry, order) => ({ entry, order, rank: rank(entry) }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map(({ entry }) => entry);
  const results: CatalogComponentDescription[] = [];
  let bytes = 0;
  for (const entry of matches) {
    const size = utf8.encode(JSON.stringify(entry)).byteLength;
    if (results.length === CATALOG_SEARCH_MAX_SCHEMAS || bytes + size > CATALOG_SEARCH_SCHEMA_BUDGET) break;
    results.push(entry);
    bytes += size;
  }
  const catalogs = new Map<string, { components: number; leaves: number }>();
  for (const entry of all) {
    const counts = catalogs.get(entry.catalogId) ?? { components: 0, leaves: 0 };
    catalogs.set(entry.catalogId, { components: counts.components + 1, leaves: counts.leaves + (entry.leaf ? 1 : 0) });
  }
  return {
    catalogs: [...catalogs].map(([catalogId, counts]) => ({ catalogId, ...counts })),
    total: matches.length,
    results,
    more: matches.slice(results.length, results.length + CATALOG_SEARCH_MAX_NAMES)
      .map(({ catalogId, component, leaf }) => ({ catalogId, component, leaf })),
  };
}

// --- inspect_runtime_capabilities ----------------------------------------------------------

/** The extension id of the probe operations: no plugin owns it, and it is never registered. */
const PROBE_EXTENSION = 'creator.probe';

/** What a plugin tool can rely on from this Host's environment, as `inspectOperation` reads it. */
function environmentOf(policy: HostPluginPolicy): OperationDependency[] {
  return [
    ...(pluginCapabilityAvailable(policy, 'genUi') ? ['renderer' as const] : []),
    ...(policy.verifiedPluginScriptRunner ? ['runtime' as const] : []),
  ];
}

interface ToolsetProbe {
  readonly transport: 'http' | 'stdio';
  readonly runtime?: PluginLogicalRuntime;
  /** The capabilities the plugin loader requires for this kind of toolset (without secrets). */
  readonly needs: readonly HostCapabilityDependency[];
  readonly available: boolean;
  readonly blockers: readonly OperationBlocker[];
  /** Whether a read tool of this kind would be ready once a person approves the plugin for a Bot. */
  readonly readyOnceApproved: boolean;
}

/**
 * The offline pre-check of one read tool of a toolset kind, as Bridge `extension.dryRun` runs it: the plugin loader's
 * operation shape (an http tool runs as a service, a stdio tool on this device and needs the runtime) against this
 * Host's evidence, with the grants a person gives when approving.
 */
function probe(policy: HostPluginPolicy, transport: 'http' | 'stdio', runtime?: PluginLogicalRuntime): ToolsetProbe {
  const needs: HostCapabilityDependency[] = ['mcpHub', ...(runtime === undefined ? [] : [PLUGIN_RUNTIME_CAPABILITIES[runtime]])];
  const available = needs.every(capability => pluginCapabilityAvailable(policy, capability));
  const binding = {
    extensionId: PROBE_EXTENSION, id: runtime ?? transport, location: transport === 'http' ? 'service' as const : 'device' as const,
    protocol: 'mcp' as const, custody: 'none' as const, effect: 'read' as const,
  };
  const inspection: OperationInspection = inspectOperation(
    { ...binding, needs: transport === 'stdio' ? ['runtime'] : [], recovery: 'retry' },
    {
      ...binding, source: 'user', available, enabled: true, environment: environmentOf(policy),
      grants: { person: true, bot: true, routine: pluginCapabilityAvailable(policy, 'routines') },
    },
  );
  return {
    transport, ...(runtime === undefined ? {} : { runtime }), needs, available,
    blockers: inspection.blockers, readyOnceApproved: inspection.entries.bot.ready,
  };
}

export interface RuntimeCapabilitiesAnswer {
  readonly hostKind: HostPluginPolicy['hostKind'];
  readonly capabilities: readonly { readonly capability: HostCapabilityDependency; readonly available: boolean }[];
  readonly toolsets: readonly ToolsetProbe[];
}

export function inspectRuntimeCapabilities(policy: HostPluginPolicy): RuntimeCapabilitiesAnswer {
  return {
    hostKind: policy.hostKind,
    capabilities: CAPABILITIES.map(capability => ({ capability, available: pluginCapabilityAvailable(policy, capability) })),
    toolsets: [probe(policy, 'http'), ...LOGICAL_RUNTIMES.map(runtime => probe(policy, 'stdio', runtime))],
  };
}

// --- describe_tool_runtime ---------------------------------------------------------------

export interface ToolRuntimeAnswer {
  readonly supported: false;
  readonly message: string;
  readonly runtimes: readonly { readonly runtime: PluginLogicalRuntime; readonly capability: HostCapabilityDependency; readonly available: false }[];
}

/**
 * Plugin tool scripts (runner proposal acceptance case 7): until A3 opens a verified runner, no logical runtime is
 * available and a plugin's tools must come from an http toolset.
 */
export function describeToolRuntime(policy: HostPluginPolicy): ToolRuntimeAnswer {
  const runtimes = LOGICAL_RUNTIMES.map(runtime => ({ runtime, capability: PLUGIN_RUNTIME_CAPABILITIES[runtime] }));
  if (runtimes.some(({ capability }) => pluginCapabilityAvailable(policy, capability))) {
    // A3 adds the script interface (`createTools(context)`) to this answer together with the runner.
    throw new Error('This Host runs plugin tool scripts but has no script interface to describe');
  }
  return {
    supported: false,
    message: 'Plugin tool scripts are not supported on this platform yet. Declare an http toolset that points at an MCP server the person already runs, and put example calls in fixtures/tools/<toolset>/<tool>.json.',
    runtimes: runtimes.map(entry => ({ ...entry, available: false as const })),
  };
}

