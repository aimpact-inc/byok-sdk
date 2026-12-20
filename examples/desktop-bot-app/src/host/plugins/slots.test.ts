import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateSnapshot } from '@aimpact-inc/fin-ui-spec';
import clientPackage from '@byok-sdk/client/package.json' with { type: 'json' };
import {
  compilePluginProfile, CompositionGenerationPublisher, pluginOperationReviewKey, snapshotPluginBundle,
  type CompiledPluginProfile, type CompilePluginProfileResult, type CompositionGenerationParticipant, type HostPluginPolicy,
  type PluginBundleSnapshot, type PluginGenUiValidator,
} from '@byok-sdk/client/plugin-profile';
import type { AgentEvent } from '@byok-sdk/protocol';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import nshPin from '../../../scripts/nsh-pin.json' with { type: 'json' };
import { createGenUiRuntime } from '../genui/config.ts';
import { checkLeafProps, DEV_CATALOG_ID, DEV_COMPONENTS, DEV_GENUI_CATALOG } from '../genui/dev-assembly.ts';
import { approvePilot, PILOTS_ROOT, snapshotPilot, type PilotName } from './pilot-server.test-support.ts';
import { desktopPluginPolicy } from './policy.ts';
import {
  PLUGIN_UI_SLOTS_PARTICIPANT, pluginSlotConflict, PluginSlotsError, PluginUiSlots, TOOLVIEW_KEPT_RESULTS, TOOLVIEW_STRUCTURED_MAX_BYTES,
  TOOLVIEW_TEXT_MAX_CHARACTERS, type PluginToolviewSlot,
} from './slots.ts';

const RENEWALS = 'local.creator.contract-renewals';
const RESEARCH_LOCAL = 'local.creator.cn-equity-research';
const RESEARCH = 'com.aimpact.ext.cn-equity-research';
const FIN_UI = 'aimpact-inc/fin-ui/finance/v1';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** The Host's dev-ui checks, as the Loader's policy carries them: the same `checkLeafProps` the slots draw with. */
const DEV_GEN_UI: PluginGenUiValidator = {
  catalogs: new Map([[DEV_CATALOG_ID, DEV_COMPONENTS]]),
  checkSurfaces: () => ({ ok: false, detail: 'the pilots declare no surfaces' }),
  checkLeafProps,
};

/** With fin-ui's own snapshot contract beside dev-ui, as a finance build offers it. */
const FINANCE_GEN_UI: PluginGenUiValidator = {
  ...DEV_GEN_UI,
  catalogs: new Map([...DEV_GEN_UI.catalogs, [FIN_UI, new Set(['ValuationSensitivity'])]]),
  checkLeafProps(catalogId, component, props) {
    if (catalogId !== FIN_UI) return checkLeafProps(catalogId, component, props);
    const checked = validateSnapshot('valuation_sensitivity', props);
    return checked.ok ? undefined : `is invalid: ${checked.issues[0]?.message ?? 'unknown'}`;
  },
};

const RUNTIME = createGenUiRuntime({ catalogs: [DEV_GENUI_CATALOG] });
const decoder = new TextDecoder();

let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), 'plugin-slots-')); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

function manifestOf(snapshot: PluginBundleSnapshot): ByokPluginManifest {
  const file = snapshot.files.find(each => each.path === 'byok.plugin.json');
  if (file === undefined) throw new Error(`${snapshot.pluginId} has no manifest`);
  return JSON.parse(decoder.decode(file.bytes)) as ByokPluginManifest;
}

/** The desktop policy over the Host's own facts; every read operation of `snapshots` is reviewed. */
function policy(snapshots: readonly PluginBundleSnapshot[], genUi = DEV_GEN_UI): HostPluginPolicy {
  return desktopPluginPolicy({
    productId: 'desktop-test', profileId: 'profile-1', hostByokVersion: clientPackage.version, nshRuntimeVersion: nshPin.version,
    hostStorageRoot: tmp,
    reviewedReadBindings: snapshots.flatMap(snapshot => (manifestOf(snapshot).operations ?? [])
      .filter(operation => operation.effect === 'read').map(operation => pluginOperationReviewKey(snapshot, operation))),
    reviewedSnapshotBindings: [], reservedSkillIds: [], reservedToolsetIds: [], reservedReportKinds: [],
    genUi,
  });
}

/** Each plugin approved in full, at one priority unless `priorities` gives each its own. */
function compile(snapshots: readonly PluginBundleSnapshot[], hostPolicy: HostPluginPolicy, priorities?: readonly number[]): CompilePluginProfileResult {
  return compilePluginProfile(
    snapshots.map((snapshot, index) => ({ snapshot, approvalGrant: approvePilot(snapshot), priority: priorities?.[index] ?? index })),
    hostPolicy,
  );
}

function profileOf(result: CompilePluginProfileResult): CompiledPluginProfile {
  if (!result.ok) throw new Error(`compile failed: ${result.status} ${JSON.stringify(result.issues)}`);
  return result.profile;
}

const pilots = (...names: PilotName[]) => Promise.all(names.map(name => snapshotPilot(name)));

interface FixtureResult {
  readonly content: readonly { readonly type: string; readonly text: string }[];
  readonly structuredContent: Readonly<Record<string, unknown>>;
}

async function fixtureResults(name: PilotName, toolset: string, tool: string): Promise<FixtureResult[]> {
  const file = path.join(PILOTS_ROOT, name, 'fixtures', 'tools', toolset, `${tool}.json`);
  return (JSON.parse(await readFile(file, 'utf8')) as { cases: { result: FixtureResult }[] }).cases.map(each => each.result);
}

const result = (server: string, tool: string, output: unknown, extra: Partial<Extract<AgentEvent, { type: 'tool_result' }>> = {}): AgentEvent =>
  ({ type: 'tool_result', tool: `mcp__${server}__${tool}`, mcp: { server, tool }, output, toolCallId: 'call-1', ...extra });

/** A local-creator plugin whose one slot opens spreadsheets in the workspace panel. */
async function sheetsPlugin(id: string, name: string): Promise<PluginBundleSnapshot> {
  const manifest = {
    schemaVersion: '1.0', id, name, version: '0.1.0', description: 'Opens spreadsheets.', engines: { byok: '>=0.57.0 <1.0.0' },
    requires: ['officeEditors.excel'],
    ui: { slots: [{ id: 'sheet', slot: 'workspace.panel', mode: 'builtin', whenArtifactMime: XLSX, widget: 'officers/excelrs-nsh' }] },
  };
  const directory = path.join(tmp, id);
  await mkdir(directory);
  await writeFile(path.join(directory, 'byok.plugin.json'), JSON.stringify(manifest));
  const snapshot = await snapshotPluginBundle(directory, { trustDomain: 'local-creator' });
  if (!snapshot.ok) throw new Error(`snapshot failed: ${JSON.stringify(snapshot.issues)}`);
  return snapshot.snapshot;
}

/** The desktop policy with the office editors it lacks, as a desktop that had them would state it. */
function withOfficeEditors(base: HostPluginPolicy): HostPluginPolicy {
  return { ...base, availableCapabilities: new Set([...base.availableCapabilities, 'officeEditors.excel']) };
}

/**
 * The server a pilot's tool results come from, read from its compiled profile (the derived toolset key is the
 * Loader's, never spelled here): its slot opens after a tool of its one connected toolset.
 */
function serverOf(profile: CompiledPluginProfile, pluginId: string): string {
  const slot = profile.activeUiSlots.find(each => each.pluginId === pluginId);
  const toolset = profile.connectedToolsets.find(each => each.pluginId === pluginId);
  if (slot?.trigger?.kind !== 'operation' || toolset === undefined) throw new Error(`${pluginId} has no toolview slot on a connected toolset`);
  expect(slot.trigger.toolsetId).toBe(toolset.toolsetId);
  return toolset.serverName;
}

const renewalsSlot = (server: string, priority = 0): PluginToolviewSlot => ({
  slotBindingId: `${RENEWALS}/renewals-card`, pluginId: RENEWALS, pluginName: 'Contract renewals', priority,
  server, tool: 'renewals_due', catalogId: DEV_CATALOG_ID, component: 'StructuredDetails', propsPointer: '/widgetSpec',
});
const equitySlot = (server: string, priority = 1): PluginToolviewSlot => ({
  slotBindingId: `${RESEARCH_LOCAL}/dcf-card`, pluginId: RESEARCH_LOCAL, pluginName: 'A股财报核验与估值工作台', priority,
  server, tool: 'compute_dcf_valuation', catalogId: DEV_CATALOG_ID, component: 'MetricCards', propsPointer: '/widgetSpec',
});

describe('plugin UI slots: the generation participant', () => {
  it('switches the active chat.toolview bindings with each published generation', async () => {
    const [renewals, equity] = await pilots('contract-renewals', 'cn-equity-research-local');
    const slots = new PluginUiSlots({ checkLeafProps });
    let changes = 0;
    slots.onChange(() => { changes += 1; });
    const publisher = new CompositionGenerationPublisher([slots.participant()]);

    const profile = profileOf(compile([renewals!, equity!], policy([renewals!, equity!])));
    expect(await publisher.publish(profile)).toMatchObject({ ok: true });
    expect(slots.toolviews()).toEqual([renewalsSlot(serverOf(profile, RENEWALS)), equitySlot(serverOf(profile, RESEARCH_LOCAL))]);
    expect(changes).toBe(1);

    // Uninstalling the renewals plugin is a publish without it: its binding goes, the other stays.
    const one = profileOf(compile([equity!], policy([equity!])));
    expect(await publisher.publish(one)).toMatchObject({ ok: true });
    expect(slots.toolviews()).toEqual([equitySlot(serverOf(one, RESEARCH_LOCAL), 0)]);
    expect(changes).toBe(2);
  });

  it('restores the bindings it replaced when a later participant fails to commit, and keeps them when one fails to prepare', async () => {
    const [renewals, equity] = await pilots('contract-renewals', 'cn-equity-research-local');
    const slots = new PluginUiSlots({ checkLeafProps });
    let failing: 'prepare' | 'commit' | undefined;
    const later: CompositionGenerationParticipant = {
      name: 'later',
      prepare: async () => {
        if (failing === 'prepare') throw new Error('later cannot prepare');
        return {
          commit: async () => { if (failing === 'commit') throw new Error('later cannot commit'); },
          rollback: async () => {},
          discard: async () => {},
        };
      },
    };
    const publisher = new CompositionGenerationPublisher([slots.participant(), later]);
    expect(await publisher.publish(profileOf(compile([renewals!], policy([renewals!]))))).toMatchObject({ ok: true });
    const both = profileOf(compile([renewals!, equity!], policy([renewals!, equity!])));
    const renewalsOnly = [renewalsSlot(serverOf(both, RENEWALS))];

    failing = 'commit';
    expect(await publisher.publish(both)).toMatchObject({ ok: false, reason: 'commit-failed', participant: 'later' });
    expect(slots.toolviews()).toEqual(renewalsOnly);

    failing = 'prepare';
    expect(await publisher.publish(both)).toMatchObject({ ok: false, reason: 'prepare-failed', participant: 'later' });
    expect(slots.toolviews()).toEqual(renewalsOnly);

    failing = undefined;
    expect(await publisher.publish(both)).toMatchObject({ ok: true });
    expect(slots.toolviews()).toEqual([...renewalsOnly, equitySlot(serverOf(both, RESEARCH_LOCAL))]);
  });

  it('refuses a generation with a binding this desktop cannot open, naming the plugin', async () => {
    const sheets = await sheetsPlugin('local.creator.sheets', 'Sheets');
    const profile = profileOf(compile([sheets], withOfficeEditors(policy([]))));
    expect(profile.activeUiSlots.map(slot => slot.slotBindingId)).toEqual(['local.creator.sheets/sheet']);

    const slots = new PluginUiSlots({ checkLeafProps });
    const published = await new CompositionGenerationPublisher([slots.participant()]).publish(profile);
    expect(published).toMatchObject({ ok: false, reason: 'prepare-failed', participant: PLUGIN_UI_SLOTS_PARTICIPANT });
    const error = published.ok || !('error' in published) ? undefined : published.error;
    expect(error).toBeInstanceOf(PluginSlotsError);
    expect(error).toMatchObject({ code: 'slot_unsupported', pluginId: 'local.creator.sheets', slotBindingId: 'local.creator.sheets/sheet' });
    expect(slots.toolviews()).toEqual([]);
  });

  it('never receives the official equity pilot\'s spreadsheet panel: the desktop policy has no office editors', async () => {
    const [research] = await pilots('cn-equity-research');
    const compiled = compile([research!], policy([research!], FINANCE_GEN_UI));
    expect(compiled).toMatchObject({ ok: true, status: 'degraded' });
    const profile = profileOf(compiled);
    expect(profile.degradedNotices).toContainEqual(
      { reason: 'capability-unavailable', pluginId: RESEARCH, capability: 'officeEditors.excel', skippedTarget: '/ui/slots/1' });
    expect(profile.activeUiSlots.filter(slot => slot.binding.slot === 'workspace.panel')).toEqual([]);

    const slots = new PluginUiSlots({ checkLeafProps: FINANCE_GEN_UI.checkLeafProps });
    expect(await new CompositionGenerationPublisher([slots.participant()]).publish(profile)).toMatchObject({ ok: true });
    expect(slots.toolviews()).toEqual([]);
  });
});

describe('plugin UI slots: a slot conflict', () => {
  it('reaches the person as the Loader\'s refusal, naming both plugins by ID and by name', async () => {
    const first = await sheetsPlugin('local.creator.sheets', 'Sheets');
    const second = await sheetsPlugin('local.creator.grid', 'Grid viewer');
    const refused = compile([first, second], withOfficeEditors(policy([])), [0, 0]);
    expect(refused).toMatchObject({ ok: false, status: 'invalid', failedPluginId: 'local.creator.grid' });
    expect(pluginSlotConflict(refused, [first, second])).toEqual({
      first: { pluginId: 'local.creator.sheets', name: 'Sheets' },
      second: { pluginId: 'local.creator.grid', name: 'Grid viewer' },
    });

    // At different priorities the higher one wins the trigger, and nothing conflicts.
    const ordered = compile([first, second], withOfficeEditors(policy([])), [0, 1]);
    expect(pluginSlotConflict(ordered, [first, second])).toBeUndefined();
    expect(profileOf(ordered).activeUiSlots.map(slot => slot.slotBindingId)).toEqual(['local.creator.grid/sheet']);

    // Any other refusal is not a slot conflict.
    const office = compile([first], policy([]));
    expect(office).toMatchObject({ ok: false, status: 'blocked' });
    expect(pluginSlotConflict(office, [first])).toBeUndefined();
  });
});

describe('plugin UI slots: chat.toolview results', () => {
  async function published(...names: PilotName[]) {
    const snapshots = await pilots(...names);
    const slots = new PluginUiSlots({ checkLeafProps });
    const publisher = new CompositionGenerationPublisher([slots.participant()]);
    const profile = profileOf(compile(snapshots, policy(snapshots)));
    expect(await publisher.publish(profile)).toMatchObject({ ok: true });
    return { slots, publisher, snapshots, server: (pluginId: string) => serverOf(profile, pluginId) };
  }

  it('draws each pilot\'s fixture result as its card, and as plain text once a publish drops the binding', async () => {
    const { slots, publisher, snapshots, server } = await published('contract-renewals', 'cn-equity-research-local');
    const renewals = await fixtureResults('contract-renewals', 'renewals', 'renewals_due');
    const equity = await fixtureResults('cn-equity-research-local', 'equity-data', 'compute_dcf_valuation');
    for (const output of renewals) slots.observe('task-renewals', result(server(RENEWALS), 'renewals_due', output));
    for (const output of equity) slots.observe('task-equity', result(server(RESEARCH_LOCAL), 'compute_dcf_valuation', output));

    const drawn = slots.toolviewItems('task-renewals', RUNTIME);
    expect(drawn.map(item => [item.slotBindingId, item.source, item.text, item.card?.component])).toEqual(
      renewals.map(output => [`${RENEWALS}/renewals-card`, 'Contract renewals', output.content[0]!.text, 'StructuredDetails']));
    for (const [index, item] of drawn.entries()) {
      const surface = JSON.stringify(item.card?.surface);
      expect(surface).toContain(`"component":"StructuredDetails"`);
      expect(surface).toContain(`"@catalogId":"${DEV_CATALOG_ID}"`);
      expect(surface).toContain(JSON.stringify(renewals[index]!.structuredContent.widgetSpec).slice(1, 40));
    }
    expect(slots.toolviewItems('task-equity', RUNTIME).map(item => item.card?.component)).toEqual(equity.map(() => 'MetricCards'));
    // A task's results are its own.
    expect(slots.toolviewItems('task-other', RUNTIME)).toEqual([]);

    // The renewals plugin is uninstalled: the same history reads as text; nothing kept named a renderer.
    expect(await publisher.publish(profileOf(compile([snapshots[1]!], policy([snapshots[1]!]))))).toMatchObject({ ok: true });
    expect(slots.toolviewItems('task-renewals', RUNTIME)).toEqual(drawn.map(({ card: _card, ...item }) => item));
    expect(slots.toolviewItems('task-equity', RUNTIME).map(item => item.card?.component)).toEqual(equity.map(() => 'MetricCards'));

    // Installed again, the binding of the same slot ID draws the same results once more.
    expect(await publisher.publish(profileOf(compile(snapshots, policy(snapshots))))).toMatchObject({ ok: true });
    expect(slots.toolviewItems('task-renewals', RUNTIME).map(item => item.card?.component)).toEqual(renewals.map(() => 'StructuredDetails'));
  });

  it('shows a result its leaf check refuses as text, and only that card', async () => {
    const { slots, server } = await published('contract-renewals');
    const renewals = server(RENEWALS);
    const [good] = await fixtureResults('contract-renewals', 'renewals', 'renewals_due');
    const spec = good!.structuredContent.widgetSpec as { sections: { rows: unknown[] }[] };
    const repeated = {
      ...good!,
      structuredContent: { widgetSpec: { ...spec, sections: [{ ...spec.sections[0], rows: [...spec.sections[0]!.rows, ...spec.sections[0]!.rows] }] } },
    };
    const verified = { ...good!, structuredContent: { widgetSpec: { ...spec, verified: true } } };
    const missing = { content: [{ type: 'text', text: 'No card here' }], structuredContent: { contracts: [] } };
    const textOnly = { content: [{ type: 'text', text: 'Plain words' }] };
    for (const output of [good, repeated, verified, missing, textOnly, good]) slots.observe('task-1', result(renewals, 'renewals_due', output));

    const items = slots.toolviewItems('task-1', RUNTIME);
    expect(items.map(item => item.card === null ? null : item.card?.component)).toEqual(['StructuredDetails', null, null, null, null, 'StructuredDetails']);
    expect(items.map(item => item.text)).toEqual([
      good!.content[0]!.text, repeated.content[0]!.text, verified.content[0]!.text, 'No card here', 'Plain words', good!.content[0]!.text,
    ]);
    expect(items.map(item => item.key)).toEqual(['v1', 'v2', 'v3', 'v4', 'v5', 'v6']);
  });

  it('keeps only whole, successful results of a tool an active binding names', async () => {
    const slots = new PluginUiSlots({ checkLeafProps });
    const [good] = await fixtureResults('contract-renewals', 'renewals', 'renewals_due');
    const [snapshot] = await pilots('contract-renewals');
    const profile = profileOf(compile([snapshot!], policy([snapshot!])));
    const renewals = serverOf(profile, RENEWALS);
    // Before any generation no binding is active.
    slots.observe('task-1', result(renewals, 'renewals_due', good));
    expect(await new CompositionGenerationPublisher([slots.participant()]).publish(profile)).toMatchObject({ ok: true });

    const spill = { field: 'output', totalBytes: 10, omittedBytes: 5, contentType: 'application/json', unstoredReason: 'too large' } as const;
    for (const event of [
      { type: 'tool_use', tool: 'renewals_due', mcp: { server: renewals, tool: 'renewals_due' }, input: { days: 5 } },
      { type: 'tool_result', tool: 'renewals_due', output: good },
      result(renewals, 'renewals_due', good, { isError: true }),
      result(renewals, 'renewals_due', good, { spill }),
      result(renewals, 'other_tool', good),
      result(`${renewals}-other`, 'renewals_due', good),
      result(renewals, 'renewals_due', { content: [] }),
      result(renewals, 'renewals_due', 42),
    ] satisfies AgentEvent[]) slots.observe('task-1', event);
    expect(slots.toolviewItems('task-1', RUNTIME)).toEqual([]);

    // A subagent's call counts as its task's.
    slots.observe('task-1', result(renewals, 'renewals_due', good, { agentPath: ['researcher'] }));
    expect(slots.toolviewItems('task-1', RUNTIME)).toHaveLength(1);
  });

  it('keeps the newest results and calls its listeners for each one kept', async () => {
    const { slots, server } = await published('contract-renewals');
    const renewals = server(RENEWALS);
    const [good] = await fixtureResults('contract-renewals', 'renewals', 'renewals_due');
    let changes = 0;
    const stop = slots.onChange(() => { changes += 1; });
    for (let index = 0; index <= TOOLVIEW_KEPT_RESULTS; index += 1) slots.observe('task-1', result(renewals, 'renewals_due', good));
    expect(changes).toBe(TOOLVIEW_KEPT_RESULTS + 1);
    const items = slots.toolviewItems('task-1', RUNTIME);
    expect(items).toHaveLength(TOOLVIEW_KEPT_RESULTS);
    expect(items[0]!.key).toBe('v2');
    stop();
    slots.observe('task-1', result(renewals, 'renewals_due', good));
    expect(changes).toBe(TOOLVIEW_KEPT_RESULTS + 1);
  });

  it('keeps a result\'s words, else its structured content as text, cut when long, and no card past the size cap', async () => {
    const { slots, server } = await published('contract-renewals');
    const renewals = server(RENEWALS);
    const [good] = await fixtureResults('contract-renewals', 'renewals', 'renewals_due');
    slots.observe('task-1', result(renewals, 'renewals_due', { content: [], structuredContent: good!.structuredContent }));
    slots.observe('task-1', result(renewals, 'renewals_due', {
      content: [{ type: 'text', text: 'Large' }], structuredContent: { ...good!.structuredContent, padding: 'x'.repeat(TOOLVIEW_STRUCTURED_MAX_BYTES) },
    }));
    slots.observe('task-1', result(renewals, 'renewals_due', { ...good!, content: [{ type: 'text', text: '续'.repeat(TOOLVIEW_TEXT_MAX_CHARACTERS + 1) }] }));
    const [structured, large, long] = slots.toolviewItems('task-1', RUNTIME);
    expect(structured).toMatchObject({ text: JSON.stringify(good!.structuredContent, null, 2), card: { component: 'StructuredDetails' } });
    expect(large).toMatchObject({ text: 'Large', card: null });
    expect(long).toMatchObject({ text: `${'续'.repeat(TOOLVIEW_TEXT_MAX_CHARACTERS)}…`, card: { component: 'StructuredDetails' } });
  });
});
