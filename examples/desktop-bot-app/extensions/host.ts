import type { DesktopHostExtensions } from '@byok-sdk/client';
import {
  MARKET_DATA_MCP_COMMAND, marketDataToolset, marketSnapshotSources, runMarketDataMcpServer,
} from '../src/host/market-data/mcp-server.ts';

/** This product includes Market data. A fork can export {} to omit the service, command and trusted sources together. */
const hostExtension: DesktopHostExtensions = {
  runArgvRole({ args }) {
    if (args[0] === MARKET_DATA_MCP_COMMAND) return runMarketDataMcpServer(args.slice(1));
    return undefined;
  },
  createExtensions({ helperHost: { executable, entry } }) {
    return {
      productToolsets: [marketDataToolset(executable, entry === undefined ? [] : [entry])],
      snapshotSources: marketSnapshotSources,
    };
  },
};

export default hostExtension;
