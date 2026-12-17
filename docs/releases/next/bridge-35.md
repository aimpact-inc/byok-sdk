## Desktop Bridge 35

`examples/desktop-bot-app` moves `BRIDGE_VERSION` / `EXPECTED_BRIDGE_VERSION` from **34** to **35** (`bridge-contract.json`, `src/bridge/protocol.ts`, `native/byok-shell/src/contract.rs`; `#3290`, `#3291`). Rebuild and ship the JavaScript Host and the native Rust shell (`byok-shell`) together so the bridge contract matches.

- **Added methods & push event:** `thread.prepare` (desktop only), `product.call` (Web relay only for methods declared `remote: true`, never phones) and the `thread.prepared` push event, which the shell forwards like the connector auth events ([ADR-0091](../../adr/ADR-0091-fork-pages-and-prepared-conversations.md)).
- **Forks:** no step unless you use the new slots. A fork that patched the sidebar or `Route` for its own page can move it to `brand/ui.ts` `pages` and its data reads to `extensions/host.ts` `productMethods`; `Route` gains `{ mode: "page"; page }`, so an exhaustive `switch` over `route().mode` in fork code needs that case.
