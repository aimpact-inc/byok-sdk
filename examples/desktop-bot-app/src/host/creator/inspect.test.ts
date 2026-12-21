import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_STANDARD_CATALOG_ID } from '@aimpact-inc/gen-ui-host';
import { PLUGIN_MANIFEST_JSON_SCHEMA } from '@byok-sdk/protocol/plugin-manifest';
import { HostMcpTaskAssertionError } from '@byok-sdk/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createGenUiRuntime, type GenUiRuntime } from '../genui/config.ts';
import { DATA_CATALOG_ID } from '../genui/catalogs.ts';
import { DEV_CATALOG_ID, DEV_GENUI_CATALOG, DEV_LEAF_DESCRIPTIONS } from '../genui/dev-assembly.ts';
import { createFinanceGenUiConfig, FINANCE_CATALOG_ID } from '../genui/finance-assembly.ts';
import { catalogComponentDescriptions, pluginGenUiValidator } from './genui.ts';
import {
  CATALOG_SEARCH_MAX_NAMES, CATALOG_SEARCH_MAX_SCHEMAS, CATALOG_SEARCH_SCHEMA_BUDGET, catalogQueryWords,
  describeToolRuntime, inspectRuntimeCapabilities, listUiSlots, searchNshCatalog,
} from './inspect.ts';
import { formatCreatorToolResult } from './mcp-server.ts';
import { recordedCreatorPlugins } from './plugins.test-support.ts';
import { CREATOR_INSPECT_ROLE, CREATOR_ROLES, CREATOR_TOOLSET_ID, creatorToolset, type CreatorOutcome } from './protocol.ts';
import { CreatorService, lateCreatorRoute, type CreatorAuthorizer } from './service.ts';

/** The product's runtime: fin-ui and dev-ui assembled beside the core catalogs, as `extensions/host.ts` composes it. */
function productRuntime(): GenUiRuntime {
  const finance = createFinanceGenUiConfig();
  return createGenUiRuntime({ ...finance, catalogs: [...(finance.catalogs ?? []), DEV_GENUI_CATALOG] });
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'byok-creator-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

const allow: CreatorAuthorizer = async () => ({ taskId: 'task-1', agentRef: { agentId: 'bot-1', profileRevision: 'r1' } });

function service(root: string, options: { genui?: GenUiRuntime; authorize?: CreatorAuthorizer } = {}) {
  const genui = options.genui ?? productRuntime();
  const creator = new CreatorService({
    authorize: options.authorize ?? allow,
    callerOf: () => ({ activeTurn: () => ({ botId: 'bot-1', threadId: 'thread-1' }) }),
    genui,
    genUi: pluginGenUiValidator(genui),
    facts: {
      productId: 'creator-test', hostStorageRoot: root, reservedSkillIds: () => [], reservedToolsetIds: () => [], reservedReportKinds: [],
    },
    plugins: recordedCreatorPlugins().port,
  });
  cleanups.push(() => creator.close());
  return creator;
}

const post = (route: string, body: unknown) =>
  new Request(new URL(route, 'http://127.0.0.1:1'), { method: 'POST', body: JSON.stringify(body) });

async function call<T>(creator: CreatorService, tool: string, args: unknown = {}): Promise<CreatorOutcome<T>> {
  const handler = creator.handlers[CREATOR_INSPECT_ROLE.route]!;
  const response = await handler(post(CREATOR_INSPECT_ROLE.route, { assertion: 'single-use', tool, arguments: args }));
  expect(response.status).toBe(200);
  return await response.json() as CreatorOutcome<T>;
}

async function value<T>(creator: CreatorService, tool: string, args: unknown = {}): Promise<T> {
  const outcome = await call<T>(creator, tool, args);
  if (!outcome.ok) throw new Error(`${tool} failed: ${outcome.failure.message}`);
  return outcome.value;
}

/** Every file and folder under `root`, with its size and modification time. */
async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true });
  return Promise.all(entries.sort().map(async entry => {
    const info = await stat(path.join(root, entry));
    return `${entry} ${info.size} ${info.mtimeMs}`;
  }));
}

const schemaDefs = PLUGIN_MANIFEST_JSON_SCHEMA.$defs as Record<string, Record<string, unknown>>;

describe('list_ui_slots', () => {
  it('lists every protocol slot with what this Host shows, from the manifest schema and the desktop policy', async () => {
    const root = await tempRoot();
    const answer = listUiSlots(service(root).policy());
    expect(answer.slots.map(slot => slot.slot)).toEqual(schemaDefs.SlotName!.enum);
    const bySlot = new Map(answer.slots.map(slot => [slot.slot, slot]));
    expect(bySlot.get('chat.toolview')).toEqual({ slot: 'chat.toolview', shownNow: true, modes: ['a2ui'] });
    expect(bySlot.get('workspace.panel')).toEqual({
      slot: 'workspace.panel', shownNow: false, why: 'this Host does not show plugin content in this slot yet', modes: ['a2ui', 'builtin', 'nshpkg'],
    });
    expect(bySlot.get('sidebar.nav')?.modes).toEqual(['a2ui', 'nshpkg']);
    expect(answer.slots.filter(slot => slot.shownNow).map(slot => slot.slot)).toEqual(['chat.toolview']);

    const byMode = new Map(answer.modes.map(mode => [mode.mode, mode]));
    expect(byMode.get('a2ui')).toMatchObject({ loads: true, trigger: ['whenOperation'] });
    expect(byMode.get('builtin')).toMatchObject({
      loads: false, trigger: ['whenArtifactMime'],
      why: 'the office editors are not in this build (this Host does not provide officeEditors.excel, officeEditors.word, officeEditors.pdf)',
    });
    expect(byMode.get('nshpkg')).toMatchObject({ loads: false, why: 'dynamic panels open in Phase B', trigger: [] });
    // Each binding schema is the manifest schema's own definition, with the `$defs` it references.
    const a2ui = byMode.get('a2ui')!.schema as Record<string, unknown>;
    const { $defs, ...own } = a2ui;
    expect(own).toEqual(schemaDefs.A2UiSlotBinding);
    expect(Object.keys($defs as object).sort()).toEqual(['LogicalId', 'SlotName']);
  });

  it('shows nothing when this Host has no plugin UI checks', async () => {
    const root = await tempRoot();
    const policy = { ...service(root).policy(), availableCapabilities: new Set(['mcpHub'] as const) };
    const answer = listUiSlots(policy);
    expect(answer.slots.every(slot => !slot.shownNow)).toBe(true);
    expect(answer.slots.find(slot => slot.slot === 'chat.toolview')?.why).toBe('this Host loads none of the modes this slot takes');
    expect(answer.modes.find(mode => mode.mode === 'a2ui')).toMatchObject({ loads: false, why: 'this Host has no plugin UI checks' });
  });
});

describe('search_nsh_catalog and the Host GenUI checks', () => {
  it('returns the dev-ui leaf schema the leaf check enforces', () => {
    const runtime = productRuntime();
    const found = searchNshCatalog(runtime, catalogQueryWords('StructuredDetails')!);
    const [first] = found.results;
    const registered = DEV_LEAF_DESCRIPTIONS.find(leaf => leaf.component === 'StructuredDetails')!;
    expect(first).toEqual({
      catalogId: DEV_CATALOG_ID, component: 'StructuredDetails', version: registered.version, leaf: true,
      ...(registered.schema.description === undefined ? {} : { description: registered.schema.description }), schema: registered.schema,
    });
    const validator = pluginGenUiValidator(runtime);
    expect(validator.catalogs.get(DEV_CATALOG_ID)?.has('StructuredDetails')).toBe(true);
    const props = { component: 'StructuredDetails', title: 'Due', sections: [{ id: 'due', label: 'Due', rows: [{ id: 'a', label: 'A' }] }] };
    expect(validator.checkLeafProps(DEV_CATALOG_ID, 'StructuredDetails', props)).toBeUndefined();
    expect(validator.checkLeafProps(DEV_CATALOG_ID, 'StructuredDetails', { ...props, sections: [] })).toMatch(/^is invalid at \/sections/u);
  });

  it('describes the standard and data catalogs from their registrations, as surface components only', () => {
    const runtime = productRuntime();
    const card = searchNshCatalog(runtime, ['card']).results.find(entry => entry.catalogId === DEFAULT_STANDARD_CATALOG_ID && entry.component === 'Card');
    expect(card).toMatchObject({ leaf: false });
    expect(card?.schema).toMatchObject(runtime.catalogs.get(DEFAULT_STANDARD_CATALOG_ID)!.components.get('Card')!.schema);
    expect(searchNshCatalog(runtime, ['datatable']).results.map(entry => entry.catalogId)).toContain(DATA_CATALOG_ID);
    expect(pluginGenUiValidator(runtime).checkLeafProps(DEFAULT_STANDARD_CATALOG_ID, 'Card', {})).toMatch(/offers no plugin leaf/u);
  });

  it('returns fin-ui components only when the finance assembly is present', () => {
    const withFinance = searchNshCatalog(productRuntime(), ['finance']);
    expect(withFinance.catalogs.map(catalog => catalog.catalogId)).toContain(FINANCE_CATALOG_ID);
    expect(withFinance.total).toBeGreaterThan(0);
    const without = searchNshCatalog(createGenUiRuntime({ catalogs: [DEV_GENUI_CATALOG] }), ['finance']);
    expect(without.catalogs.map(catalog => catalog.catalogId)).toEqual([DEFAULT_STANDARD_CATALOG_ID, DATA_CATALOG_ID, DEV_CATALOG_ID]);
    expect(without.total).toBe(0);
  });

  it('bounds the answer and names further matches', () => {
    const runtime = productRuntime();
    const everything = catalogComponentDescriptions(runtime);
    const found = searchNshCatalog(runtime, ['aimpact-inc']);
    expect(found.total).toBe(everything.length);
    expect(found.results.length).toBeLessThanOrEqual(CATALOG_SEARCH_MAX_SCHEMAS);
    expect(new TextEncoder().encode(JSON.stringify(found.results)).byteLength).toBeLessThanOrEqual(CATALOG_SEARCH_SCHEMA_BUDGET + 64);
    expect(found.more).toHaveLength(Math.min(CATALOG_SEARCH_MAX_NAMES, found.total - found.results.length));
    expect(formatCreatorToolResult({ ok: true, value: found })).toHaveProperty('structuredContent');
    // The closest names come first.
    expect(searchNshCatalog(runtime, ['text']).results[0]?.component).toBe('Text');
    expect(catalogQueryWords('  ')).toBeUndefined();
  });

  it('checks a surfaces file as an A2UI message list and lists its surfaces', () => {
    const validator = pluginGenUiValidator(productRuntime());
    const surfaces = [
      { version: '1.0', createSurface: { surfaceId: 'renewals', catalogId: DEFAULT_STANDARD_CATALOG_ID } },
      { version: '1.0', updateComponents: { surfaceId: 'renewals', components: [{ id: 'root', component: 'Text', text: 'Renewals' }] } },
    ];
    expect(validator.checkSurfaces(surfaces)).toEqual({ ok: true, surfaceIds: ['renewals'] });
    expect(validator.checkSurfaces([])).toEqual({ ok: false, detail: 'creates no surface' });
    const bad = validator.checkSurfaces([surfaces[0], { version: '1.0', updateComponents: { surfaceId: 'renewals', components: [{ id: 'root', component: 'Text', text: 'x', bogus: 1 }] } }]);
    expect(bad).toEqual({ ok: false, detail: 'is invalid at /components/0/bogus: Unexpected property "bogus"' });
  });
});

describe('inspect_runtime_capabilities and describe_tool_runtime', () => {
  it('offers the desktop capabilities and pre-checks each toolset kind with inspectOperation', async () => {
    const root = await tempRoot();
    const answer = inspectRuntimeCapabilities(service(root).policy());
    expect(answer.hostKind).toBe('personal-desktop');
    expect(answer.capabilities.map(entry => entry.capability)).toEqual(schemaDefs.HostCapabilityDependency!.enum);
    expect(answer.capabilities.filter(entry => entry.available).map(entry => entry.capability))
      .toEqual(['secretStore', 'mcpHub', 'skillSelection', 'routines', 'genUi']);
    const [http, ...stdio] = answer.toolsets;
    expect(http).toEqual({ transport: 'http', needs: ['mcpHub'], available: true, blockers: [], readyOnceApproved: true });
    expect(stdio.map(entry => entry.runtime)).toEqual(['byok-node', 'byok-node-ts', 'uv-python']);
    expect(stdio[0]).toEqual({
      transport: 'stdio', runtime: 'byok-node', needs: ['mcpHub', 'runtime.byokNode'], available: false,
      blockers: [{ reason: 'unavailable', resolver: 'operator' }, { reason: 'missing-runtime', resolver: 'owner' }],
      readyOnceApproved: false,
    });
  });

  it('says plainly that tool scripts are not supported yet', async () => {
    const root = await tempRoot();
    const answer = describeToolRuntime(service(root).policy());
    expect(answer.supported).toBe(false);
    expect(answer.message).toMatch(/^Plugin tool scripts are not supported on this platform yet\./u);
    expect(answer.runtimes.map(entry => entry.runtime)).toEqual(['byok-node', 'byok-node-ts', 'uv-python']);
  });
});

describe('the inspect role', () => {
  it('takes no file path and leaves the Host data folder unchanged', async () => {
    for (const tool of CREATOR_INSPECT_ROLE.tools) {
      expect(tool.access).toBe('read');
      expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toEqual(tool.name === 'search_nsh_catalog' ? ['query'] : []);
    }
    const root = await tempRoot();
    const creator = service(root);
    const before = await tree(root);
    for (const tool of ['list_ui_slots', 'inspect_runtime_capabilities', 'describe_tool_runtime']) await value(creator, tool);
    await value(creator, 'search_nsh_catalog', { query: 'metric cards' });
    expect(await tree(root)).toEqual(before);
    expect(before).toEqual([]);
  });

  it('refuses wrong arguments, unknown tools and inactive tasks', async () => {
    const root = await tempRoot();
    const creator = service(root);
    expect(await call(creator, 'list_ui_slots', { path: '/etc' })).toEqual({ ok: false, failure: { code: 'invalid_arguments', message: 'This tool takes no arguments' } });
    expect(await call(creator, 'search_nsh_catalog', { query: ' ' })).toMatchObject({ ok: false, failure: { code: 'invalid_arguments' } });
    expect(await call(creator, 'search_nsh_catalog', { query: 'x', path: 'a' })).toMatchObject({ ok: false, failure: { code: 'invalid_arguments' } });
    const handler = creator.handlers[CREATOR_INSPECT_ROLE.route]!;
    expect((await handler(post(CREATOR_INSPECT_ROLE.route, { assertion: 'a', tool: 'write_file', arguments: {} }))).status).toBe(400);
    expect((await handler(post(CREATOR_INSPECT_ROLE.route, { assertion: 'a', tool: 'list_ui_slots' }))).status).toBe(400);

    const inactive = service(root, { authorize: async () => { throw new HostMcpTaskAssertionError('task_inactive', 'ended'); } });
    expect(await call(inactive, 'list_ui_slots')).toEqual({ ok: false, failure: { code: 'task_inactive', message: 'This task is no longer running' } });
    const forged = service(root, { authorize: async () => { throw new HostMcpTaskAssertionError('assertion_invalid', 'forged'); } });
    const refused = await forged.handlers[CREATOR_INSPECT_ROLE.route]!(post(CREATOR_INSPECT_ROLE.route, { assertion: 'a', tool: 'list_ui_slots', arguments: {} }));
    expect(refused.status).toBe(401);
  });

  it('answers 503 until bound and after close', async () => {
    const route = lateCreatorRoute();
    const request = () => post(CREATOR_INSPECT_ROLE.route, { assertion: 'a', tool: 'list_ui_slots', arguments: {} });
    expect(route.matches(request())).toBe(true);
    expect(route.matches(new Request('http://127.0.0.1:1/desktop/creator/other', { method: 'POST' }))).toBe(false);
    expect((await route.handle(request())).status).toBe(503);
    const creator = service(await tempRoot());
    route.bind(creator.handlers);
    expect((await route.handle(request())).status).toBe(200);
    await creator.close();
    expect((await route.handle(request())).status).toBe(503);
  });

  it('is one server of the Creator toolset, started by its own argv command', () => {
    const config = creatorToolset({ command: '/app/host', args: ['entry.js'] }, 'http://127.0.0.1:9/');
    expect(CREATOR_TOOLSET_ID).toBe('byok_creator');
    expect(config.mcpServers[CREATOR_INSPECT_ROLE.server]).toEqual({
      command: '/app/host', args: ['entry.js', CREATOR_INSPECT_ROLE.command, 'http://127.0.0.1:9/'], taskContext: true,
      approveTools: ['list_ui_slots', 'search_nsh_catalog', 'inspect_runtime_capabilities', 'describe_tool_runtime'],
    });
    expect(Object.keys(config.mcpServers)).toEqual(CREATOR_ROLES.map(role => role.server));
  });

  it('lists its tools over stdio and refuses a call outside a task', async () => {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e',
      `import { runCreatorMcpServer } from ${JSON.stringify(new URL('./mcp-server.ts', import.meta.url).href)};
       import { CREATOR_INSPECT_ROLE } from ${JSON.stringify(new URL('./protocol.ts', import.meta.url).href)};
       process.exit(await runCreatorMcpServer(CREATOR_INSPECT_ROLE, process.argv.slice(1)));`,
      'http://127.0.0.1:9/',
    ], { stdio: 'pipe' });
    cleanups.push(async () => { child.kill(); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => JSON.parse(String((await lines.next()).value)) as {
      result?: { tools?: { name: string; annotations?: { readOnlyHint?: boolean } }[] }; error?: { code: number; message: string };
    };
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\n');
    const listed = await next();
    expect(listed.result?.tools?.map(tool => [tool.name, tool.annotations?.readOnlyHint])).toEqual(
      CREATOR_INSPECT_ROLE.tools.map(tool => [tool.name, true]),
    );
    child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_ui_slots","arguments":{}}}\n');
    const called = await next();
    expect(called.error).toEqual({ code: -32001, message: 'This task is not authorized to use the Creator toolset' });
  });
});
