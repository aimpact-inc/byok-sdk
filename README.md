# BYOK SDK

Connect your app to coding agents already authenticated on your users' devices.

English | [简体中文](README.zh-CN.md)

`v0.55.0` · `Wire v9` · `Node.js >= 24.22.3` · [Apache License 2.0](LICENSE)

## Overview

BYOK SDK lets your Host app pair a device, send work to a local coding agent, and track progress and results. The `byok-agent` daemon runs tasks through the user's existing runtime login. Your app owns the UI and user authorization. The SDK provides device enrollment, authenticated dispatch, and execution events.

```text
Host app ⇄ Server / Cloud kernel ⇄ Local device daemon (byok-agent)
                                         ⇅
                       Claude Code / Codex / Antigravity / Pi
```

## Quick start

Existing Hosts should first read the [upgrade checklist](docs/releases/host-upgrade-0.55.0.md).

Install the packages for your deployment. To try pairing and dispatch end to end, start with the [basic example](examples/basic/README.md).

<!-- BEGIN install-matrix -->

### Self-hosted

Use it for a self-hosted deployment, such as Aiphabee: `server` is the
Hono/HTTP façade over the shared `cloud` kernel, `client` is the local
daemon, and `keys` keeps provider credentials on the device.

```sh
npm install @byok-sdk/client@0.55.0 @byok-sdk/server@0.55.0 @byok-sdk/keys@0.55.0
```

Also installed: `@byok-sdk/cloud`, `@byok-sdk/core`, `@byok-sdk/protocol`.

```ts
import { createByokServer } from '@byok-sdk/server';
```

### Hosted / Cloudflare

Use it for a hosted service: `cloud` for the device routes and activity/approval timeline folds, and `cloud-dataplane`
for the Postgres + R2 data plane (`@byok-sdk/cloud-dataplane/runtime` on
Workers through Hyperdrive).

```sh
npm install @byok-sdk/cloud@0.55.0 @byok-sdk/cloud-dataplane@0.55.0
```

Also installed: `@byok-sdk/core`, `@byok-sdk/protocol`.

<!-- END install-matrix -->

Install add-ons as needed. `keys` is already part of the self-hosted install set.

```sh
npm install @byok-sdk/bot-collaboration@0.55.0
npm install @byok-sdk/watch-worker@0.55.0
npm install @byok-sdk/keys@0.55.0
```

### Pair a device and dispatch a task

1. Start the basic example, or embed `createByokServer` from `@byok-sdk/server` and mount `server.hono` in your HTTP app. Issue a pairing code through `server.pairing.createPairingCode({ productId })` from an authorized Host route. See the [server guide](packages/server/README.md#embed-the-server).
2. On the device, authenticate a supported runtime as the OS user running the daemon. Save a `device.json` with the Host's `productName`, matching `productId`, and `serverUrl`. Use private absolute paths for the daemon store and Agent home. The [CLI setup guide](docs/device-setup.md#cli-path) has a complete config for the demo at `http://localhost:8787`.
3. From the project where you installed `@byok-sdk/client`, replace `PAIRING_CODE` with the actual code and run the following. For a deployed Host, use its server URL.

```sh
npm exec --no -- byok-agent config check --json --config device.json
npm exec --no -- byok-agent pair PAIRING_CODE --server http://localhost:8787 --config device.json
npm exec --no -- byok-agent start --config device.json
```

In a second terminal, run `npm exec --no -- byok-agent status --config device.json`. When it reports `phase=running connection=open`, select the device and runtime in the example UI and click **Dispatch**. For embedded daemon APIs and diagnostics, see the [client guide](packages/client/README.md) and [device setup](docs/device-setup.md#embedded-path).

## Packages

All ten public packages in this release use **0.55.0**.

| Package | Role |
| --- | --- |
| [`@byok-sdk/client`](packages/client/README.md) | Device daemon, `byok-agent` CLI, and runtime adapters |
| [`@byok-sdk/server`](packages/server/README.md) | Self-hosted Hono façade and Host execution APIs |
| [`@byok-sdk/cloud`](packages/cloud/README.md) | Hosted device HTTP handlers, shared coordination kernel, and timeline folds |
| [`@byok-sdk/cloud-dataplane`](packages/cloud-dataplane/README.md) | Postgres stores, R2/S3 blob storage, and database migrations |
| [`@byok-sdk/market-data`](packages/market-data/README.md) | Device-local read-only market data tools and finance snapshots |
| [`@byok-sdk/bot-collaboration`](packages/bot-collaboration/README.md) | K8 Bot threads, follow-ups, routines, and watch coordination |
| [`@byok-sdk/watch-worker`](packages/watch-worker/README.md) | Scheduled numeric watches and a hit inbox in the user's Cloudflare account |
| [`@byok-sdk/keys`](packages/keys/README.md) | Device-local provider profiles and credential custody |
| [`@byok-sdk/core`](packages/core/README.md) | Tenant and device types, store interfaces, and shared primitives |
| [`@byok-sdk/protocol`](packages/protocol/README.md) | Wire schemas, codecs, and version negotiation |

See the retirement notes for [`byok-sdk`](docs/releases/v0.21.0.md#packages-no-longer-published), [`@byok-sdk/cloud-do`](docs/releases/host-upgrade-0.43.0.md#cloud-do-archived), and [`@byok-sdk/implementation-identity`](docs/releases/v0.25.0-stable.md).

## Deployment compositions

| Use case | Composition |
| --- | --- |
| Self-hosted or embedded desktop | Embed `@byok-sdk/server` and use `@byok-sdk/client` on the device. In an embedded desktop app (Topology L), both run on the device. Use SQLite for durable state and authenticated HTTP long polling for device traffic. [Desktop reference app](examples/desktop-bot-app/README.md) |
| Hosted multi-tenant (Topology H) | On a Node.js VPS, pair `@byok-sdk/cloud` with `@byok-sdk/cloud-dataplane` for Postgres and R2. On Cloudflare Workers, use `@byok-sdk/cloud-dataplane/runtime` with Hyperdrive and query caching disabled. The Host owns authentication and operations. [Deployment guide](packages/cloud-dataplane/README.md#deployment-compositions) |
| Bot orchestration (K8) | An executor can use `continue_thread` within its thread. Use explicit forwarding or topic boards to collaborate across Bots. A Topology L Host can also receive watch hits from the user's Cloudflare Worker. [Bot collaboration](packages/bot-collaboration/README.md) |
| Device-local credential custody | Use `@byok-sdk/keys` in a local launcher or connector process to manage provider profiles and resolve secrets from device storage. [Keys guide](packages/keys/README.md) |

## Supported runtimes

With no `runtimeAllowlist`, the daemon enables Claude Code, Codex, Antigravity, and Pi, in that order of preference for automatic selection. To enable an opt-in runtime, include it in `runtimeAllowlist` alongside any default runtimes you want to keep.

| Runtime | ID | Default minimum version | Selection |
| --- | --- | --- | --- |
| Claude Code | `claude` | `2.1.336` | Default |
| Codex | `codex` | `0.175.0` | Default |
| Antigravity CLI | `agy` | `1.5.25` | Default |
| Pi | `pi` | `1.9.1` (bundled pin) | Default |
| Grok | `grok` | `1.0.112` | Opt-in |
| OpenCode | `opencode` | `1.19.5` for 1.x, `2.0.26` for 2.x (CI uses `2.3.0` for 2.x) | Opt-in |
| DSH | `dsh` | `0.2.2-rc.1` | Opt-in |
| Cursor CLI | `cursor` | Host-defined, with no SDK default | Opt-in |

In 0.51.0, `daemon.accounts` lets a Host manage multiple Claude Code or Codex logins on the same device. Each managed login has an isolated runtime home, and the runtime handles token storage. The Host can target a specific account on a compatible daemon. See the [runtime accounts upgrade notes](docs/releases/host-upgrade-0.51.0.md#runtime-accounts-2885).

To embed your own runtime, implement the `RuntimeAdapter` interface and pass the adapter to the daemon. See the [runtime contract](docs/runtime-contract.md) and [adapter capabilities](docs/adapter-capabilities.md).

## Security and Agent homes

- **Canonical Agent homes.** The Host supplies an absolute `hostStorageRoot` and an `AgentRef`. The SDK derives `<hostStorageRoot>/agents/<agentId>`, uses it as the task working directory, and enforces a single writer. [Host local storage layout](docs/host-local-storage-layout.md)
- **Credential isolation.** The daemon keeps device pairing credentials in OS credential storage. Coding runtime logins stay with the runtime, and optional provider secrets managed by `@byok-sdk/keys` stay on the device. [Security model](docs/security.md)
- **Sealed payloads v1.** When enabled, sealing encrypts the selected task input and/or output categories end to end. Routing metadata, drafts, egress, and memory records are outside those categories. [Sealed payload protocol](docs/protocol.md#25-sealed-payload-v1-654-gated-addition)
- **Minimal guardrails.** The SDK enforces dispatch and Agent-home boundaries. Unattended sessions can run with broad local permissions. The selected runtime and Host configuration determine sandboxing and tool permissions. [Minimal guardrails](docs/architecture/adr-2026-10-07-minimal-guardrails.md)

## Examples and documentation

| Example | What it demonstrates |
| --- | --- |
| [Basic](examples/basic/README.md) | Pair a device, dispatch a task, and watch the result in a browser |
| [Desktop Bot app](examples/desktop-bot-app/README.md) | Embed a local BYOK Host in a desktop shell |
| [Host execution core](examples/host-execution-core/README.md) | Compose K4 Host execution with SQLite and a real daemon |
| [Hosted Bot collaboration](examples/hosted-bot-collaboration/README.md) | Run the hosted K8 reference on Node.js and Postgres |
| [Hosted Bot collaboration on Workers](examples/hosted-bot-collaboration-worker/README.md) | Run the Worker composition locally with Wrangler |
| [External Bot MCP](examples/byok-mcp-server/README.md) | Compose Host-side authorization and task, routine, and memory tools |
| [Codex interaction Host](examples/codex-interaction-host/README.md) | Exercise native interactions with an offline app-server fixture |
| [Packaging](examples/packaging/README.md) | Bundle a daemon and verify the external Pi sidecar boundary |
| [Service upgrade](examples/service-upgrade/README.md) | Install, upgrade, and roll back a background daemon |
| [Salesko connector broker](examples/salesko-connector-broker/README.md) | Compose an SDK toolset with a separate local credential broker |

- [Device setup](docs/device-setup.md) and [diagnostics integration](docs/agent-diagnostics-integration.md)
- [Hosted Host contract](docs/hosted-host-contract.md) and [Host execution core](docs/host-execution-core.md)
- [SDK specification](docs/spec.md), [wire protocol](docs/protocol.md), and [runtime contract](docs/runtime-contract.md)

## Release status

**0.55.0 is a release candidate.** Wire v9, local core SDK store formats, and desktop `HostStore` Schema 19 stay unchanged from 0.54.0 (hosted Postgres adds forward-only migration `0044_saas_host_store.sql` for `PostgresSaasHostStore` with no schema reset, `#3273`). The desktop reference Host and native shell move together to Bridge 33 (Stage A Feishu/DingTalk/WeCom enterprise robot Owner push routing, address-based custom MCP connections, read-only remote thread provider discovery, and desktop-only report sharing), retire the one-shot `permissions.json` v2 reader (`#3135`), add `BYOK_PROFILE` local data profiles (`#3262`), and upgrade the pinned NSH runtime to `v0.10.0` (`138a434`) and the Rust UI stack (`nsh-design` `0.5.0`, `fin-ui` `0.9.0`, `nsh-gen-ui` `0.6.0`, `@aimpact-inc/gen-ui-host` `0.5.0`). `@byok-sdk/client` adds `McpRemoteOAuth.probe` / `connectMcpHttp` and vendors OAR `0.154.0`; `@byok-sdk/bot-collaboration` adds `threadProviders(botId)` and whole-turn dated dream packing.

[Release notes](docs/releases/v0.55.0.md) · [Host upgrade checklist](docs/releases/host-upgrade-0.55.0.md) · [Changelog](CHANGELOG.md) · [Release archive](docs/releases/README.md)

## Development and issues

Use Node.js **24.22.3 or newer** and Bun **1.4.5**.

```sh
bun install --frozen-lockfile
bun run build
bun run typecheck
bun run test
bun run check:api-surface
bun run check:version-authority
bun run check:release-graph
```

To include dataplane integration tests, start the [Docker test services](docker-compose.test.yml) first with `docker compose -f docker-compose.test.yml up -d --wait`. The dataplane suites skip when the required services are unavailable.

For integration bugs or requests, use the [downstream integration issue template](https://github.com/aimpact-inc/byok-sdk/issues/new?template=downstream-integration.yml).

## Entry dependencies

[`api-surface/entries.json`](api-surface/entries.json) records policies and workspace static closure budgets for published exports, bins, and private imports. `bun run check:api-surface` verifies the built entries and this generated table.

<details>
<summary>Generated entry dependency table & closure budgets (api-surface/entries.json)</summary>

<!-- BEGIN generated: api-surface/entries.json -->

Workspace static closure budgets exclude third-party bytes, sourcemaps and literal lazy imports.
Budgets use normalized bytes: private top-level binding decimal suffixes cost one byte; all other source bytes are preserved. The check also reports raw bytes.
Third-party dependencies and code-generation evidence follow static dependency edges; these are build facts, not a CSP sandbox guarantee.

| Import / command | Purpose | Third-party dependencies | Zod | Normalized budget |
| --- | --- | --- | --- | ---: |
| `@byok-sdk/bot-collaboration` | K8 local Host: BotCollaboration, persona projection, compaction veto, team snapshot | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 3887966 B |
| `@byok-sdk/bot-collaboration/host-kit` | K8 modules a Host adapter composes; Worker-loadable, no @byok-sdk/client | `@cfworker/json-schema`, `zod` | allowed | 778992 B |
| `@byok-sdk/bot-collaboration/package.json` | Package metadata | — | forbidden | 2229 B |
| `@byok-sdk/bot-collaboration/rules` | K8 pure rules; Worker-safe, no node:sqlite | `@cfworker/json-schema`, `zod` | allowed | 405905 B |
| `@byok-sdk/bot-collaboration/testing` | K8 shared vectors and L test Host | `@cfworker/json-schema`, `@hono/node-server`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `hono`, `pkce-challenge`, `zod` | allowed | 4378774 B |
| `@byok-sdk/client` | Local daemon composition | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 3342646 B |
| `@byok-sdk/client/adapters` | Runtime adapters; private hosts load lazily | — | forbidden | 932033 B |
| `@byok-sdk/client/agent-memory` | Embedded Agent memory service | — | forbidden | 96025 B |
| `@byok-sdk/client/assertion-client` | Task/device assertions; core includes protected Zod probes | `zod` | allowed | 142380 B |
| `@byok-sdk/client/host-layout` | Pure Host directory layout for shells and installers; no client daemon or runtime SDKs | — | forbidden | 4589 B |
| `@byok-sdk/client/mcp-server` | Tools-only MCP server | — | forbidden | 14999 B |
| `@byok-sdk/client/mcp-server/http` | Tools-only MCP Streamable HTTP framing | — | forbidden | 31861 B |
| `@byok-sdk/client/package.json` | Package metadata | — | forbidden | 6160 B |
| `@byok-sdk/client/packaging` | Single-file Host build: esbuild packaging plugin and SDK asset copy | — | forbidden | 38528 B |
| `@byok-sdk/client/testing` | Runtime adapter and device credential test doubles and runtime-environment source setters | — | forbidden | 869656 B |
| `@byok-sdk/client#byok-acp-runtime` | Private ACP runtime stack (Grok, agy, OpenCode, Cursor) | `@agentclientprotocol/sdk`, `zod` | allowed | 243320 B |
| `@byok-sdk/client#byok-mcp-hub-runtime` | Private MCP hub runtime for SDK helper dispatch | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 79338 B |
| `@byok-sdk/client#byok-mcp-server` | Private subpath sharing the tools-only MCP server core across root and gateway entries | — | forbidden | 14999 B |
| `@byok-sdk/client#byok-mcp-server-http` | Private subpath sharing the MCP Streamable HTTP framing with the loopback gateway | — | forbidden | 31861 B |
| `@byok-sdk/client#byok-oar-readers` | Private on-demand OAR runtime readers | — | forbidden | 94951 B |
| `@byok-sdk/client#byok-pi-runtime-host` | Private Pi runtime host | `@cfworker/json-schema`, `@earendil-works/chord`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, `@earendil-works/pi-mcp`, `@earendil-works/pi-schema`, `@earendil-works/pi-telemetry`, `@earendil-works/pi-tui`, `@isaacs/nonrecursive-glob-match`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `balanced-match`, `brace-expansion`, `chalk`, `cross-spawn`, `diff`, `eventsource`, `eventsource-parser`, `get-east-asian-width`, `graceful-fs`, `highlight.js`, `hosted-git-info`, `ignore`, `isexe`, `lovely-mermaid`, `lru-cache`, `marked`, `marked-cjk-friendly`, `minimatch`, `openai`, `p-limit`, `partial-json`, `path-key`, `pi-web-access`, `pkce-challenge`, `proper-lockfile`, `retry`, `semver`, `shebang-command`, `shebang-regex`, `signal-exit`, `typebox`, `undici`, `which`, `yaml`, `yocto-queue`, `zod` | allowed | 701941 B |
| `@byok-sdk/client#byok-pi-todo-runtime` | Private pure todo runtime | — | forbidden | 409847 B |
| `@byok-sdk/client#byok-runtime-detection` | Private runtime detection state shared by every client entry | — | forbidden | 26625 B |
| `@byok-sdk/client#byok-runtime-environment` | Private runtime environment caches and error identity shared by every client entry | — | forbidden | 22047 B |
| `@byok-sdk/cloud` | Cloud coordination and HTTP handlers | `@cfworker/json-schema`, `hono`, `zod` | allowed | 669030 B |
| `@byok-sdk/cloud-dataplane` | Postgres stores and Node operations | `@cfworker/json-schema`, `@nodable/entities`, `anynum`, `aws4fetch`, `fast-xml-builder`, `fast-xml-parser`, `hono`, `is-unsafe`, `path-expression-matcher`, `pg`, `pg-connection-string`, `pg-int8`, `pg-native`, `pg-pool`, `pg-protocol`, `pg-types`, `postgres-array`, `postgres-bytea`, `postgres-date`, `postgres-interval`, `strnum`, `xml-naming`, `xtend`, `zod` | allowed | 929432 B |
| `@byok-sdk/cloud-dataplane/package.json` | Package metadata | — | forbidden | 1985 B |
| `@byok-sdk/cloud-dataplane/runtime` | Worker online stores; pg requires nodejs_compat | `@cfworker/json-schema`, `@nodable/entities`, `anynum`, `aws4fetch`, `fast-xml-builder`, `fast-xml-parser`, `hono`, `is-unsafe`, `path-expression-matcher`, `pg`, `pg-connection-string`, `pg-int8`, `pg-native`, `pg-pool`, `pg-protocol`, `pg-types`, `postgres-array`, `postgres-bytea`, `postgres-date`, `postgres-interval`, `strnum`, `xml-naming`, `xtend`, `zod` | allowed | 895277 B |
| `@byok-sdk/cloud/experimental/saas-host` | Experimental single-process Topology H SaaS Host test harness (read-only) | `@cfworker/json-schema`, `zod` | allowed | 357652 B |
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
| `@byok-sdk/protocol` | Wire schemas and codecs; codegen negative control | `@cfworker/json-schema`, `zod` | allowed | 188402 B |
| `@byok-sdk/protocol/agent-memory` | Agent memory Host contract; schema-free | — | forbidden | 1560 B |
| `@byok-sdk/protocol/constants` | Schema-free protocol values | — | forbidden | 11118 B |
| `@byok-sdk/protocol/extension-preview` | Host-neutral capability declaration and dry-run preview; schema-free | — | forbidden | 4499 B |
| `@byok-sdk/protocol/package.json` | Package metadata | — | forbidden | 2229 B |
| `@byok-sdk/protocol/report-layout` | Report layout layer (dynamic_report.v2): spec, limits, validator, element-id patches, retry, envelope | `zod` | allowed | 25776 B |
| `@byok-sdk/protocol/report-layout/testing` | Test-only golden fixtures for dynamic_report.v2 (report-layout); never imported by runtime code | — | forbidden | 17746 B |
| `@byok-sdk/protocol/watch` | Watch catalog and ingress channels, numeric conditions, schedule, usage and watch-inbox.v1 contract | — | forbidden | 39724 B |
| `@byok-sdk/server` | Resident Node server | `@cfworker/json-schema`, `@hono/node-server`, `hono`, `zod` | allowed | 878579 B |
| `@byok-sdk/server/execution-core` | Host execution core: FIFO, ledger, routines, memory restore | `@cfworker/json-schema`, `zod` | allowed | 429451 B |
| `@byok-sdk/server/execution-core/canonical` | Worker-safe canonical JSON hash | — | forbidden | 632 B |
| `@byok-sdk/server/package.json` | Package metadata | — | forbidden | 2138 B |
| `@byok-sdk/server#byok-embedded-blob-storage` | Private embedded blob store composition | `@cfworker/json-schema`, `zod` | allowed | 317496 B |
| `@byok-sdk/watch-worker` | Watch Worker template for workerd: createWatchWorker, WatchHub, pull channels and signed vendor ingress | — | forbidden | 101140 B |
| `@byok-sdk/watch-worker/custody` | Watch Worker admin-route operations for the custody role process | — | forbidden | 44867 B |
| `@byok-sdk/watch-worker/inbox` | Host outbound watch-inbox.v1 reader | — | forbidden | 48714 B |
| `@byok-sdk/watch-worker/package.json` | Package metadata | — | forbidden | 1776 B |
| `bin:byok-agent` | Device daemon CLI | `@cfworker/json-schema`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 3276766 B |
| `bin:byok-agent-memory-mcp` | Agent memory MCP helper | — | forbidden | 49485 B |
| `bin:byok-agent-message-mcp` | Agent message MCP helper | — | forbidden | 49489 B |
| `bin:byok-agent-result-mcp` | Task-bound structured outcome MCP helper | — | forbidden | 49485 B |
| `bin:byok-mcp-hub` | Task-bound MCP discovery and dispatch helper | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod` | allowed | 79686 B |
| `bin:byok-pi-durable` | Pi durable launcher; host loads lazily | — | forbidden | 446 B |
| `bin:byok-pi-prepared` | Pi prepared launcher; host loads lazily | — | forbidden | 517 B |
| `bin:byok-pi-provider-launcher` | Provider credential custody launcher | `zod` | allowed | 243265 B |
| `bin:byok-pi-rpc` | Pi RPC launcher; host loads lazily | — | forbidden | 495 B |

<!-- END generated: api-surface/entries.json -->

</details>
