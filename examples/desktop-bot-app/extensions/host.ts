import { withDevAssembly } from '../src/host/genui/dev-assembly.ts';
import { financeReportExtensions } from '../src/host/genui/finance-assembly.ts';
import type { DesktopHostExtensions } from '../src/host/launch.ts';
import {
  MARKET_DATA_MCP_COMMAND, marketDataToolset, marketSnapshotSources, runMarketDataMcpServer,
} from '../src/host/market-data/mcp-server.ts';

/**
 * This product includes Market data, optional `fin-ui` finance reports/widgets, and optional dev-ui plugin cards. A fork
 * can export `{}` (or `./starter.ts`) to omit them all while keeping full non-finance `DataTable` reports, or pass
 * `financeReportExtensions` without `withDevAssembly` to omit dev-ui alone.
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
      reportExtensions: withDevAssembly(financeReportExtensions),
    };
  },
};

export default hostExtension;
