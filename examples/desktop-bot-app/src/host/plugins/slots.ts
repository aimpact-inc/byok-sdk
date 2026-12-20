/**
 * The desktop's plugin UI slots (#3406, manifest proposal D2, PRD §5.3).
 *
 * `chat.toolview` (Tier 1): when a plugin tool that an active binding names returns, the value at the binding's
 * `propsPointer` in the result's structured content becomes the props of one catalog leaf. The leaf is checked by the
 * same `checkLeafProps` the Loader checked the plugin's fixtures with, then drawn as a card through gen-ui's card path,
 * as `render_widget` draws one. The conversation keeps each result by the binding's stable slot ID, never a renderer:
 * a card is drawn from the binding active when the conversation is read, so once a publish drops the binding the same
 * result reads as plain text.
 *
 * `workspace.panel` opens built-in office editors, which this desktop does not have: `desktopPluginPolicy` leaves
 * `officeEditors.*` unavailable, so the Loader skips those bindings with a degraded notice and none reaches here.
 *
 * Slot conflicts are the Loader's: its Stage 4 refuses two bindings on one trigger at one priority and names both
 * plugins. {@link pluginSlotConflict} reads both out of that refusal for the person's copy.
 */
import { HostSurfaceItem } from '@aimpact-inc/gen-ui-host';
import {
  PLUGIN_MANIFEST_FILE,
  type CompiledPluginProfile, type CompilePluginProfileResult, type CompositionGenerationParticipant,
  type PluginBundleSnapshot, type PluginGenUiValidator,
} from '@byok-sdk/client/plugin-profile';
import type { AgentEvent } from '@byok-sdk/protocol';
import { parsePluginManifest, type PluginUiSlotName } from '@byok-sdk/protocol/plugin-manifest';
import { selectPointer } from '../../widgets/validate.ts';
import type { ToolviewItem, ToolviewKey } from '../conversation/view.ts';
import type { GenUiRuntime } from '../genui/config.ts';

export const PLUGIN_UI_SLOTS_PARTICIPANT = 'plugin-ui-slots';

/**
 * The slots this desktop shows plugin content in: plugin cards under a tool call in the conversation, which
 * {@link PluginUiSlots} opens. The other slots have no mount here yet.
 */
export const DESKTOP_MOUNTED_PLUGIN_SLOTS: ReadonlySet<PluginUiSlotName> = new Set(['chat.toolview']);

/** How many plugin tool results the Host keeps, oldest dropped first. */
export const TOOLVIEW_KEPT_RESULTS = 256;
/** The structured content a kept result may carry; a larger one keeps only its text. */
export const TOOLVIEW_STRUCTURED_MAX_BYTES = 64 * 1024;
/** The characters of a result's text that are kept. */
export const TOOLVIEW_TEXT_MAX_CHARACTERS = 4000;

/** One active `chat.toolview` binding: the plugin tool that opens it and the leaf it draws. */
export interface PluginToolviewSlot {
  /** `<plugin.id>/<slot.id>` */
  readonly slotBindingId: string;
  readonly pluginId: string;
  /** The plugin's name from its manifest. */
  readonly pluginName: string;
  readonly priority: number;
  /** The MCP server the result comes from: its plugin toolset's server name, as the compiled profile connects it. */
  readonly server: string;
  readonly tool: string;
  readonly catalogId: string;
  readonly component: string;
  readonly propsPointer: string;
}

/** A binding this desktop cannot open; the generation that carries it is not published. */
export class PluginSlotsError extends Error {
  override readonly name = 'PluginSlotsError';
  constructor(
    readonly code: 'slot_unsupported',
    readonly pluginId: string,
    readonly slotBindingId: string,
    message: string,
  ) {
    super(message);
  }
}

/** The two plugins a slot conflict names. */
export interface PluginSlotConflict {
  readonly first: { readonly pluginId: string; readonly name: string };
  readonly second: { readonly pluginId: string; readonly name: string };
}

interface Kept {
  readonly key: ToolviewKey;
  readonly taskId: string;
  readonly slotBindingId: string;
  readonly source: string;
  readonly text: string;
  /** A private copy; absent when the result had none or it was over the cap. */
  readonly structured?: unknown;
}

type Card = NonNullable<ToolviewItem['card']>;

interface Table {
  readonly bySlot: ReadonlyMap<string, PluginToolviewSlot>;
  /** `<server>\0<tool>` → its one binding: the Loader lets one binding win each trigger. */
  readonly byTool: ReadonlyMap<string, PluginToolviewSlot>;
}

const EMPTY: Table = { bySlot: new Map(), byTool: new Map() };
const toolKey = (server: string, tool: string): string => `${server}\0${tool}`;
const decoder = new TextDecoder('utf-8', { fatal: true });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Each plugin's manifest name, read from the bytes the Loader compiled. */
function pluginNames(snapshots: readonly PluginBundleSnapshot[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const snapshot of snapshots) {
    const file = snapshot.files.find(each => each.path === PLUGIN_MANIFEST_FILE);
    const parsed = file === undefined
      ? undefined
      : parsePluginManifest(JSON.parse(decoder.decode(file.bytes)), { trustDomain: snapshot.trustDomain });
    // The Loader compiled these bytes, so a manifest that no longer parses is a Host defect.
    if (parsed?.ok !== true) throw new Error(`The snapshot of plugin ${snapshot.pluginId} carries no manifest the Loader accepts`);
    names.set(snapshot.pluginId, parsed.manifest.name);
  }
  return names;
}

function nameOf(names: ReadonlyMap<string, string>, pluginId: string): string {
  const name = names.get(pluginId);
  // The Loader names only plugins whose snapshots it compiled.
  if (name === undefined) throw new Error(`No snapshot of plugin ${pluginId} was compiled`);
  return name;
}

/** The bindings of a compiled profile, each one this desktop can open; any other refuses the generation. */
function tableOf(profile: CompiledPluginProfile): Table {
  const names = pluginNames(profile.snapshots);
  const servers = new Map(profile.connectedToolsets.map(toolset => [toolset.toolsetId, toolset.serverName]));
  const bySlot = new Map<string, PluginToolviewSlot>();
  const byTool = new Map<string, PluginToolviewSlot>();
  for (const { slotBindingId, pluginId, priority, binding, trigger } of profile.activeUiSlots) {
    const leaf = binding.mode === 'a2ui' && binding.catalogId !== undefined && binding.component !== undefined && binding.propsPointer !== undefined
      ? { catalogId: binding.catalogId, component: binding.component, propsPointer: binding.propsPointer }
      : undefined;
    if (!DESKTOP_MOUNTED_PLUGIN_SLOTS.has(binding.slot) || leaf === undefined || trigger?.kind !== 'operation') {
      throw new PluginSlotsError('slot_unsupported', pluginId, slotBindingId,
        `${slotBindingId} opens ${binding.slot} as ${binding.mode}; this desktop opens only chat.toolview cards of one catalog component after a tool result`);
    }
    const server = servers.get(trigger.toolsetId);
    // The Loader skips a slot whose operation's toolset it left out, so an active one always has its toolset.
    if (server === undefined) throw new Error(`${slotBindingId} opens after a tool of ${trigger.toolsetId}, which the profile does not connect`);
    const slot: PluginToolviewSlot = Object.freeze({
      slotBindingId, pluginId, pluginName: nameOf(names, pluginId), priority, server, tool: trigger.tool, ...leaf,
    });
    bySlot.set(slotBindingId, slot);
    byTool.set(toolKey(slot.server, slot.tool), slot);
  }
  return { bySlot, byTool };
}

/** A result's words and structured content, from an MCP `CallToolResult`-shaped tool output. */
function readResult(output: unknown): { readonly text: string; readonly structured?: unknown } | undefined {
  if (typeof output === 'string') return output.trim() === '' ? undefined : { text: cut(output) };
  if (!isRecord(output) || !Array.isArray(output.content)) return undefined;
  const words = output.content
    .flatMap(item => (isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []))
    .join('\n');
  const serialized = isRecord(output.structuredContent) ? JSON.stringify(output.structuredContent) : undefined;
  const structured = serialized !== undefined && Buffer.byteLength(serialized, 'utf8') <= TOOLVIEW_STRUCTURED_MAX_BYTES
    ? JSON.parse(serialized) as unknown
    : undefined;
  const text = words.trim() !== '' ? words : serialized === undefined ? undefined : JSON.stringify(output.structuredContent, null, 2);
  return text === undefined ? undefined : { text: cut(text), ...(structured === undefined ? {} : { structured }) };
}

function cut(text: string): string {
  const characters = [...text];
  return characters.length <= TOOLVIEW_TEXT_MAX_CHARACTERS ? text : `${characters.slice(0, TOOLVIEW_TEXT_MAX_CHARACTERS).join('')}…`;
}

const unresolved = () => ({ ok: false as const, reason: 'unresolved' as const });

/**
 * The active `chat.toolview` bindings of the published generation, and the plugin tool results they opened.
 *
 * The publisher switches the bindings through {@link participant}. {@link observe} sees every runtime event of a task
 * and keeps the results of tools an active binding names, in memory, the newest {@link TOOLVIEW_KEPT_RESULTS}; the
 * conversation reads them back per task with {@link toolviewItems}.
 */
export class PluginUiSlots {
  readonly #checkLeafProps: PluginGenUiValidator['checkLeafProps'];
  #active: Table = EMPTY;
  readonly #kept: Kept[] = [];
  #count = 0;
  /** Each kept result's card, for the binding and runtime it was drawn for. */
  readonly #cards = new Map<ToolviewKey, { readonly slot: PluginToolviewSlot; readonly runtime: GenUiRuntime; readonly card: Card | null }>();
  readonly #listeners = new Set<() => void>();

  /** `checkLeafProps` must be the one the Loader's policy checks fixtures with, so a card and its fixtures agree. */
  constructor(options: { readonly checkLeafProps: PluginGenUiValidator['checkLeafProps'] }) {
    this.#checkLeafProps = options.checkLeafProps;
  }

  /** Stages the next generation's bindings; commit switches to them and rollback back to those it replaced. */
  participant(): CompositionGenerationParticipant {
    return {
      name: PLUGIN_UI_SLOTS_PARTICIPANT,
      prepare: async next => {
        const staged = tableOf(next.profile);
        let replaced: Table | undefined;
        return {
          commit: async () => {
            replaced = this.#active;
            this.#switch(staged);
          },
          rollback: async () => {
            if (replaced !== undefined) this.#switch(replaced);
          },
          discard: async () => {},
        };
      },
    };
  }

  /** The active bindings, in the Loader's order. */
  toolviews(): readonly PluginToolviewSlot[] {
    return [...this.#active.bySlot.values()];
  }

  /** Called after the bindings or the kept results change. Returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * One runtime event of task `taskId`. Keeps a tool result an active binding names, when it is whole (no spill) and
   * not an error; any other event is ignored.
   */
  observe(taskId: string, event: AgentEvent): void {
    if (event.type !== 'tool_result' || event.mcp === undefined || event.isError === true || event.spill !== undefined) return;
    const slot = this.#active.byTool.get(toolKey(event.mcp.server, event.mcp.tool));
    const result = slot === undefined ? undefined : readResult(event.output);
    if (slot === undefined || result === undefined) return;
    this.#count += 1;
    this.#kept.push({ key: `v${this.#count}`, taskId, slotBindingId: slot.slotBindingId, source: slot.pluginName, ...result });
    for (const dropped of this.#kept.splice(0, Math.max(0, this.#kept.length - TOOLVIEW_KEPT_RESULTS))) this.#cards.delete(dropped.key);
    this.#notify();
  }

  /** The kept results of task `taskId` in the order they came in, each with its card while its binding is active. */
  toolviewItems(taskId: string, runtime: GenUiRuntime): Omit<ToolviewItem, 'folded'>[] {
    return this.#kept.filter(kept => kept.taskId === taskId).map(kept => {
      const item = { kind: 'toolview' as const, key: kept.key, slotBindingId: kept.slotBindingId, source: kept.source, text: kept.text };
      const slot = this.#active.bySlot.get(kept.slotBindingId);
      return slot === undefined ? item : { ...item, card: this.#card(kept, slot, runtime) };
    });
  }

  #card(kept: Kept, slot: PluginToolviewSlot, runtime: GenUiRuntime): Card | null {
    const cached = this.#cards.get(kept.key);
    if (cached?.slot === slot && cached.runtime === runtime) return cached.card;
    const card = this.#draw(kept, slot, runtime);
    this.#cards.set(kept.key, { slot, runtime, card });
    return card;
  }

  #draw(kept: Kept, slot: PluginToolviewSlot, runtime: GenUiRuntime): Card | null {
    const shownAsText = (why: string): null => {
      console.warn(`Plugin card ${slot.slotBindingId} (${kept.key}) is shown as text: ${why}`);
      return null;
    };
    const props = kept.structured === undefined ? undefined : selectPointer(kept.structured, slot.propsPointer);
    if (!isRecord(props)) return shownAsText(`the result has no object at ${slot.propsPointer}`);
    const problem = this.#checkLeafProps(slot.catalogId, slot.component, props);
    if (problem !== undefined) return shownAsText(`the result for ${slot.component} ${problem}`);
    const created = HostSurfaceItem.create(
      runtime.itemConfig(kept.key, 'card', unresolved),
      { components: [{ id: 'root', component: 'Card', child: 'leaf' }, { ...props, id: 'leaf', component: slot.component, '@catalogId': slot.catalogId }] },
      { uiInitial: {} },
    );
    if (!created.ok) return shownAsText(`gen-ui refused it (${created.errors.map(error => error.code).join(', ')})`);
    return { component: slot.component, surface: created.item.readForRenderer(runtime.rendererCatalogIds) };
  }

  #switch(table: Table): void {
    this.#active = table;
    this.#cards.clear();
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

/** The Loader's Stage 4 detail of a slot conflict, which names the plugin that holds the trigger first. */
const CONFLICT_DETAIL = /^opens on the same trigger as (\S+) at \//u;

/**
 * The two plugins of a refused compile's slot conflict: the one holding the trigger and the one the Loader refused,
 * each with its manifest name. `undefined` when the refusal is not a slot conflict.
 */
export function pluginSlotConflict(
  result: CompilePluginProfileResult,
  snapshots: readonly PluginBundleSnapshot[],
): PluginSlotConflict | undefined {
  if (result.ok || result.failedPluginId === undefined) return undefined;
  const issue = result.issues.find(each => each.code === 'manifest_cross_plugin_conflict' && each.pointer.startsWith('/ui/slots/'));
  const first = issue === undefined ? undefined : CONFLICT_DETAIL.exec(issue.detail)?.[1];
  if (first === undefined) return undefined;
  const names = pluginNames(snapshots.filter(snapshot => snapshot.pluginId === first || snapshot.pluginId === result.failedPluginId));
  const named = (pluginId: string) => ({ pluginId, name: nameOf(names, pluginId) });
  return { first: named(first), second: named(result.failedPluginId) };
}
