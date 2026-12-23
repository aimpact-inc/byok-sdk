# API Surface and Entry Dependencies

Every public package export and private subpath import across the `@byok-sdk/*` packages has a reviewed closure policy in [`api-surface/entries.json`](../api-surface/entries.json). `bun run check:api-surface` builds and walks each entry's emitted ESM graph to enforce its normalized byte budget, third-party dependency allowlist, `zod`/codegen restrictions, and Node builtin boundaries, and regenerates the summary table below with `node scripts/api-surface/check-api-surface.mjs --update`.

<!-- BEGIN generated: api-surface/entries.json -->

Workspace static closure budgets exclude third-party bytes, sourcemaps and literal lazy imports.
Budgets use normalized bytes: private top-level binding decimal suffixes cost one byte; all other source bytes are preserved. The check also reports raw bytes.
Third-party dependencies and code-generation evidence follow static dependency edges; these are build facts, not a CSP sandbox guarantee.

| Import / command | Purpose | Third-party dependencies | Zod | Normalized budget |
| --- | --- | --- | --- | ---: |
| `@byok-sdk/bot-collaboration` | K8 local Host: BotCollaboration, persona projection, compaction veto, team snapshot | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 3930490 B |
| `@byok-sdk/bot-collaboration/host-kit` | K8 modules a Host adapter composes; Worker-loadable, no @byok-sdk/client | `@cfworker/json-schema`, `zod` | allowed | 789936 B |
| `@byok-sdk/bot-collaboration/package.json` | Package metadata | — | forbidden | 2485 B |
| `@byok-sdk/bot-collaboration/personal-host` | Headless Personal Host composition: loopback server, paired daemon, K8 HostLedger and lifecycle | `@cfworker/json-schema`, `@hono/node-server`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `hono`, `pkce-challenge`, `zod` | allowed | 4492878 B |
| `@byok-sdk/bot-collaboration/rules` | K8 pure rules; Worker-safe, no node:sqlite | `@cfworker/json-schema`, `zod` | allowed | 406542 B |
| `@byok-sdk/bot-collaboration/testing` | K8 shared conformance vectors and K4 fixtures; Worker-loadable, no @byok-sdk/client | `@cfworker/json-schema`, `zod` | allowed | 797361 B |
| `@byok-sdk/bot-collaboration/testing/host` | K8 local L test Host and result-document stub runtime adapter | `@cfworker/json-schema`, `@hono/node-server`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `hono`, `pkce-challenge`, `zod` | allowed | 4047678 B |
| `@byok-sdk/client` | Local daemon composition | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 3368892 B |
| `@byok-sdk/client/adapters` | Runtime adapters; private hosts load lazily | — | forbidden | 951707 B |
| `@byok-sdk/client/adapters/agy` | Antigravity runtime adapter; private hosts load lazily | — | forbidden | 245715 B |
| `@byok-sdk/client/adapters/claude` | Claude runtime adapter; private hosts load lazily | — | forbidden | 373201 B |
| `@byok-sdk/client/adapters/codex` | Codex runtime adapter; private hosts load lazily | — | forbidden | 447122 B |
| `@byok-sdk/client/adapters/cursor` | Cursor runtime adapter; private hosts load lazily | — | forbidden | 208612 B |
| `@byok-sdk/client/adapters/dsh` | DSH runtime adapter; private hosts load lazily | — | forbidden | 389068 B |
| `@byok-sdk/client/adapters/grok` | Grok runtime adapter; private hosts load lazily | — | forbidden | 231774 B |
| `@byok-sdk/client/adapters/opencode` | OpenCode runtime adapter; private hosts load lazily | — | forbidden | 134165 B |
| `@byok-sdk/client/adapters/pi` | Pi runtime adapter; private hosts load lazily | — | forbidden | 245934 B |
| `@byok-sdk/client/agent-memory` | Embedded Agent memory service | — | forbidden | 96025 B |
| `@byok-sdk/client/assertion-client` | Task/device assertions; core includes protected Zod probes | `zod` | allowed | 142380 B |
| `@byok-sdk/client/host-layout` | Pure Host directory layout for shells and installers; no client daemon or runtime SDKs | — | forbidden | 4589 B |
| `@byok-sdk/client/mcp-server` | Tools-only MCP server | — | forbidden | 14999 B |
| `@byok-sdk/client/mcp-server/http` | Tools-only MCP Streamable HTTP framing | — | forbidden | 31861 B |
| `@byok-sdk/client/package.json` | Package metadata | — | forbidden | 7982 B |
| `@byok-sdk/client/packaging` | Single-file Host build: esbuild packaging plugin and SDK asset copy | — | forbidden | 38704 B |
| `@byok-sdk/client/testing` | Runtime adapter and device credential test doubles and runtime-environment source setters | — | forbidden | 890904 B |
| `@byok-sdk/client#byok-acp-runtime` | Private ACP runtime stack (Grok, agy, OpenCode, Cursor) | `@agentclientprotocol/sdk`, `zod` | allowed | 199579 B |
| `@byok-sdk/client#byok-mcp-hub-runtime` | Private MCP hub runtime for SDK helper dispatch | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 79338 B |
| `@byok-sdk/client#byok-mcp-server` | Private subpath sharing the tools-only MCP server core across root and gateway entries | — | forbidden | 14999 B |
| `@byok-sdk/client#byok-mcp-server-http` | Private subpath sharing the MCP Streamable HTTP framing with the loopback gateway | — | forbidden | 31861 B |
| `@byok-sdk/client#byok-npm-acp` | Private npm OAR sessions for Grok and Antigravity, loaded on first use | `@agentclientprotocol/sdk`, `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which`, `zod` | allowed | 9030 B |
| `@byok-sdk/client#byok-npm-child` | Private relays and model reader that a compiled Host runs in its own executable | `@agentclientprotocol/sdk`, `zod` | allowed | 12471 B |
| `@byok-sdk/client#byok-npm-claude` | Private npm OAR sessions for Claude, loaded on first use | `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which` | forbidden | 2734 B |
| `@byok-sdk/client#byok-npm-codex` | Private npm OAR sessions for Codex, loaded on first use | `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which` | forbidden | 2714 B |
| `@byok-sdk/client#byok-npm-dsh` | Private npm OAR sessions for DSH, loaded on first use | `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which` | forbidden | 16384 B |
| `@byok-sdk/client#byok-npm-opencode` | Private npm OAR sessions and model reads for OpenCode, loaded on first use | `@agentclientprotocol/sdk`, `@botiverse/oar`, `cross-spawn`, `isexe`, `path-key`, `shebang-command`, `shebang-regex`, `which`, `zod` | allowed | 58332 B |
| `@byok-sdk/client#byok-pi-runtime-host` | Private Pi runtime host | `@cfworker/json-schema`, `@earendil-works/chord`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, `@earendil-works/pi-mcp`, `@earendil-works/pi-schema`, `@earendil-works/pi-telemetry`, `@earendil-works/pi-tui`, `@isaacs/nonrecursive-glob-match`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `balanced-match`, `brace-expansion`, `chalk`, `cross-spawn`, `diff`, `eventsource`, `eventsource-parser`, `get-east-asian-width`, `graceful-fs`, `highlight.js`, `hosted-git-info`, `ignore`, `isexe`, `lovely-mermaid`, `lru-cache`, `marked`, `marked-cjk-friendly`, `minimatch`, `openai`, `p-limit`, `partial-json`, `path-key`, `pi-web-access`, `pkce-challenge`, `proper-lockfile`, `retry`, `semver`, `shebang-command`, `shebang-regex`, `signal-exit`, `typebox`, `undici`, `which`, `yaml`, `yocto-queue`, `zod` | allowed | 702618 B |
| `@byok-sdk/client#byok-pi-todo-runtime` | Private pure todo runtime | — | forbidden | 409847 B |
| `@byok-sdk/client#byok-runtime-detection` | Private runtime detection state shared by every client entry | — | forbidden | 26625 B |
| `@byok-sdk/client#byok-runtime-environment` | Private runtime environment caches and error identity shared by every client entry | — | forbidden | 22047 B |
| `@byok-sdk/cloud` | Cloud coordination and HTTP handlers | `@cfworker/json-schema`, `hono`, `zod` | allowed | 669374 B |
| `@byok-sdk/cloud-dataplane` | Postgres stores and Node operations | `@cfworker/json-schema`, `@nodable/entities`, `anynum`, `aws4fetch`, `fast-xml-builder`, `fast-xml-parser`, `hono`, `is-unsafe`, `path-expression-matcher`, `pg`, `pg-connection-string`, `pg-int8`, `pg-native`, `pg-pool`, `pg-protocol`, `pg-types`, `postgres-array`, `postgres-bytea`, `postgres-date`, `postgres-interval`, `strnum`, `xml-naming`, `xtend`, `zod` | allowed | 960919 B |
| `@byok-sdk/cloud-dataplane/package.json` | Package metadata | — | forbidden | 1985 B |
| `@byok-sdk/cloud-dataplane/runtime` | Worker online stores; pg requires nodejs_compat | `@cfworker/json-schema`, `@nodable/entities`, `anynum`, `aws4fetch`, `fast-xml-builder`, `fast-xml-parser`, `hono`, `is-unsafe`, `path-expression-matcher`, `pg`, `pg-connection-string`, `pg-int8`, `pg-native`, `pg-pool`, `pg-protocol`, `pg-types`, `postgres-array`, `postgres-bytea`, `postgres-date`, `postgres-interval`, `strnum`, `xml-naming`, `xtend`, `zod` | allowed | 926669 B |
| `@byok-sdk/cloud/experimental/saas-host` | Experimental single-process Topology H SaaS Host test harness (read-only) | `@cfworker/json-schema`, `zod` | allowed | 368947 B |
| `@byok-sdk/cloud/package.json` | Package metadata | — | forbidden | 1568 B |
| `@byok-sdk/core` | Shared contracts and validation | `zod` | allowed | 111707 B |
| `@byok-sdk/core/crypto` | Single portable WebCrypto entry: one-shot HPKE, Ed25519, P-256 ECDSA/ECDH, HMAC | — | forbidden | 19452 B |
| `@byok-sdk/core/direct-channel` | Direct-channel E2EE pairing, handshake, activation, framed transport, and qr-pinned trust anchor | — | forbidden | 107881 B |
| `@byok-sdk/core/package.json` | Package metadata | — | forbidden | 2357 B |
| `@byok-sdk/core/provider-model` | Shared provider model validation and failure classification | — | forbidden | 1533 B |
| `@byok-sdk/core/sealed-payload` | Sealed payload v1 byte rules | `zod` | allowed | 71636 B |
| `@byok-sdk/core/sqlite-node` | Read-only SQLite format admission and private snapshots for Node stores | — | forbidden | 5648 B |
| `@byok-sdk/core/system-tool` | Trusted system tools for Node hosts | — | forbidden | 2981 B |
| `@byok-sdk/core#byok-core-errors` | Private error class identity shared across core entries without pulling zod into schema-free subpaths | — | forbidden | 3373 B |
| `@byok-sdk/keys` | Local provider credential custody | `zod` | allowed | 321846 B |
| `@byok-sdk/keys/model-route` | Headless Pi model route: choices, linkage, field errors and submission | `zod` | allowed | 367659 B |
| `@byok-sdk/keys/package.json` | Package metadata | — | forbidden | 1779 B |
| `@byok-sdk/keys/pi-catalog` | Pinned pi-ai catalog lookup for pi_model | `zod` | allowed | 336906 B |
| `@byok-sdk/market-data` | Device-local market data tools and validated finance snapshots | `@aimpact-inc/fin-ui-spec`, `stock-sdk`, `zod` | allowed | 32768 B |
| `@byok-sdk/market-data/package.json` | Package version metadata | — | forbidden | 2048 B |
| `@byok-sdk/protocol` | Wire schemas and codecs; codegen negative control | `@cfworker/json-schema`, `zod` | allowed | 188459 B |
| `@byok-sdk/protocol/agent-memory` | Agent memory Host contract; schema-free | — | forbidden | 1560 B |
| `@byok-sdk/protocol/constants` | Schema-free protocol values | — | forbidden | 11118 B |
| `@byok-sdk/protocol/extension-preview` | Host-neutral capability declaration and dry-run preview; schema-free | — | forbidden | 4499 B |
| `@byok-sdk/protocol/package.json` | Package metadata | — | forbidden | 2229 B |
| `@byok-sdk/protocol/report-layout` | Report layout layer (dynamic_report.v2): spec, limits, validator, element-id patches, retry, envelope | `zod` | allowed | 25776 B |
| `@byok-sdk/protocol/report-layout/testing` | Test-only golden fixtures for dynamic_report.v2 (report-layout); never imported by runtime code | — | forbidden | 17746 B |
| `@byok-sdk/protocol/watch` | Watch catalog and ingress channels, numeric conditions, schedule, usage and watch-inbox.v1 contract | — | forbidden | 39724 B |
| `@byok-sdk/server` | Resident Node server | `@cfworker/json-schema`, `@hono/node-server`, `hono`, `zod` | allowed | 878922 B |
| `@byok-sdk/server/execution-core` | Host execution core: FIFO, ledger, routines, memory restore | `@cfworker/json-schema`, `zod` | allowed | 432914 B |
| `@byok-sdk/server/execution-core/canonical` | Worker-safe canonical JSON hash | — | forbidden | 632 B |
| `@byok-sdk/server/package.json` | Package metadata | — | forbidden | 2138 B |
| `@byok-sdk/server#byok-embedded-blob-storage` | Private embedded blob store composition | `@cfworker/json-schema`, `zod` | allowed | 317553 B |
| `@byok-sdk/watch-worker` | Watch Worker template for workerd: createWatchWorker, WatchHub, pull channels and signed vendor ingress | — | forbidden | 101140 B |
| `@byok-sdk/watch-worker/custody` | Watch Worker admin-route operations for the custody role process | — | forbidden | 44867 B |
| `@byok-sdk/watch-worker/inbox` | Host outbound watch-inbox.v1 reader | — | forbidden | 48714 B |
| `@byok-sdk/watch-worker/package.json` | Package metadata | — | forbidden | 1776 B |
| `bin:byok-agent` | Device daemon CLI | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 3299852 B |
| `bin:byok-agent-memory-mcp` | Agent memory MCP helper | — | forbidden | 49485 B |
| `bin:byok-agent-message-mcp` | Agent message MCP helper | — | forbidden | 49489 B |
| `bin:byok-agent-result-mcp` | Task-bound structured outcome MCP helper | — | forbidden | 49485 B |
| `bin:byok-mcp-hub` | Task-bound MCP discovery and dispatch helper | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 79686 B |
| `bin:byok-pi-durable` | Pi durable launcher; host loads lazily | — | forbidden | 446 B |
| `bin:byok-pi-prepared` | Pi prepared launcher; host loads lazily | — | forbidden | 517 B |
| `bin:byok-pi-provider-launcher` | Provider credential custody launcher | `zod` | allowed | 243265 B |
| `bin:byok-pi-rpc` | Pi RPC launcher; host loads lazily | — | forbidden | 495 B |

<!-- END generated: api-surface/entries.json -->
