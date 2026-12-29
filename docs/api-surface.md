# API Surface and Entry Dependencies

Every public package export and private subpath import across the `@byok-sdk/*` packages has a reviewed closure policy in [`api-surface/entries.json`](../api-surface/entries.json). `bun run check:api-surface` builds and walks each entry's emitted ESM graph to enforce its normalized byte budget, third-party dependency allowlist, `zod`/codegen restrictions, and Node builtin boundaries, and regenerates the summary table below with `node scripts/api-surface/check-api-surface.mjs --update`.

An entry under `@byok-sdk/<package>/internal` holds names that only sibling packages use. It is no public API: the goldens, the name map and the upgrade notes leave it out, and an example cannot import it. Its closure policy still applies.

[`public-name-map.tsv`](../scripts/api-surface/public-name-map.tsv) maps each public name to `byok-rust`. A `new shape` or `behavior first` row is `open` until the Rust shape is built, and a `done` row names the declaration or the test that shows it. `node scripts/api-surface/public-name-map.mjs --summary` counts the open rows of each package, and `--require-complete` fails while one is open.

<!-- BEGIN generated: api-surface/entries.json -->

Workspace static closure budgets exclude third-party bytes, sourcemaps and literal lazy imports.
Budgets use normalized bytes: private top-level binding decimal suffixes cost one byte; all other source bytes are preserved. The check also reports raw bytes.
Third-party dependencies and code-generation evidence follow static dependency edges; these are build facts, not a CSP sandbox guarantee.

| Import / command | Purpose | Third-party dependencies | Zod | Normalized budget |
| --- | --- | --- | --- | ---: |
| `@byok-sdk/bot-collaboration` | Workers-portable bot collaboration: turns, threads, cards, dreams, routines, views, and BotRowStore | `@cfworker/json-schema`, `hono`, `zod` | allowed | 1063149 B |
| `@byok-sdk/bot-collaboration/host-kit` | K8 modules a Host adapter composes; Worker-loadable, zero Node builtins | `@cfworker/json-schema`, `hono`, `zod` | allowed | 1068579 B |
| `@byok-sdk/bot-collaboration/node` | Node-only SQLite HostLedger BotCollaboration, personal-host bot wiring, and ledger inspection | `@cfworker/json-schema`, `@hono/node-server`, `hono`, `zod` | allowed | 1821716 B |
| `@byok-sdk/bot-collaboration/package.json` | Package metadata | — | forbidden | 3052 B |
| `@byok-sdk/bot-collaboration/rules` | K8 pure rules; Worker-safe, zero Node builtins | `@cfworker/json-schema`, `zod` | allowed | 425300 B |
| `@byok-sdk/bot-collaboration/testing` | K8 shared conformance vectors and K4 fixtures; Worker-loadable, zero Node builtins | `@cfworker/json-schema`, `hono`, `zod` | allowed | 929634 B |
| `@byok-sdk/bot-collaboration/testing/host` | K8 local L test Host and result-document stub runtime adapter | `@cfworker/json-schema`, `@hono/node-server`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `hono`, `pkce-challenge`, `zod` | allowed | 3723929 B |
| `@byok-sdk/cli` | CLI executable composition: daemon lifecycle, default drivers, diagnostics, and host wiring | `@cfworker/json-schema`, `@hono/node-server`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `hono`, `pkce-challenge`, `zod` | allowed | 3967466 B |
| `@byok-sdk/cli/package.json` | Package metadata | — | forbidden | 2559 B |
| `@byok-sdk/cli/packaging` | Bundler packaging plugin and import.meta exemptions for compiled Hosts | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 1221675 B |
| `@byok-sdk/device` | Local device daemon: identity, journal, admission, agent homes, plugins, and delivery | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 2521764 B |
| `@byok-sdk/device/agent-memory` | Embedded-host composition surface for Agent memory and stdio MCP server | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 711826 B |
| `@byok-sdk/device/assertion-client` | Daemon-side device and task assertion request client | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 655820 B |
| `@byok-sdk/device/host-layout` | Canonical per-host local storage layout helper (resolveHostLayout) | — | forbidden | 242751 B |
| `@byok-sdk/device/internal/cli-control` | CLI-only daemon control client, protocol, store lock, and reserved MCP stdio runners | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 462920 B |
| `@byok-sdk/device/mcp-server` | Device-side MCP server stdio and protocol surface | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 194863 B |
| `@byok-sdk/device/mcp-server/http` | Device-side MCP server HTTP transport | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 211753 B |
| `@byok-sdk/device/package.json` | Package metadata | — | forbidden | 3408 B |
| `@byok-sdk/device#byok-device-cli-control` | Private single-identity alias for CLI daemon control and owner lock | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 462920 B |
| `@byok-sdk/device#byok-mcp-server` | Private single-identity alias for device MCP server | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 194863 B |
| `@byok-sdk/device#byok-mcp-server-http` | Private single-identity alias for device MCP HTTP transport | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 211753 B |
| `@byok-sdk/host` | Workers-portable Host: runs, retries, Hono HTTP application, execution-core rules, and schedules | `@cfworker/json-schema`, `hono`, `zod` | allowed | 581482 B |
| `@byok-sdk/host/experimental/saas-host` | Experimental hosted SaaS Host contract and terminal receipt helpers (Workers-portable) | `@cfworker/json-schema`, `zod` | allowed | 376937 B |
| `@byok-sdk/host/node` | Node-only Host: loopback HTTP server, SQLite createByokServer, HostLedger, and HostExecutionCore | `@cfworker/json-schema`, `@hono/node-server`, `hono`, `zod` | allowed | 926332 B |
| `@byok-sdk/host/package.json` | Package metadata | — | forbidden | 1892 B |
| `@byok-sdk/kernel` | Pure zero-dependency execution kernel: tenants, runs, attempts, approvals, digests, and state transitions | — | forbidden | 45800 B |
| `@byok-sdk/kernel/approval` | Kernel head-approval decision state machine | — | forbidden | 5245 B |
| `@byok-sdk/kernel/attempt` | Kernel task-attempt decision state machine | — | forbidden | 6402 B |
| `@byok-sdk/kernel/internal` | Names that only the other SDK packages use | — | forbidden | 27770 B |
| `@byok-sdk/kernel/package.json` | Package metadata | — | forbidden | 1645 B |
| `@byok-sdk/kernel/run` | Kernel run decision state machine | — | forbidden | 16983 B |
| `@byok-sdk/market-data` | Device-local market data tools and validated finance snapshots | `@aimpact-inc/fin-ui-spec`, `stock-sdk`, `zod` | allowed | 32768 B |
| `@byok-sdk/market-data/package.json` | Package version metadata | — | forbidden | 2048 B |
| `@byok-sdk/platform` | OS-level primitives: process trees, path mutation gate, file durability, service lifecycle, and key stores | — | forbidden | 239259 B |
| `@byok-sdk/platform/internal` | Names that only the other SDK packages use | — | forbidden | 213706 B |
| `@byok-sdk/platform/package.json` | Package metadata | — | forbidden | 1904 B |
| `@byok-sdk/platform/testing` | In-memory device credential backend for tests | — | forbidden | 829 B |
| `@byok-sdk/runtime` | Runtime adapter contract, capability descriptors, MCP client bridge, and conformance types | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 179562 B |
| `@byok-sdk/runtime/package.json` | Package metadata | — | forbidden | 2271 B |
| `@byok-sdk/runtime/provider-profile` | Workers- and QuickJS-portable provider profile schemas, Pi model config, URL normalization, and secret rules | `zod` | allowed | 13720 B |
| `@byok-sdk/runtime/testing` | Stub runtime descriptor helper for tests | — | forbidden | 422 B |
| `@byok-sdk/store` | Workers-portable store ports, contracts, truth types, and process-local stores | — | allowed | 145140 B |
| `@byok-sdk/store/internal` | Names that only the other SDK packages use | `zod` | allowed | 98962 B |
| `@byok-sdk/store/package.json` | Package metadata | — | forbidden | 2260 B |
| `@byok-sdk/store/postgres` | Cloudflare Workers online Postgres (Hyperdrive/pg) and R2 object/blob stores | `@nodable/entities`, `anynum`, `aws4fetch`, `fast-xml-builder`, `fast-xml-parser`, `is-unsafe`, `path-expression-matcher`, `pg`, `pg-connection-string`, `pg-int8`, `pg-native`, `pg-pool`, `pg-protocol`, `pg-types`, `postgres-array`, `postgres-bytea`, `postgres-date`, `postgres-interval`, `strnum`, `xml-naming`, `xtend`, `zod` | allowed | 373933 B |
| `@byok-sdk/store/postgres/migrate` | Node-only Postgres schema migration runner, cleanup, and tenant erasure | — | forbidden | 88589 B |
| `@byok-sdk/store/sqlite` | Node-only SQLite store implementations and snapshot/compatibility utilities | — | forbidden | 292071 B |
| `@byok-sdk/watch-worker` | Watch Worker template for workerd: createWatchWorker, WatchHub, pull channels and signed vendor ingress | — | forbidden | 127094 B |
| `@byok-sdk/watch-worker/contract` | Watch catalog and ingress channels, numeric conditions, schedule, usage and watch-inbox.v1 contract | — | forbidden | 39244 B |
| `@byok-sdk/watch-worker/custody` | Watch Worker admin-route operations for the custody role process | — | forbidden | 6519 B |
| `@byok-sdk/watch-worker/host` | Watch plugin Host-side rules, watch.sqlite store, and crash-safe hit-confirm-once bridge | — | forbidden | 343345 B |
| `@byok-sdk/watch-worker/inbox` | Host outbound watch-inbox.v1 reader | — | forbidden | 17041 B |
| `@byok-sdk/watch-worker/package.json` | Package metadata | — | forbidden | 1986 B |
| `@byok-sdk/wire` | Workers-portable wire frames, schemas, envelopes, and HTTP contracts; the subpaths also load in QuickJS | `@cfworker/json-schema`, `zod` | allowed | 217791 B |
| `@byok-sdk/wire/agent-memory` | Portable Agent memory wire constants and contracts (zero Zod) | — | forbidden | 1560 B |
| `@byok-sdk/wire/constants` | Portable wire version and capability constants (zero Zod) | — | forbidden | 10519 B |
| `@byok-sdk/wire/crypto` | Portable WebCrypto Ed25519/HPKE/SHA-256 primitives (zero Zod) | — | forbidden | 61834 B |
| `@byok-sdk/wire/direct-channel` | Portable direct-channel E2EE handshake and transport framing (zero Zod) | — | forbidden | 149805 B |
| `@byok-sdk/wire/internal` | Names that only the other SDK packages use | `@cfworker/json-schema`, `zod` | allowed | 188248 B |
| `@byok-sdk/wire/package.json` | Package metadata | — | forbidden | 2270 B |
| `@byok-sdk/wire/sealed-payload` | Portable sealed task-payload schemas and encryption helpers | `zod` | allowed | 115201 B |
| `@byok-sdk/worker` | Coding-agent worker adapters composition, runtime environment builder, and native asset helpers | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 1212272 B |
| `@byok-sdk/worker/agy` | Antigravity runtime adapter subpath | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 520943 B |
| `@byok-sdk/worker/claude` | Claude Code runtime adapter subpath | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 584182 B |
| `@byok-sdk/worker/codex` | Codex runtime adapter subpath | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 568596 B |
| `@byok-sdk/worker/dsh` | DSH runtime adapter subpath | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 527626 B |
| `@byok-sdk/worker/grok` | Grok runtime adapter subpath | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 515806 B |
| `@byok-sdk/worker/opencode` | OpenCode runtime adapter subpath | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 482717 B |
| `@byok-sdk/worker/package.json` | Package metadata | — | forbidden | 5837 B |
| `@byok-sdk/worker/pi` | Pi runtime adapter subpath | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 678254 B |
| `@byok-sdk/worker/pi-runtime-host` | Isolated Pi RPC/prepared/durable runtime host entry (carries @earendil-works/* closure) | `@earendil-works/chord`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, `@earendil-works/pi-mcp`, `@earendil-works/pi-schema`, `@earendil-works/pi-telemetry`, `@earendil-works/pi-tui`, `@isaacs/nonrecursive-glob-match`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `balanced-match`, `brace-expansion`, `chalk`, `cross-spawn`, `diff`, `eventsource`, `eventsource-parser`, `get-east-asian-width`, `graceful-fs`, `highlight.js`, `hosted-git-info`, `ignore`, `isexe`, `lovely-mermaid`, `lru-cache`, `marked`, `marked-cjk-friendly`, `minimatch`, `openai`, `p-limit`, `partial-json`, `path-key`, `pi-web-access`, `pkce-challenge`, `proper-lockfile`, `retry`, `semver`, `shebang-command`, `shebang-regex`, `signal-exit`, `typebox`, `undici`, `which`, `yaml`, `yocto-queue`, `zod` | allowed | 772797 B |
| `@byok-sdk/worker/testing` | Worker testing helpers and fake runtime utilities | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 1009625 B |
| `@byok-sdk/worker#byok-npm-acp` | Private single-identity alias for published OAR ACP driver | `@agentclientprotocol/sdk`, `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which`, `zod` | allowed | 9030 B |
| `@byok-sdk/worker#byok-npm-child` | Private single-identity alias for published OAR child roles | `@agentclientprotocol/sdk`, `zod` | allowed | 13668 B |
| `@byok-sdk/worker#byok-npm-claude` | Private single-identity alias for published OAR Claude driver | `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which` | forbidden | 2584 B |
| `@byok-sdk/worker#byok-npm-codex` | Private single-identity alias for published OAR Codex driver | `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which` | forbidden | 2810 B |
| `@byok-sdk/worker#byok-npm-dsh` | Private single-identity alias for published OAR DSH driver | `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which` | forbidden | 3799 B |
| `@byok-sdk/worker#byok-npm-opencode` | Private single-identity alias for published OAR OpenCode driver | `@agentclientprotocol/sdk`, `@botiverse/oar`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `cross-spawn`, `eventsource`, `eventsource-parser`, `isexe`, `path-key`, `pkce-challenge`, `shebang-command`, `shebang-regex`, `which`, `zod` | allowed | 441672 B |
| `@byok-sdk/worker#byok-pi-runtime-host` | Private single-identity alias for Pi runtime host | `@earendil-works/chord`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, `@earendil-works/pi-mcp`, `@earendil-works/pi-schema`, `@earendil-works/pi-telemetry`, `@earendil-works/pi-tui`, `@isaacs/nonrecursive-glob-match`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `balanced-match`, `brace-expansion`, `chalk`, `cross-spawn`, `diff`, `eventsource`, `eventsource-parser`, `get-east-asian-width`, `graceful-fs`, `highlight.js`, `hosted-git-info`, `ignore`, `isexe`, `lovely-mermaid`, `lru-cache`, `marked`, `marked-cjk-friendly`, `minimatch`, `openai`, `p-limit`, `partial-json`, `path-key`, `pi-web-access`, `pkce-challenge`, `proper-lockfile`, `retry`, `semver`, `shebang-command`, `shebang-regex`, `signal-exit`, `typebox`, `undici`, `which`, `yaml`, `yocto-queue`, `zod` | allowed | 772797 B |
| `@byok-sdk/worker#byok-pi-todo-runtime` | Private single-identity alias for bundled Pi todo runtime | — | forbidden | 409847 B |
| `bin:byok-agent` | BYOK headless daemon and CLI executable | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 3475795 B |
| `bin:byok-agent-memory-mcp` | Agent memory MCP helper | — | forbidden | 49485 B |
| `bin:byok-agent-message-mcp` | Agent message MCP helper | — | forbidden | 49489 B |
| `bin:byok-agent-result-mcp` | Task-bound structured outcome MCP helper | — | forbidden | 49485 B |
| `bin:byok-pi-durable` | Reserved helper binary for Pi durable-lane runtime | — | forbidden | 600 B |
| `bin:byok-pi-prepared` | Reserved helper binary for Pi prepared-lane runtime | — | forbidden | 578 B |
| `bin:byok-pi-provider-launcher` | Provider credential custody launcher | `zod` | allowed | 243265 B |
| `bin:byok-pi-rpc` | Reserved helper binary for Pi RPC runtime | — | forbidden | 556 B |

<!-- END generated: api-surface/entries.json -->
