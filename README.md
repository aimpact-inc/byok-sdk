# BYOK SDK

Connect your app to coding agents already authenticated on your users' devices.

English | [简体中文](README.zh-CN.md)

`v0.57.1` · `Wire v9` · `Node.js >= 24.22.3` · [Apache License 2.0](LICENSE)

## Overview

BYOK SDK lets your Host app pair a device, send work to a local coding agent, and track progress and results. The `byok-agent` daemon runs tasks through the user's existing runtime login. Your app owns the UI and user authorization. The SDK provides device enrollment, authenticated dispatch, and execution events.

```text
Host app ⇄ Server / Cloud kernel ⇄ Local device daemon (byok-agent)
                                         ⇅
                       Claude Code / Codex / Antigravity / Pi
```

## Quick start

Existing Hosts should first read the [upgrade checklist](docs/releases/host-upgrade-0.57.0.md).

Install the packages for your deployment. To try pairing and dispatch end to end, start with the [basic example](examples/basic/README.md).

<!-- BEGIN install-matrix -->

### Self-hosted

Use it for a self-hosted deployment: `server` is the
Hono/HTTP façade over the shared `cloud` kernel, `client` is the local
daemon, and `keys` keeps provider credentials on the device.

```sh
npm install @byok-sdk/client@0.57.1 @byok-sdk/server@0.57.1 @byok-sdk/keys@0.57.1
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
npm install @byok-sdk/cloud@0.57.1 @byok-sdk/cloud-dataplane@0.57.1
```

Also installed: `@byok-sdk/core`, `@byok-sdk/protocol`.

<!-- END install-matrix -->

Install add-ons as needed. `keys` is already part of the self-hosted install set.

```sh
npm install @byok-sdk/bot-collaboration@0.57.1
npm install @byok-sdk/watch-worker@0.57.1
npm install @byok-sdk/keys@0.57.1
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

All ten public packages in this release use **0.57.1**.

| Package | Role |
| --- | --- |
| [`@byok-sdk/client`](packages/client/README.md) | Device daemon, `byok-agent` CLI, and runtime adapters |
| [`@byok-sdk/server`](packages/server/README.md) | Self-hosted Hono façade and Host execution APIs |
| [`@byok-sdk/cloud`](packages/cloud/README.md) | Hosted device HTTP handlers, shared coordination kernel, and timeline folds |
| [`@byok-sdk/cloud-dataplane`](packages/cloud-dataplane/README.md) | Postgres stores, R2/S3 blob storage, and database migrations |
| [`@byok-sdk/market-data`](packages/market-data/README.md) | Device-local read-only market data tools and finance snapshots |
| [`@byok-sdk/bot-collaboration`](packages/bot-collaboration/README.md) | Multi-Bot collaboration (K8) threads, follow-ups, routines, and watch coordination |
| [`@byok-sdk/watch-worker`](packages/watch-worker/README.md) | Scheduled numeric watches and a hit inbox in the user's Cloudflare account |
| [`@byok-sdk/keys`](packages/keys/README.md) | Device-local provider profiles and credential custody |
| [`@byok-sdk/core`](packages/core/README.md) | Tenant and device types, store interfaces, and shared primitives |
| [`@byok-sdk/protocol`](packages/protocol/README.md) | Wire schemas, codecs, and version negotiation |

See the retirement notes for [`byok-sdk`](docs/releases/v0.21.0.md#packages-no-longer-published), [`@byok-sdk/cloud-do`](docs/releases/host-upgrade-0.43.0.md#cloud-do-archived), and [`@byok-sdk/implementation-identity`](docs/releases/v0.25.0-stable.md).

## Deployment compositions

| Use case | Composition |
| --- | --- |
| Local or embedded desktop (Topology L) | Embed `@byok-sdk/server` and run `@byok-sdk/client` on the device, or pair a self-hosted Node.js server with remote devices. Use SQLite for durable state and authenticated HTTP long polling for device traffic. [Desktop reference app](examples/desktop-bot-app/README.md) |
| Hosted multi-tenant (Topology H) | On a Node.js VPS, pair `@byok-sdk/cloud` with `@byok-sdk/cloud-dataplane` for Postgres and R2. On Cloudflare Workers, use `@byok-sdk/cloud-dataplane/runtime` with Hyperdrive and query caching disabled. The Host owns authentication and operations. [Deployment guide](packages/cloud-dataplane/README.md#deployment-compositions) |
| Multi-Bot collaboration (K8) | An executor can use `continue_thread` within its thread. Use explicit forwarding or topic boards to collaborate across Bots. A local desktop (Topology L) Host can also receive watch hits from the user's Cloudflare Worker. [Bot collaboration](packages/bot-collaboration/README.md) |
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
- **Minimal guardrails.** The SDK enforces dispatch and Agent-home boundaries. Unattended sessions can run with broad local permissions. The selected runtime and Host configuration determine sandboxing and tool permissions. [Minimal guardrails](docs/adr/ADR-0037-minimal-guardrails.md)

## Examples and documentation

| Example | What it demonstrates |
| --- | --- |
| [Basic](examples/basic/README.md) | Pair a device, dispatch a task, and watch the result in a browser |
| [Desktop Bot app](examples/desktop-bot-app/README.md) | Embed a local BYOK Host in a desktop shell |
| [Host execution core](examples/host-execution-core/README.md) | Compose the Host execution core with SQLite and a real daemon |
| [Hosted Bot collaboration](examples/hosted-bot-collaboration/README.md) | Run the hosted multi-Bot collaboration (K8) reference on Node.js and Postgres |
| [Hosted Bot collaboration on Workers](examples/hosted-bot-collaboration-worker/README.md) | Run the Worker composition locally with Wrangler |
| [External Bot MCP](examples/byok-mcp-server/README.md) | Compose Host-side authorization and task, routine, and memory tools |
| [Codex interaction Host](examples/codex-interaction-host/README.md) | Exercise native interactions with an offline app-server fixture |
| [Packaging](examples/packaging/README.md) | Bundle a daemon and verify the external Pi sidecar boundary |
| [Service upgrade](examples/service-upgrade/README.md) | Install, upgrade, and roll back a background daemon |

- [Device setup](docs/device-setup.md) and [diagnostics integration](docs/agent-diagnostics-integration.md)
- [Hosted Host contract](docs/hosted-host-contract.md) and [Host execution core](docs/host-execution-core.md)
- [SDK specification](docs/spec.md), [wire protocol](docs/protocol.md), and [runtime contract](docs/runtime-contract.md)

## Release status

**0.57.1 is in preparation** (2026-12-23, UTC) on `release/0.57` as a PATCH for all ten public packages. When a question expires in `@byok-sdk/bot-collaboration`, the Turn that continues with its default keeps the root, the budget and the authority of the Turn that asked. Public API, wire v9 and every store format stay unchanged from 0.57.0. [0.57.1 candidate notes](docs/releases/v0.57.1.md)

**0.57.0 was published on 2026-12-21** across all ten `@byok-sdk/*` packages. Wire v9 and all core local SQLite and hosted Postgres store schemas stay unchanged from 0.56.0. `@byok-sdk/protocol` replaces `hydrogen` with `helium` (`xhigh`) (`#3380`); `@byok-sdk/bot-collaboration` publishes `./personal-host` (`#3332`), adds post-report compaction and `schemas` archival (`#3359`, `#3369`), and splits `./testing/host` (`#3381`); `@byok-sdk/client` adds per-runtime adapter subpaths, `0600` file device credential custody (`#3332`), loopback MCP gateway reuse (`#3374`), and OAR `0.155.2`; Desktop moves to **HostStore Schema 20** (`Start fresh`, `#3361`) and **Bridge 35**.

- **Compatibility & release channels:** Wire v9 (verified by 562 envelope and 46 HTTP golden vectors) and core local store schemas have remained compatible across `v0.49.0–v0.57.0`. The `latest` dist-tag carries aligned SDK train releases, while high-frequency downstream integration builds publish under prerelease dist-tags (`next`).

[Release notes](docs/releases/v0.57.0.md) · [Host upgrade checklist](docs/releases/host-upgrade-0.57.0.md) · [Changelog](CHANGELOG.md) · [Release archive](docs/releases/README.md)

## Development and issues

Use Node.js **24.22.3 or newer** and Bun **1.5.0**.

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

[`api-surface/entries.json`](api-surface/entries.json) records third-party dependency policies and workspace static closure budgets for published exports, bins, and private imports. See [`docs/api-surface.md`](docs/api-surface.md) for the generated entry dependency table and policy details verified by `bun run check:api-surface`.
