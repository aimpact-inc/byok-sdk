# @byok-sdk/market-data

Read-only market data tools for a local BYOK Host. The package uses
[`stock-sdk`](https://www.npmjs.com/package/stock-sdk) to retrieve public,
delayed market data on the user's device. Install it in a desktop or local
integration. The package has no server or credentials of its own.

- `resolve_security`, `get_quote_snapshot`, `get_price_history`, and
  `get_intraday_timeline` cover mainland China, Hong Kong and US listings.
- `resolve_benchmark` and `get_benchmark_price_history` cover supported
  mainland China and Hong Kong indexes. The Hong Kong list covers the Hang
  Seng Index and Hang Seng China Enterprises Index.
- `calculate_relative_returns` compares two price histories on their shared
  dates. Pass matching bar periods and price adjustment bases.
- `get_fund_nav_history` and `get_fund_profile` cover Chinese mutual funds.

Use `MARKET_TOOL_CATALOG` for tool names and JSON input schemas. Pass the
resolved instrument ID to the data tool. `callMarketTool(name, args, signal)`
returns data with its `asOf` date when the source provides one, plus any
snapshots that pass fin-ui validation. Desktop Hosts can attach the snapshots
at `structuredContent.widgets` for same-turn widget references.

Run the opt-in network smoke from this workspace with
`bun run --filter @byok-sdk/market-data smoke:live --live`.

## License

AGPL-3.0-only.

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
