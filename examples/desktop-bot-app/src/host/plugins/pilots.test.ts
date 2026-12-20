import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateSnapshot } from '@aimpact-inc/fin-ui-spec';
import { connectMcpHttp, type McpRemoteClient } from '@byok-sdk/client';
import { McpServerToolError } from '@byok-sdk/client/mcp-server';
import clientPackage from '@byok-sdk/client/package.json' with { type: 'json' };
import {
  compilePluginProfile, pluginCapabilityDigest, pluginOperationReviewKey,
  type CompiledPluginProfile, type CompilePluginProfileResult, type HostPluginPolicy, type PluginBundleSnapshot,
  type PluginGenUiValidator, type UserPluginApprovalGrant,
} from '@byok-sdk/client/plugin-profile';
import { validateResultOutcome } from '@byok-sdk/protocol';
import {
  parsePluginManifest, PLUGIN_TRUST_DOMAINS, type ByokPluginManifest, type HostCapabilityDependency,
} from '@byok-sdk/protocol/plugin-manifest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleRenewals, renewals } from '../../../extensions/starter.ts';
import nshPin from '../../../scripts/nsh-pin.json' with { type: 'json' };
import {
  installPilot, PILOT_NAMES, PILOTS, PILOTS_ROOT, snapshotPilot, startPilotMcpServer, type PilotMcpServer, type PilotName,
} from './pilot-server.test-support.ts';

const RESEARCH = 'com.aimpact.ext.cn-equity-research';
const RESEARCH_LOCAL = 'local.creator.cn-equity-research';
const RENEWALS = 'local.creator.contract-renewals';
const DEV_UI = 'aimpact-inc/nsh-dev-ui/dev/v1';
const FIN_UI = 'aimpact-inc/fin-ui/finance/v1';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// --- The A1 desktop Host, stated as facts -------------------------------------------------------

/** What the Personal Host desktop offers in Phase A1: no plugin script runner and no dynamic panels. */
const A1_DESKTOP_CAPABILITIES: readonly HostCapabilityDependency[] = [
  'secretStore', 'mcpHub', 'skillSelection', 'routines', 'genUi',
  'officeEditors.excel', 'officeEditors.word', 'officeEditors.pdf',
];

/**
 * Leaf catalog proposal §5 appendix: the schemas of the two dev-ui components
 * the pilots render, with `StatCardItem` inlined.
 */
const DEV_UI_SCHEMAS = {
  MetricCards: {
    type: 'object',
    additionalProperties: false,
    properties: {
      component: { const: 'MetricCards' },
      compare: { type: 'string', maxLength: 128 },
      stats: {
        type: 'array', minItems: 1, maxItems: 8,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'label', 'value'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 64 },
            label: { type: 'string', minLength: 1, maxLength: 128 },
            detail: { type: 'string', maxLength: 128 },
            value: { type: 'string', minLength: 1, maxLength: 64 },
            delta: { type: 'string', maxLength: 64 },
            trend: { type: 'string', enum: ['up', 'down'] },
            values: { type: 'array', minItems: 2, maxItems: 64, items: { type: 'number' } },
          },
        },
      },
    },
    required: ['component', 'stats'],
  },
  StructuredDetails: {
    type: 'object',
    additionalProperties: false,
    properties: {
      component: { const: 'StructuredDetails' },
      title: { type: 'string', minLength: 1, maxLength: 128 },
      kind: { type: 'string', maxLength: 64 },
      sections: {
        type: 'array', minItems: 1, maxItems: 12,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'label', 'rows'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 64 },
            label: { type: 'string', minLength: 1, maxLength: 128 },
            collapsed: { type: 'boolean' },
            rows: {
              type: 'array', minItems: 1, maxItems: 32,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'label'],
                properties: {
                  id: { type: 'string', minLength: 1, maxLength: 64 },
                  label: { type: 'string', minLength: 1, maxLength: 128 },
                  detail: { type: 'string', maxLength: 256 },
                  value: { type: 'string', maxLength: 256 },
                  tags: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 48 } },
                },
              },
            },
          },
        },
      },
    },
    required: ['component', 'title', 'sections'],
  },
} as const;

const duplicate = (ids: readonly string[]) => ids.find((id, index) => ids.indexOf(id) !== index);

/**
 * Knows only the components the pilots render. dev-ui props are checked
 * against the appendix schemas and the §3.4 unique-ID rules; the finance card
 * against fin-ui's own snapshot contract.
 */
const PILOT_GEN_UI: PluginGenUiValidator = {
  catalogs: new Map([
    [DEV_UI, new Set(Object.keys(DEV_UI_SCHEMAS))],
    [FIN_UI, new Set(['ValuationSensitivity'])],
  ]),
  checkSurfaces: () => ({ ok: false, detail: 'the pilots declare no surfaces' }),
  checkLeafProps(catalogId, component, props) {
    if (catalogId === FIN_UI && component === 'ValuationSensitivity') {
      const checked = validateSnapshot('valuation_sensitivity', props);
      return checked.ok ? undefined : `${checked.issues[0]!.path.join('/')}: ${checked.issues[0]!.message}`;
    }
    if (catalogId !== DEV_UI || (component !== 'MetricCards' && component !== 'StructuredDetails')) return `${component} is unknown`;
    const checked = validateResultOutcome({ contract: 'dev-ui.leaf-props', schema: DEV_UI_SCHEMAS[component] }, props);
    if (!checked.ok) return `${checked.issues[0]?.pointer ?? ''} ${checked.issues[0]?.message ?? checked.reason}`;
    const repeated = component === 'MetricCards'
      ? duplicate((props as { stats: { id: string }[] }).stats.map(stat => stat.id))
      : (props as { sections: { id: string; rows: { id: string }[] }[] }).sections
        .map(section => duplicate(section.rows.map(row => row.id)))
        .find(id => id !== undefined) ?? duplicate((props as { sections: { id: string }[] }).sections.map(section => section.id));
    return repeated === undefined ? undefined : `repeats the ID ${repeated}`;
  },
};

/** The A1 desktop policy; `reviewed` are the read operations the Host has reviewed as read-only. */
function a1DesktopPolicy(storeRoot: string, reviewed: readonly PluginBundleSnapshot[] = [], overrides: Partial<HostPluginPolicy> = {}): HostPluginPolicy {
  return {
    hostKind: 'personal-desktop',
    productId: 'desktop-bot-app',
    profileId: 'profile-1',
    hostByokVersion: clientPackage.version,
    nshRuntimeVersion: nshPin.version,
    availableCapabilities: new Set(A1_DESKTOP_CAPABILITIES),
    verifiedPluginScriptRunner: false,
    reviewedReadBindings: new Set(reviewed.flatMap(snapshot => readOperations(snapshot).map(operation => pluginOperationReviewKey(snapshot, operation)))),
    reviewedSnapshotBindings: new Set(),
    reservedHostSkillIds: new Set(),
    reservedToolsetIds: new Set(),
    reservedReportKinds: new Set(),
    snapshotStoreRoot: path.join(storeRoot, 'snapshots'),
    genUi: PILOT_GEN_UI,
    ...overrides,
  };
}

function manifestOf(snapshot: PluginBundleSnapshot): ByokPluginManifest {
  const bytes = snapshot.files.find(file => file.path === 'byok.plugin.json')!.bytes;
  return JSON.parse(new TextDecoder().decode(bytes)) as ByokPluginManifest;
}

function readOperations(snapshot: PluginBundleSnapshot) {
  return (manifestOf(snapshot).operations ?? []).filter(operation => operation.effect === 'read');
}

/** A person's approval of everything the plugin asks for, for one Bot. */
function approve(snapshot: PluginBundleSnapshot): UserPluginApprovalGrant {
  const manifest = manifestOf(snapshot);
  const toolsets = manifest.toolsets ?? [];
  return {
    pluginId: manifest.id,
    approvedVersion: manifest.version,
    approvedContentDigest: snapshot.contentDigest,
    approvedCapabilityDigest: pluginCapabilityDigest(manifest),
    approvedNetworkHosts: toolsets.flatMap(toolset => (toolset.transport === 'http'
      ? [new URL(toolset.url).hostname]
      : [...(toolset.permissions?.network?.hosts ?? [])])),
    approvedSecretRefsByToolset: Object.fromEntries(toolsets.map(toolset => [toolset.id, toolset.transport === 'http'
      ? (toolset.auth.secretKey === undefined ? [] : [toolset.auth.secretKey])
      : (toolset.credentials ?? []).map(credential => credential.secret)])),
    approvedSlotIds: (manifest.ui?.slots ?? []).map(slot => slot.id),
    approvalRevision: 'revision-1',
    approvedFilesystem: { pluginData: 'none', taskWorkspace: 'none' },
    approvedBotsByToolset: Object.fromEntries(toolsets.map(toolset => [toolset.id, ['bot-1']])),
    enabledRoutineIds: (manifest.routines ?? []).map(routine => routine.id),
  };
}

function compile(snapshots: readonly PluginBundleSnapshot[], policy: HostPluginPolicy): CompilePluginProfileResult {
  return compilePluginProfile(snapshots.map((snapshot, priority) => ({ snapshot, approvalGrant: approve(snapshot), priority })), policy);
}

function profileOf(result: CompilePluginProfileResult): CompiledPluginProfile {
  if (!result.ok) throw new Error(`compile failed: ${result.status} ${JSON.stringify(result.issues)}`);
  return result.profile;
}

function fixtureCases(name: PilotName, toolset: string, tool: string) {
  const file = path.join(PILOTS_ROOT, name, 'fixtures', 'tools', toolset, `${tool}.json`);
  return (JSON.parse(readFileSync(file, 'utf8')) as { cases: { input: Record<string, unknown>; result: Record<string, unknown> }[] }).cases;
}

// --- Tests -------------------------------------------------------------------------------------

let tmp: string;
let server: PilotMcpServer | undefined;
const clients: McpRemoteClient[] = [];
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'pilots-'));
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await server?.close();
  server = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

async function connect(url: string): Promise<McpRemoteClient> {
  const client = await connectMcpHttp({ url });
  clients.push(client);
  return client;
}

describe('pilot plugin packages', () => {
  it('pass Stage 1 for their own trust domain, and no other domain admits them', () => {
    for (const name of PILOT_NAMES) {
      const raw: unknown = JSON.parse(readFileSync(path.join(PILOTS_ROOT, name, 'byok.plugin.json'), 'utf8'));
      expect(parsePluginManifest(raw, { trustDomain: PILOTS[name] }), name).toMatchObject({ ok: true });
      for (const domain of PLUGIN_TRUST_DOMAINS.filter(domain => domain !== PILOTS[name])) {
        const other = parsePluginManifest(raw, { trustDomain: domain });
        expect(other.ok ? [] : other.issues.map(issue => issue.code), `${name} as ${domain}`).toContain('manifest_trust_domain_mismatch');
      }
    }
  });

  it('compile under the A1 desktop policy: the equity DCF script waits for a verified runner', async () => {
    const [research, local, renewal] = await Promise.all(PILOT_NAMES.map(name => snapshotPilot(name)));
    const policy = a1DesktopPolicy(tmp, [research!, local!, renewal!]);
    const data = `${RESEARCH}.tool.equity-data`;
    const notes = `${RESEARCH}.tool.research-notes`;

    const official = compile([research!], policy);
    expect(official).toMatchObject({ ok: true, status: 'degraded' });
    const officialProfile = profileOf(official);
    expect(officialProfile.degradedNotices).toEqual([
      { reason: 'capability-unavailable', pluginId: RESEARCH, capability: 'runtime.byokNode', skippedTarget: '/toolsets/0' },
      { reason: 'dependency-skipped', pluginId: RESEARCH, skippedTarget: '/operations/0' },
      { reason: 'dependency-skipped', pluginId: RESEARCH, skippedTarget: '/ui/slots/0' },
    ]);
    expect(officialProfile.connectedToolsets.map(toolset => [toolset.toolsetId, toolset.launchSpec])).toEqual([
      [notes, { transport: 'http', url: 'https://notes.example.com/mcp', auth: { kind: 'oauth-dcr' } }],
    ]);
    expect(officialProfile.hostDeclarations.mcpToolRules).toEqual([
      { server: notes, tool: 'verify_published_note', access: 'read' },
      { server: notes, tool: 'publish_research_note', access: 'high-risk', decision: 'ask' },
    ]);
    expect(officialProfile.writeBindings).toMatchObject([{
      action: `${RESEARCH}/publish-note`, recovery: 'read-back', idempotencyKeyField: 'noteId',
      readback: { operationId: 'verify-note', tool: 'verify_published_note' },
    }]);
    expect(officialProfile.hostDeclarations.snapshotSources).toEqual([]);
    expect(Object.keys(officialProfile.daemonSkills)).toEqual([`${RESEARCH}.statement-audit`]);
    expect(officialProfile.routines.map(routine => [routine.routineId, routine.requiredSkills])).toEqual([
      [`${RESEARCH}/daily-filing-scan`, [`${RESEARCH}.statement-audit`]],
    ]);
    expect(officialProfile.activeUiSlots.map(slot => [slot.slotBindingId, slot.trigger])).toEqual([
      [`${RESEARCH}/excel-viewer`, { kind: 'mime', mime: XLSX }],
    ]);

    // Until the Host reviews verify-note, the write it reads back is left out too.
    expect(profileOf(compile([research!], a1DesktopPolicy(tmp))).degradedNotices).toContainEqual(
      { reason: 'readback-unreviewed', pluginId: RESEARCH, skippedTarget: '/operations/2' });

    // With a verified runner the whole §4.1 plugin is ready, its DCF card included.
    const runner = a1DesktopPolicy(tmp, [research!], {
      availableCapabilities: new Set([...A1_DESKTOP_CAPABILITIES, 'runtime.byokNode']), verifiedPluginScriptRunner: true,
    });
    const full = profileOf(compile([research!], runner));
    expect(full.degradedNotices).toEqual([]);
    expect(full.activeUiSlots.map(slot => slot.slotBindingId)).toEqual([`${RESEARCH}/dcf-card`, `${RESEARCH}/excel-viewer`]);
    expect(full.connectedToolsets.map(toolset => toolset.toolsetId)).toEqual([data, notes]);

    for (const [snapshot, id, toolset, tool, slot, component] of [
      [local!, RESEARCH_LOCAL, 'equity-data', 'compute_dcf_valuation', 'dcf-card', 'MetricCards'],
      [renewal!, RENEWALS, 'renewals', 'renewals_due', 'renewals-card', 'StructuredDetails'],
    ] as const) {
      const result = compile([snapshot], policy);
      expect(result, id).toMatchObject({ ok: true, status: 'ready' });
      const profile = profileOf(result);
      const toolsetId = `${id}.tool.${toolset}`;
      expect(profile.connectedToolsets.map(entry => [entry.toolsetId, entry.launchSpec.transport, entry.attachment, entry.bots])).toEqual([
        [toolsetId, 'http', 'selectable', ['bot-1']],
      ]);
      expect(profile.hostDeclarations.mcpToolRules).toEqual([{ server: toolsetId, tool, access: 'read' }]);
      expect(profile.activeUiSlots).toEqual([{
        slotBindingId: `${id}/${slot}`, pluginId: id, priority: 0, binding: manifestOf(snapshot).ui!.slots![0],
        trigger: { kind: 'operation', toolsetId, tool },
      }]);
      expect((profile.activeUiSlots[0]!.binding as { catalogId?: string; component?: string })).toMatchObject({ catalogId: DEV_UI, component });
      expect(profile.writeBindings).toEqual([]);
      expect(Object.keys(profile.daemonSkills)).toHaveLength(1);
      expect(profile.routines).toHaveLength(1);
    }

    // All three install side by side in one Profile.
    const together = compile([research!, local!, renewal!], policy);
    expect(together).toMatchObject({ ok: true, status: 'degraded' });
    expect(profileOf(together).plugins.map(plugin => [plugin.pluginId, plugin.trustDomain])).toEqual([
      [RESEARCH, 'official-index'], [RESEARCH_LOCAL, 'local-creator'], [RENEWALS, 'local-creator'],
    ]);
  });

  it('fail Stage 3 when a fixture result breaks the card it opens', async () => {
    const card = fixtureCases('contract-renewals', 'renewals', 'renewals_due')[2]!.result.structuredContent as { widgetSpec: Record<string, unknown> };
    expect(PILOT_GEN_UI.checkLeafProps(DEV_UI, 'StructuredDetails', card.widgetSpec)).toBeUndefined();
    expect(PILOT_GEN_UI.checkLeafProps(DEV_UI, 'StructuredDetails', { ...card.widgetSpec, sections: [] })).toMatch(/sections/u);
    expect(PILOT_GEN_UI.checkLeafProps(DEV_UI, 'MetricCards', card.widgetSpec)).toBeDefined();
    const metrics = fixtureCases('cn-equity-research-local', 'equity-data', 'compute_dcf_valuation')[0]!.result.structuredContent as {
      widgetSpec: { stats: Record<string, unknown>[] };
    };
    const stats = metrics.widgetSpec.stats;
    expect(PILOT_GEN_UI.checkLeafProps(DEV_UI, 'MetricCards', metrics.widgetSpec)).toBeUndefined();
    expect(PILOT_GEN_UI.checkLeafProps(DEV_UI, 'MetricCards', { ...metrics.widgetSpec, stats: [stats[0], stats[0]] })).toMatch(/repeats/u);
    expect(PILOT_GEN_UI.checkLeafProps(DEV_UI, 'MetricCards', { ...metrics.widgetSpec, stats: [{ ...stats[0], values: [1] }] })).toBeDefined();
    expect(PILOT_GEN_UI.checkLeafProps(FIN_UI, 'ValuationSensitivity', metrics.widgetSpec)).toBeDefined();

    // A fixture whose card is missing a required field fails the compile.
    cpSync(path.join(PILOTS_ROOT, 'contract-renewals'), path.join(tmp, 'contract-renewals'), { recursive: true });
    const fixture = path.join(tmp, 'contract-renewals', 'fixtures', 'tools', 'renewals', 'renewals_due.json');
    const document = JSON.parse(readFileSync(fixture, 'utf8')) as { cases: { result: { structuredContent: { widgetSpec: { title?: string } } } }[] };
    delete document.cases[0]!.result.structuredContent.widgetSpec.title;
    writeFileSync(fixture, JSON.stringify(document));
    const result = compile([await snapshotPilot('contract-renewals', path.join(tmp, 'contract-renewals'))], a1DesktopPolicy(tmp));
    expect(result).toMatchObject({ ok: false, status: 'invalid', issues: [{ code: 'genui_surface_invalid', pointer: '/operations/0' }] });
  });
});

describe('pilot MCP server', () => {
  it('serves the equity fixtures over MCP and refuses inputs with no matching fixture', async () => {
    const snapshots = await Promise.all(PILOT_NAMES.map(name => snapshotPilot(name)));
    server = await startPilotMcpServer(snapshots);
    expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    // The §4.1 DCF toolset runs over stdio, so it is not served.
    expect(() => server!.endpoint(RESEARCH, 'equity-data')).toThrow();

    const notes = await connect(server.endpoint(RESEARCH, 'research-notes'));
    const declared = manifestOf(snapshots[0]!).operations!.filter(operation => operation.toolset === 'research-notes');
    expect((await notes.listTools()).map(tool => [tool.name, tool.description, tool.inputSchema])).toEqual(
      declared.map(operation => [operation.tool, operation.description, operation.inputSchema]));
    const verifyCases = fixtureCases('cn-equity-research', 'research-notes', 'verify_published_note');
    for (const { input, result } of verifyCases) {
      expect(await notes.callTool('verify_published_note', input)).toMatchObject(result);
    }
    await expect(notes.callTool('verify_published_note', { noteId: 'note-without-fixture' })).rejects.toThrow(/No fixture matches/u);
    await expect(notes.callTool('publish_research_note', { noteId: 'n-1', title: 'T', body: 'B' })).rejects.toThrow(/No fixture matches/u);

    // The local variant installs against this server and reaches it through its compiled launch spec.
    const installed = await snapshotPilot('cn-equity-research-local', installPilot('cn-equity-research-local', tmp, server));
    const [toolset] = profileOf(compile([installed], a1DesktopPolicy(tmp, [installed]))).connectedToolsets;
    const endpoint = server.endpoint(RESEARCH_LOCAL, 'equity-data');
    expect(toolset!.launchSpec).toEqual({ transport: 'http', url: endpoint, auth: { kind: 'none' } });
    const dcf = await connect(endpoint);
    const dcfCases = fixtureCases('cn-equity-research-local', 'equity-data', 'compute_dcf_valuation');
    expect(dcfCases.length).toBeGreaterThan(1);
    for (const { input, result } of dcfCases) {
      expect(await dcf.callTool('compute_dcf_valuation', input)).toMatchObject(result);
    }
    await expect(dcf.callTool('compute_dcf_valuation', { tsCode: '600519.SH', discountRate: 0.11 })).rejects.toThrow(/No fixture matches/u);
    await expect(dcf.callTool('compute_dcf_valuation', {})).rejects.toThrow(/No fixture matches/u);

    for (const client of clients.splice(0)) await client.close();
    await server.close();
    await expect(fetch(endpoint, { method: 'POST' })).rejects.toThrow();
  });

  it('returns the same renewals as the starter extension for every sample input', async () => {
    server = await startPilotMcpServer(await Promise.all(PILOT_NAMES.map(name => snapshotPilot(name))));
    const installed = await snapshotPilot('contract-renewals', installPilot('contract-renewals', tmp, server));
    const [toolset] = profileOf(compile([installed], a1DesktopPolicy(tmp, [installed]))).connectedToolsets;
    if (toolset?.launchSpec.transport !== 'http') throw new Error('expected the renewals http toolset');
    const [tool] = toolset.tools;
    const plugin = await connect(toolset.launchSpec.url);
    const starter = (args: Record<string, unknown>) => handleRenewals({ name: renewals.id, arguments: args, signal: new AbortController().signal });
    // The gateway checks arguments against the manifest's input definition before it calls the server.
    const admitted = (args: Record<string, unknown>) => validateResultOutcome({ contract: 'plugin.tool-input', schema: tool!.inputSchema }, args).ok;

    const samples = fixtureCases('contract-renewals', 'renewals', 'renewals_due').map(item => item.input);
    expect(samples.map(input => input.days)).toEqual(expect.arrayContaining([1, 4, 5, 34, 35, 90]));
    for (const input of samples) {
      expect(admitted(input), JSON.stringify(input)).toBe(true);
      const expected = await starter(input);
      const actual = await plugin.callTool(tool!.tool, input);
      expect(actual.content, JSON.stringify(input)).toEqual(expected.content);
      expect((actual.structuredContent as { contracts?: unknown }).contracts, JSON.stringify(input)).toEqual(expected.structuredContent.contracts);
    }

    // Outside the bounds both refuse: the starter itself, the plugin at the gateway and at the server.
    for (const input of [{ days: 0 }, { days: 91 }, { days: -1 }, { days: 2.5 }, { days: '5' }, {}, { days: 5, extra: true }]) {
      await expect(starter(input), JSON.stringify(input)).rejects.toBeInstanceOf(McpServerToolError);
      expect(admitted(input), JSON.stringify(input)).toBe(false);
      await expect(plugin.callTool(tool!.tool, input), JSON.stringify(input)).rejects.toThrow(/No fixture matches/u);
    }
  });

  it('is never reachable from a production Host path', () => {
    const app = path.resolve(PILOTS_ROOT, '..');
    const offenders: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.tsx?$/u.test(entry.name) && !/\.test(?:-support)?\.tsx?$/u.test(entry.name)
          && readFileSync(file, 'utf8').includes('pilot-server.test-support')) offenders.push(path.relative(app, file));
      }
    };
    for (const directory of ['src', 'extensions']) walk(path.join(app, directory));
    expect(offenders).toEqual([]);
  });
});
