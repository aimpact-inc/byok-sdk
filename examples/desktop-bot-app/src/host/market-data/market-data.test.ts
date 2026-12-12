import { afterEach, expect, test, vi } from 'vitest';
import { marketWidgetPointer } from '@byok-sdk/market-data';
import type { DaemonTaskMcpObservations } from '@byok-sdk/client';
import type { ByokServer } from '@byok-sdk/server';
import { marketFetch, recordedDates } from '../../../../../packages/market-data/tests/fixtures/market-fetch.ts';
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
    store.initializeDefaultToolset(MARKET_DATA_TOOLSET_ID);
    expect(store.bots()[0]?.toolsets).toEqual(['custom', MARKET_DATA_TOOLSET_ID]);
    store.saveBot({ ...bot, toolsets: ['custom'] }, () => {});
    store.initializeDefaultToolset(MARKET_DATA_TOOLSET_ID);
    expect(store.bots()[0]?.toolsets).toEqual(['custom']);
  } finally {
    store.close();
  }
});


test('preserves a Bot’s full existing tool selection', () => {
  const store = HostStore.open(':memory:');
  try {
    const toolsets = Array.from({ length: USER_BOT_TOOLSETS_MAX }, (_, index) => `custom-${index.toString().padStart(2, '0')}`);
    store.saveBot({ ...bot, toolsets }, () => {});
    const before = store.roster();
    store.initializeDefaultToolset(MARKET_DATA_TOOLSET_ID);
    expect(store.roster()).toEqual(before);
  } finally {
    store.close();
  }
});
