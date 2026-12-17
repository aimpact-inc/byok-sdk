---
schemaVersion: archcontext.adr/v1
title: Device-local market data toolset
decidedAt: 2026-12-11
appliesTo:
  - module.sdk.market-data
  - component.desktop.host
---

# ADR-0086 Device-local market data toolset

The owner approved the first slice in [#3063](https://github.com/aimpact-inc/byok-sdk/issues/3063) on 2026-12-11. (Renumbered from `ADR-0075` to `ADR-0086` on 2026-12-18 to resolve the numbering collision with [ADR-0075](./ADR-0075-google-connectors.md) Google connectors.)

**Composition, 2026-12-12 · [ADR-0088](ADR-0088-sdk-capability-extensions.md).** Market data is a domain extension. The reference desktop selects it by default through [the product toolset declaration](../../examples/desktop-bot-app/src/host/market-data/mcp-server.ts). An owner can deselect it for one Bot. Initial selection preserves existing choices when all 16 slots are taken. A Host with no finance use case can omit the toolset without changing Agent execution. When a product needs financial evidence it must retain the same-task binding below.

**Product selection and Bot selection ([#3164](https://github.com/aimpact-inc/byok-sdk/issues/3164)).** The [reference extension](../../examples/desktop-bot-app/extensions/host.ts) supplies the toolset, the command that serves it and the trusted snapshot sources. A Bot may opt out without affecting other Bots. A product may omit the extension altogether. After withdrawal ordinary work can still run on a previously seeded store. The Host remembers that the default was already applied and does not silently enable it again. User-defined toolsets do not acquire the withdrawn product's evidence binding.

`@byok-sdk/market-data` owns the argument schemas, tool execution, normalized
market results, and finance snapshot projections. It uses `stock-sdk` 2.5.0
for public quotes, bars, search, and fund data. `@aimpact-inc/fin-ui-spec` owns
the snapshot types, limits, and validation. The Desktop Host owns the stdio
role, toolset admission and per-Bot selection. The [widget trust boundary](ADR-0053-chat-dynamic-widgets.md)
and its [successor](ADR-0068-gen-ui-a2ui.md) use a direct, same-task result
reference.

Requests go from the user's device to the quote provider. Cloudflare Workers
and watches do not fetch through this package. The owner approved personal use
on the user's device without data-licensing acknowledgements or opt-in prompts.

The tool names shared with AiphaBee are `resolve_security`,
`get_quote_snapshot`, `get_price_history`, `resolve_benchmark`,
`get_benchmark_price_history`, `calculate_relative_returns`,
`get_intraday_timeline`, `get_fund_nav_history`, and `get_fund_profile`.
AiphaBee switches these tools upstream after the BYOK change merges and removes
its duplicate implementation.
