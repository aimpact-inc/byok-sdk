import { financeReportExtensions } from '../src/host/genui/finance-assembly.ts';
import type { DesktopHostExtensions } from '../src/host/launch.ts';
import {
  MARKET_DATA_MCP_COMMAND, marketDataToolset, marketSnapshotSources, runMarketDataMcpServer,
} from '../src/host/market-data/mcp-server.ts';

/**
 * This product includes Market data and optional `fin-ui` finance reports/widgets. A fork can export `{}` (or
 * `./starter.ts`) to omit Market data and `fin-ui` together while keeping full non-finance `DataTable` reports.
 */
const hostExtension: DesktopHostExtensions = {
  runArgvRole({ args }) {
    if (args[0] === MARKET_DATA_MCP_COMMAND) return runMarketDataMcpServer(args.slice(1));
    return undefined;
  },
  createExtensions({ helperHost: { executable, entry } }) {
    return {
      productToolsets: [marketDataToolset(executable, entry === undefined ? [] : [entry])],
      snapshotSources: marketSnapshotSources,
      reportExtensions: financeReportExtensions,
    };
  },
};

export default hostExtension;
