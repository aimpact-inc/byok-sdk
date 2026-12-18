import { afterEach, expect, expectTypeOf, test, vi } from 'vitest';
import { marketWidgetPointer } from '@byok-sdk/market-data';
import type { DaemonTaskMcpObservations } from '@byok-sdk/client';
import type { ByokServer } from '@byok-sdk/server';
import { marketFetch, recordedDates } from '../../test/market-data/market-fetch.ts';
import { declareReadToolset, inspectOperation } from '@byok-sdk/protocol/extension-preview';
import starter, { renewals } from '../../../extensions/starter.ts';
import { checkConnectorSwitch, connectorsView } from '../connectors/view.ts';
import type { DesktopHostExtensions } from '../launch.ts';
import { productToolsetPolicy } from '../permissions/product-toolsets.ts';
import { reservedToolsetConflict } from '../settings/domain.ts';
import { MCP_TOOLSETS_SCHEMA_VERSION } from '../settings/mcp-store.ts';
import { HostStore, USER_BOT_TOOLSETS_MAX } from '../store/store.ts';
import { FINANCE_GENUI_RUNTIME, FINANCE_WIDGET_ASSEMBLY } from '../genui/finance-assembly.ts';
import { WidgetService } from '../widgets/service.ts';
import { resolveSnapshot } from '../widgets/snapshot.ts';
import { widgetView } from '../genui/project.ts';
import { MARKET_DATA_TOOLSET_ID } from './identity.ts';
import { handleMarketDataCall, marketDataToolset, marketSnapshotSources } from './mcp-server.ts';

const bot = { id: 'bot', name: 'Bot', role: 'Research', persona: '', model: 'pi' };
const agentRef = { agentId: bot.id, profileRevision: '1' };
const taskId = 'market-task';
const threadId = 'thread';

vi.mock('@byok-sdk/server', () => ({
  HostMcpTaskAssertionError: Error,
  verifyHostMcpTaskAssertion: async () => ({ taskId, agentRef }),
}));

afterEach(() => vi.unstubAllGlobals());

test('commits each validated market snapshot through render_widget using its original task observation', async () => {
  vi.stubGlobal('fetch', marketFetch);
  const store = HostStore.open(':memory:');
  store.saveBot(bot, () => {});
  const observations: Extract<DaemonTaskMcpObservations, { status: 'active' }>['entries'][number][] = [];
  const service = new WidgetService({
    snapshotSources: marketSnapshotSources,
    genui: FINANCE_GENUI_RUNTIME,
    widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY],
    server: { tasks: { attempt: async () => ({ status: 'running' }) } } as unknown as ByokServer,
    serverUrl: 'http://127.0.0.1:1',
    daemon: {
      readTaskMcpObservations: () => ({
        status: 'active', revision: observations.length, entries: observations,
        toolsetServers: { [MARKET_DATA_TOOLSET_ID]: { exposure: 'direct', toolsetId: MARKET_DATA_TOOLSET_ID } },
      }),
      waitForTaskMcpObservations: () => { throw new Error('Expected an immediate match'); },
    },
    conversation: {
      widgetCaller: () => ({ activeTurn: () => ({ id: 'turn', botId: bot.id, source: 'answer', threadId }), inputRoot: () => undefined }),
    },
    store, changed: () => {},
    composeReport: () => { throw new Error('Unexpected report call'); },
    patchReport: () => { throw new Error('Unexpected report call'); },
    readReport: () => { throw new Error('Unexpected report call'); },
  });

  try {
    const instrumentId = 'eq_cn_sh_600519';
    const benchmarkInstrumentId = 'idx_cn_sh_000300';
    const row = (date: string, close: number) => ({ date, fields: { close } });
    for (const [tool, input] of [
      ['get_price_history', { ...recordedDates, instrumentId, adjustment: 'raw' }],
      ['get_quote_snapshot', { instrumentId }],
      ['get_benchmark_price_history', { ...recordedDates, benchmarkInstrumentId }],
      ['calculate_relative_returns', {
        ...recordedDates, instrumentId, benchmarkInstrumentId,
        securityRows: [row(recordedDates.from, 1436.78), row(recordedDates.to, 1419.2)],
        benchmarkRows: [row(recordedDates.from, 4709.48), row(recordedDates.to, 4593.98)],
      }],
    ] as const) {
      const output = await handleMarketDataCall({ name: tool, arguments: input, signal: new AbortController().signal });
      expect(output).toHaveProperty('structuredContent.widgets');
      const mcp = { server: MARKET_DATA_TOOLSET_ID, tool };
      observations.push(
        { type: 'tool_use', toolCallId: tool, mcp, input },
        { type: 'tool_result', toolCallId: tool, mcp, isError: false, output },
      );
      const { component, pointer } = marketWidgetPointer(tool)!;
      const response = await service.handle(new Request('http://127.0.0.1:1/desktop/widgets/render', {
        method: 'POST', body: JSON.stringify({
          assertion: 'admitted-task', arguments: { component, props: {}, snapshotRef: { ...mcp, input, pointer } },
        }),
      }));
      expect(await response.json()).toMatchObject({ ok: true });
    }
    expect(store.widgets(bot.id).map(({ component, record }) => ({ component, bindings: Object.values(record.bindings) }))).toMatchObject([
      { component: 'price_trend', bindings: [{ snapshotRoot: { asOf: '2025-10-13' } }] },
      { component: 'kpi_strip', bindings: [{ snapshotRoot: { asOf: '2026-12-11' } }] },
      { component: 'price_chart', bindings: [{ snapshotRoot: { asOf: '2025-10-13' } }] },
      { component: 'relative_trend', bindings: [{ snapshotRoot: { asOf: '2025-10-13' } }] },
    ]);
    // A quote's strip is one verified figure (ADR-0090 D5): its last price and change, read from the snapshot only.
    const figures = store.widgets(bot.id).map(widget => widgetView(widget, code => { throw new Error(code); }, FINANCE_GENUI_RUNTIME).figure);
    expect(figures.map(figure => figure !== undefined)).toEqual([false, true, false, false]);
    expect(figures[1]).toMatchObject({ subject: { code: '600519.SH' }, kind: 'per_share', asOf: '2026-12-11', change: { kind: 'percent' } });
  } finally {
    await service.close();
    store.close();
  }
});

test('resolves selectable and all-Bot product reads together and rejects ambiguous declarations', () => {
  const market = marketDataToolset('byok-host', []);
  const required = (id: string, server: string) => ({
    id, label: id, attachment: 'all_bots' as const,
    config: { mcpServers: { [server]: { command: 'byok-host', args: [id], approveTools: ['read'] } } },
  });
  const finance = { ...required('finance', 'quotes'), allowWithoutAsking: true };
  const excel = required('excel', 'sheets');
  const policy = productToolsetPolicy([market, finance, excel], []);
  expect(policy.defaults).toEqual([MARKET_DATA_TOOLSET_ID]);
  expect(policy.requiredIds).toEqual(['finance', 'excel']);
  expect(policy.mcpToolRules.slice(-2)).toEqual([
    { server: 'quotes', tool: 'read', access: 'read', decision: 'allow' },
    { server: 'sheets', tool: 'read', access: 'read', decision: 'ask' },
  ]);
  expect(productToolsetPolicy([], [])).toEqual({ configs: {}, names: [], rows: [], defaults: [], requiredIds: [], mcpToolRules: [] });
  for (const collision of [required('finance', 'other'), required('other', 'quotes'), required('quotes', 'other')]) {
    expect(() => productToolsetPolicy([finance, collision], [])).toThrow(/reserved or duplicate/);
  }
  expect(() => productToolsetPolicy([excel], ['sheets'])).toThrow(/reserved or duplicate/);
});

test('composes the opt-in starter and Market data independently through the existing Host policy', () => {
  expectTypeOf(starter).toMatchTypeOf<DesktopHostExtensions>();
  const host = { executable: 'byok-host' };
  const { productToolsets } = starter.createExtensions({ helperHost: host });
  const market = marketDataToolset(host.executable, []);
  const policy = productToolsetPolicy([market, ...productToolsets], []);
  expect(policy.defaults).toEqual([market.id]);
  expect(policy.requiredIds).toEqual([]);
  expect(policy.mcpToolRules.at(-1)).toEqual({
    server: renewals.extensionId, tool: renewals.id, access: 'read', decision: 'ask',
  });
  const names = policy.mcpToolRules.filter(rule => rule.server === market.id).map(rule => rule.tool);
  const reads = declareReadToolset({ id: market.id, mcpToolset: names });
  expect(reads.mcpToolset).toHaveLength(9);
  for (const { extensionId, id, location, protocol, custody, effect } of reads.mcpToolset) {
    const facts = { extensionId, id, location, protocol, custody, effect,
      source: 'product', enabled: true, available: true, environment: ['runtime'], grants: { bot: true } } as const;
    expect(inspectOperation(renewals, facts).entries.bot).toEqual({ visible: false, ready: false });
  }
  expect(productToolsetPolicy(productToolsets, []).defaults).toEqual([]);
  expect(starter.runArgvRole({ args: ['byok-desktop-market-data-mcp'] })).toBeUndefined();
});

test('attaches Market data as a selectable direct read and keeps an existing Bot’s opt-out', () => {
  const policy = productToolsetPolicy([marketDataToolset('byok-host', [])], []);
  expect(policy.requiredIds).toEqual([]);
  expect(policy.defaults).toEqual([MARKET_DATA_TOOLSET_ID]);
  expect(policy.configs[MARKET_DATA_TOOLSET_ID]?.exposure).toBe('direct');
  expect(policy.mcpToolRules).toHaveLength(9);
  expect(policy.mcpToolRules.every(rule => rule.access === 'read' && rule.decision === 'allow')).toBe(true);

  const store = HostStore.open(':memory:');
  try {
    store.saveBot({ ...bot, toolsets: ['custom'] }, () => {});
    store.syncDefaultToolsets([MARKET_DATA_TOOLSET_ID], [MARKET_DATA_TOOLSET_ID]);
    expect(store.bots()[0]?.toolsets).toEqual(['custom', MARKET_DATA_TOOLSET_ID]);
    store.saveBot({ ...bot, toolsets: ['custom'] }, () => {});
    store.syncDefaultToolsets([MARKET_DATA_TOOLSET_ID], [MARKET_DATA_TOOLSET_ID]);
    expect(store.bots()[0]?.toolsets).toEqual(['custom']);
  } finally {
    store.close();
  }
});

test.each(['default', 'opt-in'])('detaches the selected %s product on withdrawal and never silently restores it', kind => {
  const store = HostStore.open(':memory:');
  const ids = [MARKET_DATA_TOOLSET_ID];
  try {
    store.saveBot({ ...bot, toolsets: ['custom', 'missing'] }, () => {});
    if (kind === 'opt-in') {
      const original = store.roster();
      store.syncDefaultToolsets([], ids);
      expect(store.roster()).toEqual(original);
      store.saveBot({ ...bot, toolsets: ['custom', 'missing', ...ids] }, () => {});
    } else {
      store.syncDefaultToolsets(ids, ids);
    }
    const before = store.roster();
    store.syncDefaultToolsets([], ids);
    expect(store.roster()).toEqual(before);
    store.syncDefaultToolsets([], []);
    expect(store.bots()[0]?.toolsets).toEqual(['custom', 'missing']);
    const withdrawn = store.roster();
    expect(withdrawn.revision).toBe(before.revision + 1);
    store.syncDefaultToolsets([], []);
    store.syncDefaultToolsets(ids, ids);
    expect(store.roster()).toEqual(withdrawn);

    // A custom toolset reusing a retired id must not be removed on every subsequent launch.
    store.syncDefaultToolsets([], []);
    store.saveBot({ ...bot, toolsets: ids }, () => {});
    store.syncDefaultToolsets([], []);
    expect(store.bots()[0]?.toolsets).toEqual(ids);
  } finally { store.close(); }
});

test('preserves a Bot’s full existing tool selection', () => {
  const store = HostStore.open(':memory:');
  try {
    const toolsets = Array.from({ length: USER_BOT_TOOLSETS_MAX }, (_, index) => `custom-${index.toString().padStart(2, '0')}`);
    store.saveBot({ ...bot, toolsets }, () => {});
    const before = store.roster();
    store.syncDefaultToolsets([MARKET_DATA_TOOLSET_ID], [MARKET_DATA_TOOLSET_ID]);
    expect(store.roster()).toEqual(before);
  } finally {
    store.close();
  }
});

test('honors task cancellation before fetching market data', async () => {
  const fetchSpy = vi.fn(marketFetch);
  vi.stubGlobal('fetch', fetchSpy);
  const reason = new Error('Market task cancelled');
  await expect(handleMarketDataCall({
    name: 'get_quote_snapshot',
    arguments: { instrumentId: 'eq_cn_sh_600519' },
    signal: AbortSignal.abort(reason),
  })).rejects.toBe(reason);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('refuses widget snapshot evidence across tasks, omitted products, or user MCP servers', async () => {
  vi.stubGlobal('fetch', marketFetch);
  const store = HostStore.open(':memory:');
  store.saveBot(bot, () => {});
  const args = { instrumentId: 'eq_cn_sh_600519' };
  const output = await handleMarketDataCall({
    name: 'get_quote_snapshot', arguments: args, signal: new AbortController().signal,
  });
  const { component, pointer } = marketWidgetPointer('get_quote_snapshot')!;
  const observations = (server: string, toolsetId: string): DaemonTaskMcpObservations => ({
    status: 'active', revision: 2,
    entries: [
      { type: 'tool_use', toolCallId: 'q1', mcp: { server, tool: 'get_quote_snapshot' }, input: args },
      { type: 'tool_result', toolCallId: 'q1', mcp: { server, tool: 'get_quote_snapshot' }, isError: false, output },
      { type: 'tool_use', toolCallId: 'q2', mcp: { server, tool: 'get_quote_snapshot' }, input: args },
      { type: 'tool_result', toolCallId: 'q2', mcp: { server, tool: 'get_quote_snapshot' }, isError: false, output },
    ],
    toolsetServers: { [server]: { exposure: 'direct', toolsetId } },
  });

  // Same-task snapshotId resolves only for its own task and declared snapshotSources.
  const productRef = { server: MARKET_DATA_TOOLSET_ID, tool: 'get_quote_snapshot', input: args, pointer };
  const productObs = observations(MARKET_DATA_TOOLSET_ID, MARKET_DATA_TOOLSET_ID);
  const ambiguous = resolveSnapshot(productObs, productRef, taskId, marketSnapshotSources);
  expect(ambiguous).toMatchObject({ ok: false, failure: { error: 'SNAPSHOT_REF_AMBIGUOUS' } });
  const snapshotId = !('afterRevision' in ambiguous) && !ambiguous.ok
    ? ambiguous.failure.issues[0]?.message.match(/s_[a-f0-9]+/)?.[0] : undefined;
  expect(snapshotId).toBeDefined();
  expect(resolveSnapshot(productObs, { ...productRef, snapshotId }, taskId, marketSnapshotSources)).toMatchObject({ ok: true });
  expect(resolveSnapshot(productObs, { ...productRef, snapshotId }, 'other-task', marketSnapshotSources)).toMatchObject({
    ok: false, failure: { error: 'SNAPSHOT_REF_UNAVAILABLE' },
  });

  // Omitting market snapshotSources or observing from a user MCP server is refused end-to-end by WidgetService.
  const makeService = (snapshotSources: typeof marketSnapshotSources, server: string, toolsetId: string) => new WidgetService({
    snapshotSources,
    genui: FINANCE_GENUI_RUNTIME,
    widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY],
    server: { tasks: { attempt: async () => ({ status: 'running' }) } } as unknown as ByokServer,
    serverUrl: 'http://127.0.0.1:1',
    daemon: {
      readTaskMcpObservations: () => ({
        status: 'active', revision: 1,
        entries: [
          { type: 'tool_use', toolCallId: 'q1', mcp: { server, tool: 'get_quote_snapshot' }, input: args },
          { type: 'tool_result', toolCallId: 'q1', mcp: { server, tool: 'get_quote_snapshot' }, isError: false, output },
        ],
        toolsetServers: { [server]: { exposure: 'direct', toolsetId } },
      }),
      waitForTaskMcpObservations: () => { throw new Error('Expected immediate snapshot resolution'); },
    },
    conversation: {
      widgetCaller: () => ({ activeTurn: () => ({ id: 'turn', botId: bot.id, source: 'answer', threadId }), inputRoot: () => undefined }),
    },
    store, changed: () => {},
    composeReport: () => { throw new Error('Unexpected report call'); },
    patchReport: () => { throw new Error('Unexpected report call'); },
    readReport: () => { throw new Error('Unexpected report call'); },
  });
  const withoutProduct = makeService([], MARKET_DATA_TOOLSET_ID, MARKET_DATA_TOOLSET_ID);
  const fromUserServer = makeService(marketSnapshotSources, 'user-market', 'user-market');
  try {
    const omitted = await (await withoutProduct.handle(new Request('http://127.0.0.1:1/desktop/widgets/render', {
      method: 'POST', body: JSON.stringify({ assertion: 'admitted-task', arguments: { component, props: {}, snapshotRef: productRef } }),
    }))).json();
    expect(omitted).toMatchObject({ ok: false, failure: { error: 'SNAPSHOT_REF_UNAVAILABLE' } });

    const userMcp = await (await fromUserServer.handle(new Request('http://127.0.0.1:1/desktop/widgets/render', {
      method: 'POST', body: JSON.stringify({
        assertion: 'admitted-task',
        arguments: { component, props: {}, snapshotRef: { server: 'user-market', tool: 'get_quote_snapshot', input: args, pointer } },
      }),
    }))).json();
    expect(userMcp).toMatchObject({ ok: false, failure: { error: 'SNAPSHOT_REF_UNAVAILABLE' } });
    expect(store.widgets(bot.id)).toEqual([]);
  } finally {
    await withoutProduct.close();
    await fromUserServer.close();
    store.close();
  }
});

test('keeps user MCP toolsets, product toolsets, and Bot connector switches strictly separate (ADR-0088 D2/D6)', () => {
  const host = { executable: 'byok-host' };
  const { productToolsets } = starter.createExtensions({ helperHost: host });
  const market = marketDataToolset(host.executable, []);
  const policy = productToolsetPolicy([market, ...productToolsets], []);

  // Product declarations stay locked with source: 'product' and reserve their ids/server names against user MCP configs.
  expect(policy.rows.map(row => ({ id: row.id, source: row.source, locked: row.locked, readOnly: row.readOnly }))).toEqual([
    { id: MARKET_DATA_TOOLSET_ID, source: 'product', locked: true, readOnly: true },
    { id: 'example-renewals', source: 'product', locked: true, readOnly: true },
  ]);
  const userToolset = { command: 'node', args: ['user-mcp.mjs'] };
  const collidingUserRegistry = {
    schemaVersion: MCP_TOOLSETS_SCHEMA_VERSION,
    toolsets: { 'custom-market': { config: { mcpServers: { [MARKET_DATA_TOOLSET_ID]: userToolset } } } },
  };
  expect(reservedToolsetConflict(collidingUserRegistry, policy.names)).toBe('custom-market');
  const cleanUserRegistry = {
    schemaVersion: MCP_TOOLSETS_SCHEMA_VERSION,
    toolsets: { 'user-crm': { config: { mcpServers: { 'user-crm': userToolset } } } },
  };
  expect(reservedToolsetConflict(cleanUserRegistry, policy.names)).toBeUndefined();

  // Bot toolsets (user + product) remain separate from connector references and device-wide connector auth.
  const store = HostStore.open(':memory:');
  try {
    store.saveBot({ ...bot, toolsets: ['user-crm'] }, () => {});
    store.syncDefaultToolsets([MARKET_DATA_TOOLSET_ID], [MARKET_DATA_TOOLSET_ID]);
    expect(store.bots()[0]?.toolsets).toEqual([MARKET_DATA_TOOLSET_ID, 'user-crm']);
    expect(store.botConnectors(bot.id)).toEqual([]);
    expect(() => checkConnectorSwitch('feishu', 'none', true)).toThrow(/connector_not_connected/);
    store.setBotConnector(bot.id, 'feishu', true);
    expect(connectorsView(store, bot.id, [{ id: 'feishu', connection: 'connected', watches: 0 }])).toEqual({
      connectors: [{ id: 'feishu', connection: 'connected', enabled: true, watches: 0 }],
    });
    // Retiring product toolsets never removes user MCP toolsets or disables connector switches.
    store.syncDefaultToolsets([], []);
    expect(store.bots()[0]?.toolsets).toEqual(['user-crm']);
    expect(store.botConnectors(bot.id)).toEqual(['feishu']);
  } finally {
    store.close();
  }
});
