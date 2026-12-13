import { afterEach, expect, expectTypeOf, test, vi } from 'vitest';
import { marketWidgetPointer } from '@byok-sdk/market-data';
import type { DaemonTaskMcpObservations } from '@byok-sdk/client';
import type { ByokServer } from '@byok-sdk/server';
import { marketFetch, recordedDates } from '../../../../../packages/market-data/tests/fixtures/market-fetch.ts';
import { declareReadToolset, inspectOperation } from '../../../extensions/preview.ts';
import starter, { renewals } from '../../../extensions/starter.ts';
import type { DesktopHostExtensions } from '../launch.ts';
import { productToolsetPolicy } from '../permissions/product-toolsets.ts';
import { HostStore, USER_BOT_TOOLSETS_MAX } from '../store/store.ts';
import { WidgetService } from '../widgets/service.ts';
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
