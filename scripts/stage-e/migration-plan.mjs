/**
 * Declarative overlay table for the Stage E (#3526) idempotent package migration.
 *
 * Complements the three checked-in architecture/API authorities:
 *   - `scripts/architecture/package-homes.mjs`
 *   - `scripts/architecture/byok-rust-architecture.toml`
 *   - `scripts/api-surface/public-name-map.tsv`
 *
 * Every path in this file is repository-relative POSIX (`a/b/c`).
 * `scripts/stage-e/migrate.mjs` validates that zero files under dissolved packages
 * remain unmapped and zero two sources collide on a destination path.
 */

export const OLD_PACKAGES = Object.freeze([
  'core',
  'protocol',
  'keys',
  'client',
  'cloud',
  'cloud-dataplane',
  'server',
]);

export const TARGET_PACKAGES = Object.freeze([
  'kernel',
  'wire',
  'platform',
  'runtime',
  'store',
  'worker',
  'device',
  'host',
  'bot-collaboration',
  'cli',
]);

export const KEPT_PRODUCT_PACKAGES = Object.freeze([
  'market-data',
  'watch-worker',
]);

export const PRIVATE_PACKAGES = Object.freeze([
  'conformance',
  'testkit',
]);

export const DISSOLVED_PACKAGE_CONFIG_FILES = Object.freeze(new Set([
  'package.json',
  'tsconfig.json',
  'tsconfig.build.json',
  'tsup.config.ts',
  'vitest.config.ts',
  'LICENSE',
  'README.md',
]));

/**
 * TypeScript-only allowed directions layered on top of `byok-rust-architecture.toml`
 * (mirrors `scripts/architecture/package-directions.mjs`).
 */
export const typescriptDirections = Object.freeze([
  Object.freeze({
    from: 'cli',
    to: 'worker',
    reason: 'The drivers run in the process of the daemon, so the executable creates them. In Rust they are a program of their own.',
  }),
  Object.freeze({
    from: 'cli',
    to: 'runtime',
    reason: 'The executable hands these drivers to the device as implementations of the runtime contract.',
  }),
  Object.freeze({
    from: 'cli',
    to: 'wire',
    reason: 'The commands show what the device returns, and that names types of the wire.',
  }),
  Object.freeze({
    from: 'wire',
    to: 'kernel',
    symbols: Object.freeze(['TenantId', 'isTenantId', 'ByokCoreError', 'CoreErrorCode']),
    reason: 'The tenant and the base error have one definition for every package.',
  }),
]);

/**
 * Exact disambiguation for every destination path collision when merging the 7
 * dissolved packages into the 10 aligned packages.
 *
 * Includes the 4 production `src/` filename collisions (`dream.ts`, `input-images.ts`,
 * `store-compatibility.ts`, `stores.ts`) plus test filename collisions where two
 * dissolved packages route a same-named test file into the same target package.
 */
export const collisionRenames = Object.freeze({
  // 4 production `src/` path collisions + `server/src/index.ts` -> `host/src/server.ts` (Node entry)
  'packages/protocol/src/dream.ts': 'packages/bot-collaboration/src/dream-wire.ts',
  'packages/server/src/index.ts': 'packages/host/src/server.ts',
  'packages/server/src/input-images.ts': 'packages/host/src/embedded-input-images.ts',
  'packages/server/src/store-compatibility.ts': 'packages/store/src/sqlite/store-compatibility.ts',
  'packages/server/src/stores.ts': 'packages/store/src/sqlite/facade-stores.ts',
  // Test filename collisions across merged packages
  'packages/protocol/src/__tests__/sealed-payload.test.ts': 'packages/wire/src/__tests__/protocol-sealed-payload.test.ts',
  'packages/server/src/__tests__/blob.test.ts': 'packages/store/src/__tests__/server-blob.test.ts',
  'packages/server/src/__tests__/issues-112-120-security-reliability.test.ts': 'packages/host/src/__tests__/server-issues-112-120-security-reliability.test.ts',
  'packages/cloud/src/__tests__/constraints.test.ts': 'packages/host/src/__tests__/cloud-constraints.test.ts',
  'packages/cloud-dataplane/src/__tests__/constraints.test.ts': 'packages/store/src/__tests__/postgres-constraints.test.ts',
  'packages/core/src/__tests__/constraints.test.ts': 'packages/wire/src/__tests__/core-constraints.test.ts',
});

/**
 * Explicit relocations for `home: 'product'` source files leaving the dissolved SDK
 * packages (and `bot-collaboration/src/personal-host.ts`) into `examples/desktop-bot-app/src/`,
 * plus `model-discovery.ts` (which has zero desktop callers and maps to `device`/`runtime`).
 */
export const productRelocations = Object.freeze({
  'packages/protocol/src/report-layout.ts': 'examples/desktop-bot-app/src/reports/layout/report-layout.ts',
  'packages/protocol/src/report-layout-surface.ts': 'examples/desktop-bot-app/src/reports/layout/report-layout-surface.ts',
  'packages/protocol/src/report-layout-testing.ts': 'examples/desktop-bot-app/src/reports/layout/testing.ts',
  'packages/protocol/src/model-profiles.ts': 'examples/desktop-bot-app/src/host/keys/model-profiles.ts',
  'packages/keys/src/model-route.ts': 'examples/desktop-bot-app/src/keys/model-route.ts',
  'packages/keys/src/provider-catalog.ts': 'examples/desktop-bot-app/src/keys/provider-catalog.ts',
  'packages/keys/src/pi-model-catalog.ts': 'examples/desktop-bot-app/src/keys/pi-model-catalog.ts',
  'packages/keys/src/pi-model-catalog.generated.ts': 'examples/desktop-bot-app/src/keys/pi-model-catalog.generated.ts',
  'packages/keys/src/pi-runtime-defaults.generated.ts': 'examples/desktop-bot-app/src/keys/pi-runtime-defaults.generated.ts',
  'packages/keys/src/pi-catalog.ts': 'examples/desktop-bot-app/src/keys/pi-catalog.ts',
  'packages/keys/src/model-discovery.ts': 'packages/device/src/model-discovery.ts',
  'packages/bot-collaboration/src/personal-host.ts': 'examples/desktop-bot-app/src/host/personal-host.ts',
  // Product-relocated unit tests & golden schemas
  'packages/protocol/src/__tests__/report-layout.test.ts': 'examples/desktop-bot-app/src/reports/layout/report-layout.test.ts',
  'packages/protocol/src/__tests__/report-layout-json-schema.test.ts': 'examples/desktop-bot-app/src/reports/layout/report-layout-json-schema.test.ts',
  'packages/protocol/src/__tests__/report-layout-testing-boundary.test.ts': 'examples/desktop-bot-app/src/reports/layout/testing-boundary.test.ts',
  'packages/protocol/src/__tests__/model-profiles.test.ts': 'examples/desktop-bot-app/src/host/keys/model-profiles.test.ts',
  'packages/protocol/src/__tests__/golden/report-layout.schema.json': 'examples/desktop-bot-app/src/reports/layout/golden/report-layout.schema.json',
  'packages/protocol/src/__tests__/golden/report-patch.schema.json': 'examples/desktop-bot-app/src/reports/layout/golden/report-patch.schema.json',
  'packages/keys/src/model-route.test.ts': 'examples/desktop-bot-app/src/keys/model-route.test.ts',
  'packages/keys/src/model-route.constraints.test.ts': 'examples/desktop-bot-app/src/keys/model-route.constraints.test.ts',
  'packages/keys/src/model-route.fixtures.test.ts': 'examples/desktop-bot-app/src/keys/model-route.fixtures.test.ts',
  'packages/keys/src/model-discovery.test.ts': 'packages/device/src/model-discovery.test.ts',
  'packages/keys/src/pi-model-catalog.test.ts': 'examples/desktop-bot-app/src/keys/pi-model-catalog.test.ts',
  'packages/keys/src/provider-catalog.test.ts': 'examples/desktop-bot-app/src/keys/provider-catalog.test.ts',
  'packages/client/src/__tests__/pi-model-catalog-pinned.test.ts': 'examples/desktop-bot-app/src/keys/pi-model-catalog-pinned.test.ts',
  'packages/client/src/__tests__/pi-runtime-defaults-pinned.test.ts': 'examples/desktop-bot-app/src/keys/pi-runtime-defaults-pinned.test.ts',
});

/**
 * Exact moves for all non-`src/` package asset directories/files, unmapped `src/` data/fixture
 * files, and the ADR-0013 desktop plugin folder move.
 *
 * Entries ending with `/` match any file under that directory prefix (longest prefix wins);
 * other entries match exact repository-relative file paths.
 */
export const assetMoves = Object.freeze({
  // 1. Platform assets (`agent-memory-fs` Rust helper + helper build/smoke scripts)
  'packages/client/native/agent-memory-fs/': 'packages/platform/native/agent-memory-fs/',
  'packages/client/scripts/agent-memory-helper-source.mjs': 'packages/platform/scripts/agent-memory-helper-source.mjs',
  'packages/client/scripts/build-agent-memory-helper.mjs': 'packages/platform/scripts/build-agent-memory-helper.mjs',
  'packages/client/scripts/check-agent-memory-helper-build.mjs': 'packages/platform/scripts/check-agent-memory-helper-build.mjs',
  'packages/client/scripts/agent-memory-runtime-smoke.mjs': 'packages/platform/scripts/agent-memory-runtime-smoke.mjs',
  'packages/client/scripts/agent-memory-windows-junction-smoke.mjs': 'packages/platform/scripts/agent-memory-windows-junction-smoke.mjs',
  'packages/client/scripts/packed-agent-memory-helper-smoke.mjs': 'packages/platform/scripts/packed-agent-memory-helper-smoke.mjs',

  // 2. Worker assets (vendored Pi/todo code, build scripts, Pi asset JSON manifests, sdk-distribution-bins.json)
  'packages/client/vendor/': 'packages/worker/vendor/',
  'packages/client/tsup.todo.config.ts': 'packages/worker/tsup.todo.config.ts',
  'packages/client/tsconfig.vendor.json': 'packages/worker/tsconfig.vendor.json',
  'packages/client/scripts/build-todo-assets.mjs': 'packages/worker/scripts/build-todo-assets.mjs',
  'packages/client/scripts/build-pi-export-assets.mjs': 'packages/worker/scripts/build-pi-export-assets.mjs',
  'packages/client/scripts/build-pi-jiti-seed.mjs': 'packages/worker/scripts/build-pi-jiti-seed.mjs',
  'packages/client/scripts/check-adapters-entry.mjs': 'packages/worker/scripts/check-adapters-entry.mjs',
  'packages/client/scripts/adapter-task-smoke.mjs': 'packages/worker/scripts/adapter-task-smoke.mjs',
  'packages/client/scripts/codex-app-server-real.mjs': 'packages/worker/scripts/codex-app-server-real.mjs',
  'packages/client/scripts/codex-reserved-mcp-loopback.mjs': 'packages/worker/scripts/codex-reserved-mcp-loopback.mjs',
  'packages/client/scripts/credential-audit-core.mjs': 'packages/worker/scripts/credential-audit-core.mjs',
  'packages/client/scripts/credential-audit-positive-control.mjs': 'packages/worker/scripts/credential-audit-positive-control.mjs',
  'packages/client/scripts/generate-pi-provider-env.mjs': 'packages/worker/scripts/generate-pi-provider-env.mjs',
  'packages/client/scripts/linux-credential-audit.mjs': 'packages/worker/scripts/linux-credential-audit.mjs',
  'packages/client/scripts/workspace-externals.ts': 'packages/worker/scripts/workspace-externals.ts',
  'packages/client/src/sdk-distribution-bins.json': 'packages/worker/src/sdk-distribution-bins.json',
  'packages/client/src/adapters/pi/official-pi-closure.json': 'packages/worker/src/adapters/pi/official-pi-closure.json',
  'packages/client/src/adapters/pi/pi-export-asset-layout.json': 'packages/worker/src/adapters/pi/pi-export-asset-layout.json',
  'packages/client/src/adapters/pi/pi-export-assets.source.json': 'packages/worker/src/adapters/pi/pi-export-assets.source.json',
  'packages/client/src/adapters/pi/todo-locale-layout.json': 'packages/worker/src/adapters/pi/todo-locale-layout.json',

  // 3. CLI assets (upgrade manifest + history + CLI/packaging smoke scripts)
  'packages/client/upgrade-manifest.json': 'packages/cli/upgrade-manifest.json',
  'packages/client/upgrade-history/': 'packages/cli/upgrade-history/',
  'packages/client/scripts/packed-cli-mcp-smoke.mjs': 'packages/cli/scripts/packed-cli-mcp-smoke.mjs',
  'packages/client/scripts/fixtures/packed-cli-mcp-codex.mjs': 'packages/cli/scripts/fixtures/packed-cli-mcp-codex.mjs',
  'packages/client/scripts/single-file-sdk-helper-smoke.mjs': 'packages/cli/scripts/single-file-sdk-helper-smoke.mjs',
  'packages/client/scripts/control-socket-check.mjs': 'packages/cli/scripts/control-socket-check.mjs',

  // 4. Device assets (daemon config schema, journal worker, IPC/memory scripts, setup error catalog)
  'packages/client/daemon-config.schema.json': 'packages/device/daemon-config.schema.json',
  'packages/client/scripts/journal-worker-source.ts': 'packages/device/scripts/journal-worker-source.ts',
  'packages/client/scripts/ipc-smoke.mjs': 'packages/device/scripts/ipc-smoke.mjs',
  'packages/client/scripts/check-agent-memory-entry.mjs': 'packages/device/scripts/check-agent-memory-entry.mjs',
  'packages/client/src/daemon/setup-error-catalog.json': 'packages/device/src/daemon/setup-error-catalog.json',

  // 5. Store assets (Postgres migration copy script, Workers dry-run smoke, dataplane fixtures)
  'packages/cloud-dataplane/scripts/': 'packages/store/scripts/',
  'packages/cloud-dataplane/worker-smoke/': 'packages/store/worker-smoke/',
  'packages/cloud-dataplane/src/__tests__/fixtures/': 'packages/store/src/__tests__/fixtures/',

  // 6. Wire assets (QuickJS & Rust HPKE interop suites, direct-channel spec, wire goldens & crypto fixtures)
  'packages/core/tests/nsh-quickjs/': 'packages/wire/tests/nsh-quickjs/',
  'packages/core/tests/rust-hpke-interop/': 'packages/wire/tests/rust-hpke-interop/',
  'packages/core/src/direct-channel/SPEC.md': 'packages/wire/src/direct-channel/SPEC.md',
  'packages/core/src/__tests__/fixtures/': 'packages/wire/src/__tests__/fixtures/',
  'packages/core/src/__tests__/golden/': 'packages/wire/src/__tests__/golden/',
  'packages/protocol/src/__tests__/golden/': 'packages/wire/src/__tests__/golden/',
  'packages/protocol/src/__tests__/golden/dream-instruction.vectors.json': 'packages/bot-collaboration/src/__tests__/golden/dream-instruction.vectors.json',
  'packages/protocol/src/__tests__/golden/handoff-pack.vectors.json': 'packages/bot-collaboration/src/__tests__/golden/handoff-pack.vectors.json',

  // 7. Keys fixtures routed to their owning packages/product
  'packages/keys/src/fixtures/model-route/': 'examples/desktop-bot-app/src/keys/fixtures/model-route/',
  'packages/keys/src/fixtures/file-secret-store.ts': 'packages/platform/src/fixtures/file-secret-store.ts',
  'packages/keys/src/fixtures/pi-model-config.ts': 'packages/runtime/src/fixtures/pi-model-config.ts',
  'packages/keys/src/fixtures/acl-evidence-budget.ts': 'packages/device/src/fixtures/acl-evidence-budget.ts',
  'packages/keys/src/fixtures/custody-child.ts': 'packages/device/src/fixtures/custody-child.ts',
  'packages/keys/src/fixtures/observe-provider-credentials.ts': 'packages/device/src/fixtures/observe-provider-credentials.ts',
  'packages/keys/src/fixtures/provider-store-recovery-ddl.sql': 'packages/device/src/fixtures/provider-store-recovery-ddl.sql',
  'packages/keys/src/fixtures/register-ts-hook.mjs': 'packages/device/src/fixtures/register-ts-hook.mjs',
  'packages/keys/src/fixtures/ts-resolve-hook.mjs': 'packages/device/src/fixtures/ts-resolve-hook.mjs',

  // 8. Client non-code test fixtures
  'packages/client/src/__tests__/fixtures/agent-content-read/': 'packages/device/src/__tests__/fixtures/agent-content-read/',
  'packages/client/src/__tests__/fixtures/claude-agent-events.golden.json': 'packages/worker/src/__tests__/fixtures/claude-agent-events.golden.json',
  'packages/client/src/__tests__/fixtures/grok-inspect-1.0.52.json': 'packages/worker/src/__tests__/fixtures/grok-inspect-1.0.52.json',
  'packages/client/src/__tests__/fixtures/grok-permission-stop-1.0.52.json': 'packages/worker/src/__tests__/fixtures/grok-permission-stop-1.0.52.json',
  'packages/client/src/__tests__/fixtures/host-config-only.json': 'packages/cli/src/__tests__/fixtures/host-config-only.json',
  'packages/client/src/__tests__/fixtures/native-sessions/': 'packages/worker/src/__tests__/fixtures/native-sessions/',
  'packages/client/src/__tests__/fixtures/pi-1.3-trajectory/': 'packages/worker/src/__tests__/fixtures/pi-1.3-trajectory/',
  'packages/client/src/__tests__/fixtures/reserved-mcp-wire-baseline.json': 'packages/device/src/__tests__/fixtures/reserved-mcp-wire-baseline.json',
  'packages/client/src/__tests__/runtime-contract/opencode-npm/README.md': 'packages/worker/src/__tests__/runtime-contract/opencode-npm/README.md',
  'packages/client/src/__tests__/runtime-contract/opencode-npm/verify.sh': 'packages/worker/src/__tests__/runtime-contract/opencode-npm/verify.sh',

  // 9. ADR-0013 desktop plugin folder move -> `@byok-sdk/device`
  'examples/desktop-bot-app/src/host/plugins/reader.ts': 'packages/device/src/plugins/reader.ts',
  'examples/desktop-bot-app/src/host/plugins/copy.ts': 'packages/device/src/plugins/copy.ts',
  'examples/desktop-bot-app/src/host/plugins/stage.ts': 'packages/device/src/plugins/stage.ts',
  'examples/desktop-bot-app/src/host/plugins/reader.test.ts': 'packages/device/src/plugins/reader.test.ts',
  'examples/desktop-bot-app/src/host/plugins/copy.test.ts': 'packages/device/src/plugins/copy.test.ts',
  'examples/desktop-bot-app/src/host/plugins/__fixtures__/': 'packages/device/src/plugins/__fixtures__/',
});

/**
 * Deterministic test routing overrides for multi-package integration tests and
 * test/fixture/support files without a single unambiguous relative SUT import.
 *
 * Values are target package names (`kernel`, `wire`, `platform`, `runtime`, `store`,
 * `worker`, `device`, `host`, `bot-collaboration`, `cli`, `conformance`, `testkit`).
 * Keys ending with `/` match a directory prefix (longest prefix wins); exact keys
 * override directory prefixes. All other `*.test.*` files are resolved automatically
 * by primary SUT relative import (via DAG-maximal home) and fail closed if unmapped.
 */
export const testOverrides = Object.freeze({
  // Coherent test directory suites
  'packages/cloud-dataplane/src/__tests__/': 'store',
  'packages/client/src/__tests__/runtime-contract/': 'worker',
  'packages/server/src/__tests__/cloud/': 'host',
  'packages/server/src/__tests__/recovery-probe/': 'host',

  // Core zero-SUT / multi-home tests
  'packages/core/src/__tests__/constraints.test.ts': 'wire',
  'packages/core/src/__tests__/direct-channel.test.ts': 'wire',
  'packages/core/src/__tests__/direct-channel-session.test.ts': 'wire',
  'packages/core/src/__tests__/hpke-bun.test.ts': 'wire',
  'packages/core/src/__tests__/hpke-nsh-quickjs.test.ts': 'wire',
  'packages/core/src/__tests__/member-rules-bun.test.ts': 'wire',
  'packages/core/src/__tests__/sealed-payload-bun.test.ts': 'wire',
  'packages/core/src/__tests__/support/member-rules-bun-probe.ts': 'wire',
  'packages/core/src/__tests__/support/sealed-payload-bun-probe.ts': 'wire',

  // Protocol corpus generators
  'packages/protocol/src/__tests__/generate-v7-corpus.mjs': 'wire',
  'packages/protocol/src/__tests__/generate-v8-corpus.mjs': 'wire',
  'packages/protocol/src/__tests__/generate-v9-corpus.mjs': 'wire',

  // Cloud zero-SUT parity test
  'packages/cloud/src/__tests__/e2ee-member-shape-parity.test.ts': 'store',

  // Server zero-SUT tests
  'packages/server/src/__tests__/execution-core/canonical-entry.test.ts': 'kernel',
  'packages/server/src/__tests__/fixtures/wake-owner.mjs': 'host',
  'packages/server/src/__tests__/recovery-probe-observation.test.ts': 'host',

  // Keys multi-home / zero-SUT tests
  'packages/keys/src/__tests__/acl-evidence-budget.test.ts': 'device',
  'packages/keys/src/custody-boundaries.test.ts': 'device',
  'packages/keys/src/custody-crash.test.ts': 'device',
  'packages/keys/src/pi-provider-launcher-entry.test.ts': 'cli',
  'packages/keys/src/registry.custody.test.ts': 'device',
  'packages/keys/src/windows-credential-custody.integration.test.ts': 'device',

  // Client multi-package integration tests: platform
  'packages/client/src/__tests__/agent-memory-helper-ci-p1-regression.test.ts': 'platform',
  'packages/client/src/__tests__/owned-line-process.test.ts': 'platform',
  'packages/client/src/__tests__/owned-process-group-reap.test.ts': 'platform',
  'packages/client/src/__tests__/tmp-root.test.ts': 'platform',

  // Client multi-package integration tests: worker
  'packages/client/src/__tests__/claude-startup-abort.test.ts': 'worker',
  'packages/client/src/__tests__/codex-events.test.ts': 'worker',
  'packages/client/src/__tests__/credential-audit-core.test.mjs': 'worker',
  'packages/client/src/__tests__/file-scope-policy.test.ts': 'worker',
  'packages/client/src/__tests__/grok-adapter.test.ts': 'worker',
  'packages/client/src/__tests__/grok-message-egress.test.ts': 'worker',
  'packages/client/src/__tests__/grok-reader-persona.test.ts': 'worker',
  'packages/client/src/__tests__/mcp-extension-call.test.ts': 'worker',
  'packages/client/src/__tests__/minimal-guardrails-launch.test.ts': 'worker',
  'packages/client/src/__tests__/native-sessions-adapter.test.ts': 'worker',
  'packages/client/src/__tests__/opencode-adapter.test.ts': 'worker',
  'packages/client/src/__tests__/pi-1.1-storage-order.test.ts': 'worker',
  'packages/client/src/__tests__/pi-1.2-storage-failure.test.ts': 'worker',
  'packages/client/src/__tests__/pi-durable-core.test.ts': 'worker',
  'packages/client/src/__tests__/pi-durable-daemon-recovery.test.ts': 'worker',
  'packages/client/src/__tests__/pi-durable-engine.test.ts': 'worker',
  'packages/client/src/__tests__/pi-durable-journal-wiring.test.ts': 'worker',
  'packages/client/src/__tests__/pi-durable-launcher.test.ts': 'worker',
  'packages/client/src/__tests__/pi-durable-recovery.test.ts': 'worker',
  'packages/client/src/__tests__/pi-durable-storage-seam.test.ts': 'worker',
  'packages/client/src/__tests__/pi-execution-record.test.ts': 'worker',
  'packages/client/src/__tests__/pi-export-assets.test.ts': 'worker',
  'packages/client/src/__tests__/pi-mcp-environment.test.ts': 'worker',
  'packages/client/src/__tests__/pi-mcp-launch-cwd.test.ts': 'worker',
  'packages/client/src/__tests__/pi-prepared-launcher.test.ts': 'worker',
  'packages/client/src/__tests__/pi-prepared-tools.test.ts': 'worker',
  'packages/client/src/__tests__/pi-rpc-thinking.test.ts': 'worker',
  'packages/client/src/__tests__/pi-runtime-host-binding.test.ts': 'worker',
  'packages/client/src/__tests__/pi-session-writer.test.ts': 'worker',
  'packages/client/src/__tests__/pi-todo-integration.test.ts': 'worker',
  'packages/client/src/__tests__/pi-todo-vendor.test.ts': 'worker',
  'packages/client/src/__tests__/runtime-adapter-metadata.test.ts': 'worker',
  'packages/client/src/__tests__/runtime-adapters.test.ts': 'worker',
  'packages/client/src/__tests__/runtime-capability-matrix.test.ts': 'worker',
  'packages/client/src/__tests__/vendor-typecheck.test.ts': 'worker',
  'packages/client/src/adapters/pi/__tests__/pi-provider-env.test.ts': 'worker',

  // Client multi-package integration tests: cli (default-driver daemon / packaging / dist smoke)
  'packages/client/src/__tests__/create-daemon-codex-sandbox.test.ts': 'cli',
  'packages/client/src/__tests__/create-daemon-pi-sdk-helper-host.test.ts': 'cli',
  'packages/client/src/__tests__/dist-consumer-bundle.test.ts': 'cli',
  'packages/client/src/__tests__/dist-subpath-closure.test.ts': 'cli',
  'packages/client/src/__tests__/local-listeners.test.ts': 'cli',

  // Client multi-package integration tests: device
  'packages/client/src/__tests__/agent-home-contract.test.ts': 'device',
  'packages/client/src/__tests__/agent-home-readers.test.ts': 'device',
  'packages/client/src/__tests__/agent-memory-helper-admission.test.ts': 'device',
  'packages/client/src/__tests__/agent-memory-mcp-admission.test.ts': 'device',
  'packages/client/src/__tests__/agent-message-completion-gate.test.ts': 'device',
  'packages/client/src/__tests__/agent-message-draft-publisher.test.ts': 'device',
  'packages/client/src/__tests__/agent-message-draft-runtimes-e2e.test.ts': 'device',
  'packages/client/src/__tests__/agent-provider-profile-binding.test.ts': 'device',
  'packages/client/src/__tests__/clarification-prepared-capture.test.ts': 'device',
  'packages/client/src/__tests__/cleanup-retry.test.ts': 'device',
  'packages/client/src/__tests__/confirm-mode-approval-e2e.test.ts': 'device',
  'packages/client/src/__tests__/daemon-blob.test.ts': 'device',
  'packages/client/src/__tests__/daemon-conn-hello-capabilities.test.ts': 'device',
  'packages/client/src/__tests__/execution-recovery-kill.test.ts': 'device',
  'packages/client/src/__tests__/host-enrollment-proof-surface.test.ts': 'device',
  'packages/client/src/__tests__/host-toolset-mcp-e2e.test.ts': 'device',
  'packages/client/src/__tests__/input-preparation-control.test.ts': 'device',
  'packages/client/src/__tests__/input-preparation-message-support-set.test.ts': 'device',
  'packages/client/src/__tests__/input-preparation-model-parity.test.ts': 'device',
  'packages/client/src/__tests__/input-preparation-remote.test.ts': 'device',
  'packages/client/src/__tests__/input-preparation.test.ts': 'device',
  'packages/client/src/__tests__/mcp-loopback-gateway.test.ts': 'device',
  'packages/client/src/__tests__/mcp-projection.test.ts': 'device',
  'packages/client/src/__tests__/offer-unknown-field-stall.test.ts': 'device',
  'packages/client/src/__tests__/prepared-agent-memory-runtime.test.ts': 'device',
  'packages/client/src/__tests__/prepared-agent-memory.test.ts': 'device',
  'packages/client/src/__tests__/prepared-offer-lane.test.ts': 'device',
  'packages/client/src/__tests__/prepared-offer-process-restart.test.ts': 'device',
  'packages/client/src/__tests__/prepared-result-surface.test.ts': 'device',
  'packages/client/src/__tests__/prepared-tool-surface.test.ts': 'device',
  'packages/client/src/__tests__/presence-publisher.test.ts': 'device',
  'packages/client/src/__tests__/real-cloud-toolset-mcp-e2e.test.ts': 'device',
  'packages/client/src/__tests__/runtime-accounts.test.ts': 'device',
  'packages/client/src/__tests__/runtime-environment.test.ts': 'device',
  'packages/client/src/__tests__/runtime-failure-class-e2e.test.ts': 'device',
  'packages/client/src/__tests__/runtime-version-hello-presence.test.ts': 'device',
  'packages/client/src/__tests__/runtimes-environment-control.test.ts': 'device',
  'packages/client/src/__tests__/s11-f1-preparation-completion-replay.test.ts': 'device',
  'packages/client/src/__tests__/s11-f2-pin-retention.test.ts': 'device',
  'packages/client/src/__tests__/s11-f3-preparation-deadline.test.ts': 'device',
  'packages/client/src/__tests__/task-runner-cancel-fixture-exit.test.ts': 'device',
  'packages/client/src/__tests__/task-runner-cancel-native.test.ts': 'device',
  'packages/client/src/__tests__/task-runner-environment.test.ts': 'device',
  'packages/client/src/__tests__/task-runner-final-message.test.ts': 'device',
  'packages/client/src/__tests__/task-runner-offer-wiring.test.ts': 'device',
  'packages/client/src/__tests__/task-runner-runtime-selection.test.ts': 'device',
  'packages/client/src/__tests__/task-runner-tool-authorization.test.ts': 'device',
  'packages/client/src/__tests__/task-skills.test.ts': 'device',
  'packages/client/src/__tests__/test-server-long-poll.test.ts': 'device',
  'packages/client/src/__tests__/test-server-messages-hold.test.ts': 'device',

  // Client shared test fixtures & support files
  'packages/client/src/__tests__/fixtures/agent-home-write-file-child.mjs': 'device',
  'packages/client/src/__tests__/fixtures/clarification-prepared-capture.ts': 'device',
  'packages/client/src/__tests__/fixtures/claude-native-interactions.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/controlled-claude-relay.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/e2ee-test-host.ts': 'device',
  'packages/client/src/__tests__/fixtures/e2ee-web-client.ts': 'device',
  'packages/client/src/__tests__/fixtures/execution-recovery-cloud.ts': 'device',
  'packages/client/src/__tests__/fixtures/execution-scratch.ts': 'platform',
  'packages/client/src/__tests__/fixtures/fake-acp-agent.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/fake-claude-tool-authorization.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/fake-claude.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/fake-codex-native-interactions.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/fake-codex.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/fake-dsh.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/fake-host-mcp.mjs': 'device',
  'packages/client/src/__tests__/fixtures/fake-pi.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/fake-remote-mcp.ts': 'device',
  'packages/client/src/__tests__/fixtures/fix-mcp-observation-deadline.mjs': 'device',
  'packages/client/src/__tests__/fixtures/fix-pi-durable-recovery-worker.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/mcp-fixture-server.mjs': 'device',
  'packages/client/src/__tests__/fixtures/native-agent-message-mcp.mjs': 'device',
  'packages/client/src/__tests__/fixtures/npm-node-shim.ts': 'worker',
  'packages/client/src/__tests__/fixtures/pi-compile-purity-probe.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/pi-durable-pending.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/pi-durable-recovery-daemon.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/pi-durable-recovery-launcher.ts': 'worker',
  'packages/client/src/__tests__/fixtures/pi-purity-path-authorization-cases.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/pi-purity-path-authorization.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/pi-rpc-custody-launcher.ts': 'worker',
  'packages/client/src/__tests__/fixtures/pi-rpc-fork-live-probe.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/pi-trajectory-replay.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/prepared-offer-restart-daemon.ts': 'device',
  'packages/client/src/__tests__/fixtures/prepared-response-timing-host.mjs': 'worker',
  'packages/client/src/__tests__/fixtures/probe-mcp-server.mjs': 'device',
  'packages/client/src/__tests__/fixtures/process-tree-descendant.mjs': 'platform',
  'packages/client/src/__tests__/fixtures/process-tree-receipt.mjs': 'platform',
  'packages/client/src/__tests__/fixtures/real-cloud.ts': 'device',
  'packages/client/src/__tests__/fixtures/rpc-frame-echo.mjs': 'runtime',
  'packages/client/src/__tests__/fixtures/runtime-env.ts': 'device',
  'packages/client/src/__tests__/fixtures/script-command.ts': 'cli',
  'packages/client/src/__tests__/fixtures/service-environment-child.mjs': 'cli',
  'packages/client/src/__tests__/fixtures/start-ready.ts': 'cli',
  'packages/client/src/__tests__/fixtures/task-runner-cancel-runtime.mjs': 'device',
  'packages/client/src/__tests__/fixtures/toolset-echo-mcp.mjs': 'device',
  'packages/client/src/__tests__/fixtures/ts-source-resolve-hook.mjs': 'worker',
  'packages/client/src/__tests__/support/advertised-capabilities.ts': 'device',
  'packages/client/src/__tests__/support/cleanup-retry.ts': 'device',
  'packages/client/src/__tests__/support/oar-npm-types.ts': 'worker',
  'packages/client/src/__tests__/support/test-bun-bin.pin.test.ts': 'platform',
  'packages/client/src/__tests__/support/test-bun-bin.ts': 'platform',
  'packages/client/src/__tests__/setup-device-credentials.ts': 'device',
  'packages/client/src/__tests__/setup-runtime-environment.ts': 'device',
  'packages/client/src/__tests__/setup-gate-root.ts': 'device',
});

/**
 * Exact handling for:
 *   1. The 5 `kernel` module-subpath collisions (`Command`, `Decision`, `Phase`, `Refusal`, `decide`,
 *      plus `run::Conclusion`) exposed via `@byok-sdk/kernel/{attempt,run,approval}` while root
 *      `@byok-sdk/kernel` exports only non-colliding symbols.
 *   2. Duplicate-constant merges in `bot-collaboration` (`ACTIVE_THREADS_MAX`, `WORKERS_PER_BOT`,
 *      `SLOTS_FOR_MAIN`, and `LATER_MS`) collapsing synonym declarations into one canonical constant.
 *   3. Deferred renames whose Rust leaf name currently collides with a `behavior first` type in
 *      the same package (`CardRow`/`ThreadRow`/`TurnRow` vs `Card`/`Thread`/`Turn`).
 */
export const renameResolution = Object.freeze({
  subpathExports: Object.freeze({
    // `@byok-sdk/kernel/approval`
    'byok_kernel::approval::Command': Object.freeze({ package: 'kernel', subpath: 'approval', name: 'Command', file: 'packages/kernel/src/approval.ts' }),
    'byok_kernel::approval::Decision': Object.freeze({ package: 'kernel', subpath: 'approval', name: 'Decision', file: 'packages/kernel/src/approval.ts' }),
    'byok_kernel::approval::Refusal': Object.freeze({ package: 'kernel', subpath: 'approval', name: 'Refusal', file: 'packages/kernel/src/approval.ts' }),
    'byok_kernel::approval::decide': Object.freeze({ package: 'kernel', subpath: 'approval', name: 'decide', file: 'packages/kernel/src/approval.ts' }),
    // `@byok-sdk/kernel/attempt`
    'byok_kernel::attempt::Command': Object.freeze({ package: 'kernel', subpath: 'attempt', name: 'Command', file: 'packages/kernel/src/attempt.ts' }),
    'byok_kernel::attempt::Decision': Object.freeze({ package: 'kernel', subpath: 'attempt', name: 'Decision', file: 'packages/kernel/src/attempt.ts' }),
    'byok_kernel::attempt::Phase': Object.freeze({ package: 'kernel', subpath: 'attempt', name: 'Phase', file: 'packages/kernel/src/attempt.ts' }),
    'byok_kernel::attempt::Refusal': Object.freeze({ package: 'kernel', subpath: 'attempt', name: 'Refusal', file: 'packages/kernel/src/attempt.ts' }),
    'byok_kernel::attempt::Attempt::decide': Object.freeze({ package: 'kernel', subpath: 'attempt', name: 'decide', file: 'packages/kernel/src/attempt.ts' }),
    // `@byok-sdk/kernel/run`
    'byok_kernel::run::Command': Object.freeze({ package: 'kernel', subpath: 'run', name: 'Command', file: 'packages/kernel/src/run.ts' }),
    'byok_kernel::run::Conclusion': Object.freeze({ package: 'kernel', subpath: 'run', name: 'Conclusion', file: 'packages/kernel/src/run.ts' }),
    'byok_kernel::run::Decision': Object.freeze({ package: 'kernel', subpath: 'run', name: 'Decision', file: 'packages/kernel/src/run.ts' }),
    'byok_kernel::run::Phase': Object.freeze({ package: 'kernel', subpath: 'run', name: 'Phase', file: 'packages/kernel/src/run.ts' }),
    'byok_kernel::run::Refusal': Object.freeze({ package: 'kernel', subpath: 'run', name: 'Refusal', file: 'packages/kernel/src/run.ts' }),
  }),

  duplicateConstants: Object.freeze([
    Object.freeze({
      package: 'bot-collaboration',
      subpath: 'rules',
      rustPath: 'byok_bot_collaboration::rules::ACTIVE_THREADS_MAX',
      targetName: 'ACTIVE_THREADS_MAX',
      canonical: Object.freeze({
        file: 'packages/bot-collaboration/src/rules/threads.ts',
        oldName: 'BOT_ACTIVE_THREADS_MAX',
      }),
      duplicates: Object.freeze([
        Object.freeze({
          file: 'packages/bot-collaboration/src/row-store/types.ts',
          oldName: 'BOT_ACTIVE_THREADS_LIMIT',
        }),
      ]),
    }),
    Object.freeze({
      package: 'bot-collaboration',
      subpath: 'rules',
      rustPath: 'byok_bot_collaboration::rules::WORKERS_PER_BOT',
      targetName: 'WORKERS_PER_BOT',
      canonical: Object.freeze({
        file: 'packages/bot-collaboration/src/rules/priority.ts',
        oldName: 'BOT_THREAD_CONCURRENCY',
      }),
      duplicates: Object.freeze([
        Object.freeze({
          file: 'packages/bot-collaboration/src/row-store/types.ts',
          oldName: 'BOT_WORKERS_MAX',
        }),
      ]),
    }),
    Object.freeze({
      package: 'bot-collaboration',
      subpath: 'rules',
      rustPath: 'byok_bot_collaboration::rules::SLOTS_FOR_MAIN',
      targetName: 'SLOTS_FOR_MAIN',
      canonical: Object.freeze({
        file: 'packages/bot-collaboration/src/rules/priority.ts',
        oldName: 'MAIN_RESERVED_SLOTS',
      }),
      duplicates: Object.freeze([
        Object.freeze({
          file: 'packages/bot-collaboration/src/row-store/types.ts',
          oldName: 'DEVICE_SLOTS_FOR_MAIN',
        }),
      ]),
    }),
    Object.freeze({
      package: 'bot-collaboration',
      subpath: 'rules',
      rustPath: 'byok_bot_collaboration::rules::LATER_MS',
      targetName: 'LATER_MS',
      canonical: Object.freeze({
        file: 'packages/bot-collaboration/src/rules/cards.ts',
        oldName: 'CARD_UNKNOWN_FIND_MS',
      }),
      duplicates: Object.freeze([
        Object.freeze({
          file: 'packages/bot-collaboration/src/row-store/types.ts',
          oldName: 'CARD_UNKNOWN_FIND_MS',
        }),
      ]),
    }),
  ]),

  /**
   * Renames deferred until `behavior first` cutover removes colliding legacy types in the same
   * package (prevents duplicate-export collisions on `Card`, `Thread`, `Turn`).
   */
  deferredRenames: Object.freeze(new Set([
    'bot-collaboration::CardRow',
    'bot-collaboration::ThreadRow',
    'bot-collaboration::TurnRow',
  ])),
});

/**
 * Default target specifier for single-target old subpaths (used for namespace imports,
 * dynamic `import()`, `import()` type queries, and fallback resolution).
 */
export const oldEntrySubpathDefaults = Object.freeze({
  '@byok-sdk/core/crypto': '@byok-sdk/wire/crypto',
  '@byok-sdk/core/direct-channel': '@byok-sdk/wire/direct-channel',
  '@byok-sdk/core/sealed-payload': '@byok-sdk/wire/sealed-payload',
  '@byok-sdk/core/sqlite-node': '@byok-sdk/store/sqlite',
  '@byok-sdk/core/system-tool': '@byok-sdk/platform',
  '@byok-sdk/core/provider-model': '@byok-sdk/runtime',
  '@byok-sdk/protocol/constants': '@byok-sdk/wire/constants',
  '@byok-sdk/protocol/agent-memory': '@byok-sdk/wire/agent-memory',
  '@byok-sdk/protocol/extension-preview': '@byok-sdk/host',
  '@byok-sdk/cloud/experimental/saas-host': '@byok-sdk/host/experimental/saas-host',
  '@byok-sdk/cloud-dataplane': '@byok-sdk/store',
  '@byok-sdk/cloud-dataplane/runtime': '@byok-sdk/store/postgres',
  '@byok-sdk/server/execution-core/canonical': '@byok-sdk/kernel',
  '@byok-sdk/client/host-layout': '@byok-sdk/device/host-layout',
  '@byok-sdk/client/agent-memory': '@byok-sdk/device/agent-memory',
  '@byok-sdk/client/assertion-client': '@byok-sdk/device/assertion-client',
  '@byok-sdk/client/mcp-server': '@byok-sdk/device/mcp-server',
  '@byok-sdk/client/mcp-server/http': '@byok-sdk/device/mcp-server/http',
  '@byok-sdk/client/packaging': '@byok-sdk/cli/packaging',
  '@byok-sdk/client/package.json': '@byok-sdk/cli/package.json',
  '@byok-sdk/client/adapters': '@byok-sdk/worker',
  '@byok-sdk/client/adapters/pi': '@byok-sdk/worker/pi',
  '@byok-sdk/client/adapters/claude': '@byok-sdk/worker/claude',
  '@byok-sdk/client/adapters/codex': '@byok-sdk/worker/codex',
  '@byok-sdk/client/adapters/agy': '@byok-sdk/worker/agy',
  '@byok-sdk/client/adapters/opencode': '@byok-sdk/worker/opencode',
  '@byok-sdk/client/adapters/dsh': '@byok-sdk/worker/dsh',
  '@byok-sdk/client/adapters/grok': '@byok-sdk/worker/grok',
});

/**
 * Package-private `#byok-*` specifiers that cross package boundaries after the split
 * and must be rewritten to exported package subpaths outside their owning package.
 */
export const crossPackagePrivateImports = Object.freeze({
  '#byok-pi-runtime-host': Object.freeze({ ownerPackage: 'worker', targetSpecifier: '@byok-sdk/worker/pi-runtime-host' }),
  '#byok-runtime-detection': Object.freeze({ ownerPackage: 'runtime', targetSpecifier: '@byok-sdk/runtime' }),
  '#byok-runtime-environment': Object.freeze({ ownerPackage: 'platform', targetSpecifier: '@byok-sdk/platform' }),
});

/**
 * Rules assigning migrated source files inside a target package to a specific subpath
 * export (ensuring Node-only modules stay off Workers-portable roots like `store`, `host`,
 * and `bot-collaboration`, and module-scoped entries stay clean).
 */
export const fileSubpathRules = Object.freeze({
  kernel: Object.freeze([
    Object.freeze({ match: /^src\/approval\.ts$/, subpath: 'approval', onlyColliding: true }),
    Object.freeze({ match: /^src\/attempt\.ts$/, subpath: 'attempt', onlyColliding: true }),
    Object.freeze({ match: /^src\/run\.ts$/, subpath: 'run', onlyColliding: true }),
  ]),
  wire: Object.freeze([
    Object.freeze({ match: /^src\/(?:crypto|hpke|webcrypto)\.ts$/, subpath: 'crypto' }),
    Object.freeze({ match: /^src\/direct-channel\//, subpath: 'direct-channel' }),
    Object.freeze({ match: /^src\/sealed-payload\//, subpath: 'sealed-payload' }),
    Object.freeze({ match: /^src\/agent-memory\.ts$/, subpath: 'agent-memory' }),
  ]),
  store: Object.freeze([
    Object.freeze({ match: /^src\/(?:sqlite-node|sqlite-support|util\/sqlite-support)\.ts$/, subpath: 'sqlite' }),
    Object.freeze({ match: /^src\/(?:sqlite|stores\/sqlite)\//, subpath: 'sqlite' }),
    Object.freeze({ match: /^src\/execution-core\/ledger\.ts$/, subpath: 'sqlite' }),
    Object.freeze({ match: /^src\/(?:migrate|migrations-dir|cleanup|tenant-erasure)\.ts$/, subpath: 'postgres/migrate' }),
    Object.freeze({ match: /^src\/(?:runtime|pool|pool-brand|truth-committer|maintenance-errors)\.ts$/, subpath: 'postgres' }),
    Object.freeze({ match: /^src\/stores\/(?:postgres|core\/|index\.ts$|(?:agent-egress|agent-message-draft|approvals|dedup|device-assertion-replay|devices|e2ee-member|extension-rows|nonces|pairing-codes|proof-receipts|r2-blobs|rate-limiter|receipts|runs|saas-host|steer-refusals|store-epoch|task-archive|task-attempts|task-cancellations|task-redaction|task-retirement)\.ts$)/, subpath: 'postgres' }),
  ]),
  host: Object.freeze([
    Object.freeze({ match: /^src\/(?:loopback|server|execution-core\/(?:core|ledger))\.ts$/, subpath: 'node' }),
    Object.freeze({ match: /^src\/(?:experimental|composition)\/saas-host\.ts$/, subpath: 'experimental/saas-host' }),
  ]),
  'bot-collaboration': Object.freeze([
    Object.freeze({ match: /^src\/rules\//, subpath: 'rules' }),
    Object.freeze({ match: /^src\/testing\.ts$/, subpath: 'testing' }),
    Object.freeze({ match: /^src\/(?:host|personal-host-bot|store-compatibility)\.ts$/, subpath: 'node' }),
  ]),
  platform: Object.freeze([
    Object.freeze({ match: /^src\/testing\//, subpath: 'testing' }),
  ]),
  runtime: Object.freeze([
    Object.freeze({ match: /^src\/testing\//, subpath: 'testing' }),
  ]),
  worker: Object.freeze([
    Object.freeze({ match: /^src\/adapters\/pi\/pi-adapter\.ts$/, subpath: 'pi' }),
    Object.freeze({ match: /^src\/adapters\/claude\/claude-adapter\.ts$/, subpath: 'claude' }),
    Object.freeze({ match: /^src\/adapters\/codex\/codex-adapter\.ts$/, subpath: 'codex' }),
    Object.freeze({ match: /^src\/adapters\/antigravity\/agy-adapter\.ts$/, subpath: 'agy' }),
    Object.freeze({ match: /^src\/adapters\/opencode\/opencode-adapter\.ts$/, subpath: 'opencode' }),
    Object.freeze({ match: /^src\/adapters\/dsh\/dsh-adapter\.ts$/, subpath: 'dsh' }),
    Object.freeze({ match: /^src\/adapters\/grok\/grok-adapter\.ts$/, subpath: 'grok' }),
    Object.freeze({ match: /^src\/adapters\/pi\/prepared-session\.ts$/, subpath: 'pi-runtime-host' }),
    Object.freeze({ match: /^src\/bin\/pi-(?:prepared|rpc|durable)-host\.ts$/, subpath: 'pi-runtime-host' }),
    Object.freeze({ match: /^src\/testing\//, subpath: 'testing' }),
  ]),
  device: Object.freeze([
    Object.freeze({ match: /^src\/host-layout\.ts$/, subpath: 'host-layout' }),
    Object.freeze({ match: /^src\/agent-memory\/index\.ts$/, subpath: 'agent-memory' }),
    Object.freeze({ match: /^src\/assertion-client\//, subpath: 'assertion-client' }),
    Object.freeze({ match: /^src\/mcp-server\/http\.ts$/, subpath: 'mcp-server/http' }),
    Object.freeze({ match: /^src\/mcp-server\//, subpath: 'mcp-server' }),
    Object.freeze({ match: /^src\/daemon\/control-(?:client|protocol)\.ts$/, subpath: 'internal/cli-control' }),
    Object.freeze({ match: /^src\/util\/daemon-owner\.ts$/, subpath: 'internal/cli-control' }),
  ]),
  cli: Object.freeze([
    Object.freeze({ match: /^src\/adapters\/packaging\.ts$/, subpath: 'packaging' }),
  ]),
});

const DEFAULT_SCRIPTS = Object.freeze({
  build: 'tsup && tsc -p tsconfig.build.json',
  dev: 'tsup --watch',
  test: 'vitest run',
  'test:watch': 'vitest',
  typecheck: 'tsc --noEmit',
  clean: 'rm -rf dist',
});

/**
 * Deterministic manifest, tsconfig, tsup, and vitest definitions for all 10 aligned
 * packages (`kernel`, `wire`, `platform`, `runtime`, `store`, `worker`, `device`,
 * `host`, `bot-collaboration`, `cli`).
 *
 * Internal `@byok-sdk/*` dependencies are NEVER hardcoded here: Phase 3 derives them
 * strictly from live AST imports intersected with `byok-rust-architecture.toml` +
 * `typescriptDirections` and fails closed on any forbidden cross-package edge.
 */
export const packageTemplates = Object.freeze({
  kernel: Object.freeze({
    description: 'BYOK SDK kernel: pure execution state-machine rules, branded identity, digests, and retention bounds',
    stripInternal: true,
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './approval': { types: './dist/approval.d.ts', import: './dist/approval.js' },
      './attempt': { types: './dist/attempt.d.ts', import: './dist/attempt.js' },
      './run': { types: './dist/run.d.ts', import: './dist/run.js' },
      './internal': { types: './dist/internal.d.ts', import: './dist/internal.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: DEFAULT_SCRIPTS,
    externalDependencies: Object.freeze({}),
    devDependencies: Object.freeze({}),
    tsup: Object.freeze({
      builds: Object.freeze([
        Object.freeze({
          platform: 'neutral',
          entry: Object.freeze(['src/index.ts', 'src/approval.ts', 'src/attempt.ts', 'src/run.ts', 'src/internal.ts']),
          splitting: true,
          chunkSideEffectTreeshake: true,
        }),
      ]),
    }),
    vitest: Object.freeze({ globalSetup: true }),
  }),

  wire: Object.freeze({
    description: 'BYOK SDK wire protocol: v9 envelopes, schemas, proofs, HPKE sealing, and direct-channel crypto',
    stripInternal: true,
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './internal': { types: './dist/internal.d.ts', import: './dist/internal.js' },
      './constants': { types: './dist/constants.d.ts', import: './dist/constants.js' },
      './agent-memory': { types: './dist/agent-memory.d.ts', import: './dist/agent-memory.js' },
      './crypto': { types: './dist/crypto.d.ts', import: './dist/crypto.js' },
      './direct-channel': { types: './dist/direct-channel/index.d.ts', import: './dist/direct-channel/index.js' },
      './sealed-payload': { types: './dist/sealed-payload/index.d.ts', import: './dist/sealed-payload/index.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: DEFAULT_SCRIPTS,
    externalDependencies: Object.freeze({
      '@cfworker/json-schema': '4.1.1',
      zod: '^4.6.6',
    }),
    devDependencies: Object.freeze({
      '@hpke/core': '1.10.0',
      'byok-protocol-previous': 'https://registry.npmjs.org/@byok-sdk/protocol/-/protocol-0.48.0.tgz',
    }),
    tsup: Object.freeze({
      builds: Object.freeze([
        // The root and `./internal` share their code, so that each error class exists one time.
        Object.freeze({
          platform: 'neutral',
          clean: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          entry: Object.freeze(['src/index.ts', 'src/internal.ts']),
        }),
        Object.freeze({
          platform: 'neutral',
          clean: false,
          sdkTreeshake: true,
          entry: Object.freeze([
            'src/constants.ts',
            'src/agent-memory.ts',
            'src/crypto.ts',
            'src/direct-channel/index.ts',
            'src/sealed-payload/index.ts',
          ]),
        }),
      ]),
    }),
    vitest: Object.freeze({
      globalSetup: true,
      exclude: Object.freeze(['tests/nsh-quickjs/**', 'tests/rust-hpke-interop/**']),
    }),
  }),

  platform: Object.freeze({
    description: 'BYOK SDK platform OS boundary: process trees, directory handles, native memory helper, login shell, and key stores',
    tsconfigLib: Object.freeze(['ES2024']),
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './testing': { types: './dist/testing/device-credentials.d.ts', import: './dist/testing/device-credentials.js' },
      './internal': { types: './dist/internal.d.ts', import: './dist/internal.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: Object.freeze({
      ...DEFAULT_SCRIPTS,
      'build:agent-memory-helper': 'node scripts/build-agent-memory-helper.mjs && node scripts/check-agent-memory-helper-build.mjs',
    }),
    externalDependencies: Object.freeze({}),
    optionalDependencies: Object.freeze({
      koffi: '3.3.7',
    }),
    // The default helper scripts are the bins of cli. A strict linker resolves them only through this edge.
    peerDependencies: Object.freeze({
      '@byok-sdk/cli': 'workspace:*',
    }),
    peerDependenciesMeta: Object.freeze({
      '@byok-sdk/cli': Object.freeze({ optional: true }),
    }),
    devDependencies: Object.freeze({
      '@botiverse/oar': '0.159.1',
    }),
    tsup: Object.freeze({
      builds: Object.freeze([
        Object.freeze({
          platform: 'node',
          removeNodeProtocol: false,
          // The last three are loaded on demand. As entries they have fixed names; the hash in the
          // name of a chunk is another one on Windows, and entries.json pins these names.
          entry: Object.freeze([
            'src/index.ts', 'src/testing/device-credentials.ts', 'src/internal.ts',
            'src/util/path-mutation-gate.ts', 'src/util/secure-dir.ts', 'src/platform/win32-job-object.ts',
          ]),
          splitting: true,
          chunkSideEffectTreeshake: true,
          external: Object.freeze(['koffi']),
        }),
      ]),
    }),
    vitest: Object.freeze({ globalSetup: true }),
  }),

  runtime: Object.freeze({
    description: 'BYOK SDK runtime contract: coding-agent adapter interfaces, frames, capabilities, and conformance helpers',
    tsconfigLib: Object.freeze(['ES2024']),
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './provider-profile': { types: './dist/provider-profile-entry.d.ts', import: './dist/provider-profile-entry.js' },
      './testing': { types: './dist/testing/stub-runtime-descriptor.d.ts', import: './dist/testing/stub-runtime-descriptor.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: Object.freeze({
      ...DEFAULT_SCRIPTS,
      build: 'rm -rf dist && tsup && tsc -p tsconfig.build.json && node -e "const fs=require(\'node:fs\'),p=require(\'node:path\');for(const f of [\'runtime-contract/runtime-version-tokens.d.ts\',\'runtime/compare-runtime-semver.d.ts\']){fs.mkdirSync(p.dirname(\'dist/\'+f),{recursive:true});fs.copyFileSync(\'src/\'+f,\'dist/\'+f);}"',
      dev: 'rm -rf dist && tsup --watch',
    }),
    externalDependencies: Object.freeze({
      '@modelcontextprotocol/client': '2.4.0',
      zod: '^4.6.6',
    }),
    devDependencies: Object.freeze({}),
    tsup: Object.freeze({
      builds: Object.freeze([
        Object.freeze({
          platform: 'neutral',
          clean: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          entry: Object.freeze(['src/provider-profile-entry.ts', 'src/provider-profile-error.ts']),
        }),
        Object.freeze({
          platform: 'node',
          clean: false,
          removeNodeProtocol: false,
          sdkTreeshake: true,
          sharedNeutralModules: Object.freeze(['provider-profile-error.ts']),
          entry: Object.freeze(['src/index.ts', 'src/testing/stub-runtime-descriptor.ts']),
        }),
      ]),
    }),
    vitest: Object.freeze({ globalSetup: true }),
  }),

  store: Object.freeze({
    description: 'BYOK SDK store ports and backends: portable store contracts, Cloudflare Workers Postgres+R2 runtime, and Node SQLite/migration stores',
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './internal': { types: './dist/internal.d.ts', import: './dist/internal.js' },
      './postgres': { types: './dist/runtime.d.ts', import: './dist/runtime.js' },
      './postgres/migrate': { types: './dist/postgres-migrate.d.ts', import: './dist/postgres-migrate.js' },
      './sqlite': { types: './dist/sqlite.d.ts', default: './dist/sqlite.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: Object.freeze({
      build: 'rm -rf dist && tsup && tsc -p tsconfig.build.json && node scripts/copy-migrations.mjs',
      dev: 'rm -rf dist && tsup --watch',
      test: 'vitest run',
      'test:watch': 'vitest',
      'test:worker': 'vitest run src/__tests__/runtime-entry.test.ts src/__tests__/worker-packaging.test.ts',
      typecheck: 'tsc --noEmit',
      clean: 'rm -rf dist',
    }),
    externalDependencies: Object.freeze({
      aws4fetch: '1.0.20',
      'fast-xml-parser': '^5.10.1',
      pg: '^8.22.0',
      zod: '^4.6.6',
    }),
    devDependencies: Object.freeze({
      '@byok-sdk/conformance': 'workspace:*',
      '@types/pg': '^8.23.1',
      undici: '8.12.4',
      wrangler: '4.158.0',
    }),
    extraBarrelExports: Object.freeze({
      'postgres/migrate': Object.freeze([
        'MigrationChecksumMismatchError',
        'MigrationFilenameError',
        'MigrationStateMismatchError',
        'PostgresCloudCleanup',
        'PostgresCloudCleanupOptions',
        'TenantErasureError',
        'verifyMigrations',
      ]),
    }),
    tsup: Object.freeze({
      builds: Object.freeze([
        // Portable root + Workers-loadable Postgres online surface (`platform: 'neutral'`).
        // Error/contract modules shared with Node entries are built as neutral entries with
        // splitting so `instanceof` sees a single constructor across all subpaths.
        Object.freeze({
          platform: 'neutral',
          clean: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          entry: Object.freeze([
            'src/index.ts',
            'src/internal.ts',
            'src/runtime.ts',
            'src/errors.ts',
            'src/head-approval.ts',
            'src/mailbox.ts',
            'src/run-store.ts',
            'src/wakes/types.ts',
            'src/truth/errors.ts',
            'src/maintenance-errors.ts',
            'src/stores/process-local/presence.ts',
            'src/stores/process-local/pairing-codes.ts',
            'src/stores/process-local/agent-message-draft.ts',
          ]),
        }),
        // Node-only SQLite stores and Postgres migration/maintenance CLI helpers.
        Object.freeze({
          platform: 'node',
          clean: false,
          removeNodeProtocol: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          chunkNames: 'chunk-node-[hash]',
          sharedNeutralModules: Object.freeze([
            'errors.ts',
            'head-approval.ts',
            'mailbox.ts',
            'run-store.ts',
            'wakes/types.ts',
            'truth/errors.ts',
            'maintenance-errors.ts',
            'stores/process-local/presence.ts',
            'stores/process-local/pairing-codes.ts',
            'stores/process-local/agent-message-draft.ts',
          ]),
          entry: Object.freeze(['src/sqlite.ts', 'src/postgres-migrate.ts']),
        }),
      ]),
    }),
    vitest: Object.freeze({
      globalSetup: true,
      setupFiles: Object.freeze(['./src/__tests__/support/disable-fetch-keepalive.ts']),
      selfAlias: Object.freeze([
        Object.freeze({ specifier: '@byok-sdk/store', entry: './src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/store/internal', entry: './src/internal.ts' }),
        Object.freeze({ specifier: '@byok-sdk/store/sqlite', entry: './src/sqlite.ts' }),
      ]),
    }),
  }),

  worker: Object.freeze({
    description: 'BYOK SDK worker drivers: coding-agent process adapters, Pi/OAR runtime host, and per-driver subpaths',
    tsconfigLib: Object.freeze(['ES2024']),
    tsconfigBuildExclude: Object.freeze(['src/adapters/pi/mcp-extension.ts']),
    byok: Object.freeze({
      piRuntimePin: '1.9.1',
    }),
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './pi': { types: './dist/adapters/pi/pi-adapter.d.ts', import: './dist/adapters/pi/pi-adapter.js' },
      './claude': { types: './dist/adapters/claude/claude-adapter.d.ts', import: './dist/adapters/claude/claude-adapter.js' },
      './codex': { types: './dist/adapters/codex/codex-adapter.d.ts', import: './dist/adapters/codex/codex-adapter.js' },
      './agy': { types: './dist/adapters/antigravity/agy-adapter.d.ts', import: './dist/adapters/antigravity/agy-adapter.js' },
      './opencode': { types: './dist/adapters/opencode/opencode-adapter.d.ts', import: './dist/adapters/opencode/opencode-adapter.js' },
      './dsh': { types: './dist/adapters/dsh/dsh-adapter.d.ts', import: './dist/adapters/dsh/dsh-adapter.js' },
      './grok': { types: './dist/adapters/grok/grok-adapter.d.ts', import: './dist/adapters/grok/grok-adapter.js' },
      './pi-runtime-host': { types: './dist/bin/pi-runtime-host.d.ts', import: './dist/bin/pi-runtime-host.js' },
      './testing': { types: './dist/testing/index.d.ts', import: './dist/testing/index.js' },
      './package.json': './package.json',
    }),
    imports: Object.freeze({
      '#byok-npm-acp': { types: './dist/adapters/npm-acp/driver.d.ts', default: './dist/adapters/npm-acp/driver.js' },
      '#byok-npm-child': { types: './dist/adapters/npm-child-roles.d.ts', default: './dist/adapters/npm-child-roles.js' },
      '#byok-npm-claude': { types: './dist/adapters/claude/npm-driver.d.ts', default: './dist/adapters/claude/npm-driver.js' },
      '#byok-npm-codex': { types: './dist/adapters/codex/npm-driver.d.ts', default: './dist/adapters/codex/npm-driver.js' },
      '#byok-npm-dsh': { types: './dist/adapters/dsh/npm-driver.d.ts', default: './dist/adapters/dsh/npm-driver.js' },
      '#byok-npm-opencode': { types: './dist/adapters/opencode/npm-driver.d.ts', default: './dist/adapters/opencode/npm-driver.js' },
      '#byok-pi-runtime-host': { types: './dist/bin/pi-runtime-host.d.ts', default: './dist/bin/pi-runtime-host.js' },
      '#byok-pi-todo-runtime': { types: './dist/bin/pi-todo-runtime.d.ts', default: './dist/bin/pi-todo-runtime.js' },
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: Object.freeze({
      build: 'tsup && node scripts/check-adapters-entry.mjs --build-todo && node scripts/build-todo-assets.mjs && node scripts/build-pi-export-assets.mjs && node scripts/build-pi-jiti-seed.mjs && tsc -p tsconfig.build.json && node -e "const fs=require(\'node:fs\');fs.mkdirSync(\'dist/adapters/pi\',{recursive:true});fs.copyFileSync(\'src/adapters/pi/jiti-seed.d.mts\',\'dist/adapters/pi/jiti-seed.d.mts\');" && node scripts/check-adapters-entry.mjs',
      dev: 'tsup --watch',
      test: 'vitest run',
      'test:watch': 'vitest',
      'test:runtime-contract': 'vitest run --config src/__tests__/runtime-contract/vitest.config.ts',
      typecheck: 'tsc --noEmit && tsc -p tsconfig.vendor.json',
      'smoke:adapters': 'node scripts/adapter-task-smoke.mjs',
      'smoke:codex-app-server': 'node scripts/codex-app-server-real.mjs',
      'audit:adapter-task-smoke': 'node scripts/adapter-task-smoke.mjs',
      'audit:credentials': 'node scripts/linux-credential-audit.mjs',
      clean: 'rm -rf dist',
    }),
    externalDependencies: Object.freeze({
      '@agentclientprotocol/sdk': '1.9.0',
      '@botiverse/oar': '0.159.1',
      '@earendil-works/chord': '1.9.1',
      '@earendil-works/pi-agent-core': '1.9.1',
      '@earendil-works/pi-ai': '1.9.1',
      '@earendil-works/pi-coding-agent': '1.9.1',
      '@earendil-works/pi-durable': '1.9.1',
      '@modelcontextprotocol/client': '2.4.0',
      'pi-subagents': '0.88.1',
      'pi-web-access': '0.47.0',
      typebox: '1.3.27',
      undici: '8.12.4',
      zod: '^4.6.6',
    }),
    devDependencies: Object.freeze({
      '@hono/node-server': '^2.1.6',
      '@juicesharp/rpiv-config': '2.15.0',
      '@juicesharp/rpiv-i18n': '2.15.0',
      esbuild: '0.28.2',
    }),
    tsup: Object.freeze({
      defineClientVersion: true,
      relayEntryCmdOnSuccess: true,
      useWorkspaceExternals: true,
      builds: Object.freeze([
        Object.freeze({
          platform: 'node',
          removeNodeProtocol: false,
          preserveSymlinks: true,
          noExternal: Object.freeze([/^@byok-sdk\//, '@botiverse/oar/suggested-versions']),
          entry: Object.freeze([
            'src/index.ts',
            'src/adapters/claude/claude-adapter.ts',
            'src/adapters/claude/npm-driver.ts',
            'src/adapters/codex/codex-adapter.ts',
            'src/adapters/codex/npm-driver.ts',
            'src/adapters/pi/pi-adapter.ts',
            'src/adapters/antigravity/agy-adapter.ts',
            'src/adapters/opencode/opencode-adapter.ts',
            'src/adapters/opencode/npm-driver.ts',
            'src/adapters/npm-reader-worker.ts',
            'src/adapters/npm-child-roles.ts',
            'src/adapters/opencode/relay-entry.mjs',
            'src/adapters/dsh/dsh-adapter.ts',
            'src/adapters/dsh/npm-driver.ts',
            'src/adapters/grok/grok-adapter.ts',
            'src/adapters/npm-acp/driver.ts',
            'src/adapters/npm-acp/relay-entry.ts',
            'src/adapters/pi/mcp-extension.ts',
            'src/testing/index.ts',
            'src/bin/pi-runtime-host.ts',
            'src/runtime/acp-terminal.ts',
          ]),
          external: Object.freeze([
            '#byok-npm-acp',
            '#byok-npm-child',
            '#byok-npm-claude',
            '#byok-npm-codex',
            '#byok-npm-dsh',
            '#byok-npm-opencode',
            '#byok-pi-runtime-host',
            '#byok-pi-todo-runtime',
            /^typebox(?:\/|$)/,
            'undici',
          ]),
        }),
        // Standalone Pi child extensions copied into isolated product asset roots without node_modules:
        // resolve workspace barrels to source so esbuild tree-shakes leaf modules cleanly with 0 non-node imports.
        Object.freeze({
          platform: 'node',
          outDir: 'dist/bin',
          removeNodeProtocol: false,
          preserveSymlinks: true,
          useWorkspaceExternals: false,
          inlineWorkspaceSource: true,
          noExternal: Object.freeze([/^@byok-sdk\//]),
          entry: Object.freeze([
            'src/bin/pi-subagent-gate.ts',
            'src/bin/pi-subagent-file-scope.ts',
          ]),
          external: Object.freeze([
            /^@earendil-works\//,
          ]),
        }),
      ]),
    }),
    vitest: Object.freeze({
      globalSetup: true,
      defineClientVersion: true,
      defineJournalWorker: '../device/scripts/journal-worker-source',
      selfAlias: Object.freeze([
        Object.freeze({ specifier: '@byok-sdk/platform', entry: '../platform/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/platform/internal', entry: '../platform/src/internal.ts' }),
        Object.freeze({ specifier: '@byok-sdk/runtime', entry: '../runtime/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/device', entry: '../device/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/device/internal/cli-control', entry: '../device/src/internal/cli-control.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker', entry: './src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/pi', entry: './src/adapters/pi/pi-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/claude', entry: './src/adapters/claude/claude-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/codex', entry: './src/adapters/codex/codex-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/agy', entry: './src/adapters/antigravity/agy-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/opencode', entry: './src/adapters/opencode/opencode-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/dsh', entry: './src/adapters/dsh/dsh-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/grok', entry: './src/adapters/grok/grok-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/testing', entry: './src/testing/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/cli', entry: '../cli/src/index.ts' }),
      ]),
      setupFiles: Object.freeze([
        '../device/src/__tests__/setup-device-credentials.ts',
        '../device/src/__tests__/setup-runtime-environment.ts',
        '../device/src/__tests__/setup-gate-root.ts',
      ]),
      maxWorkers: 4,
      testTimeout: 10000,
    }),
  }),

  device: Object.freeze({
    description: 'BYOK SDK device installation: identity, journal, admission, agent homes, skills, plugins, providers, memory, and MCP gateway',
    tsconfigLib: Object.freeze(['ES2024']),
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './host-layout': { types: './dist/host-layout.d.ts', import: './dist/host-layout.js' },
      './agent-memory': { types: './dist/agent-memory/index.d.ts', import: './dist/agent-memory/index.js' },
      './assertion-client': { types: './dist/assertion-client/index.d.ts', import: './dist/assertion-client/index.js' },
      './mcp-server': { types: './dist/mcp-server/index.d.ts', import: './dist/mcp-server/index.js' },
      './mcp-server/http': { types: './dist/mcp-server/http.d.ts', import: './dist/mcp-server/http.js' },
      './internal/cli-control': { types: './dist/internal/cli-control.d.ts', import: './dist/internal/cli-control.js' },
      './package.json': './package.json',
    }),
    imports: Object.freeze({
      '#byok-mcp-server': { types: './dist/mcp-server/index.d.ts', default: './dist/mcp-server/index.js' },
      '#byok-mcp-server-http': { types: './dist/mcp-server/http.d.ts', default: './dist/mcp-server/http.js' },
      '#byok-device-cli-control': { types: './dist/internal/cli-control.d.ts', default: './dist/internal/cli-control.js' },
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE', 'daemon-config.schema.json']),
    scripts: Object.freeze({
      ...DEFAULT_SCRIPTS,
      build: 'tsup && tsc -p tsconfig.build.json && node scripts/check-agent-memory-entry.mjs',
    }),
    externalDependencies: Object.freeze({
      '@modelcontextprotocol/client': '2.4.0',
      zod: '^4.6.6',
    }),
    devDependencies: Object.freeze({
      '@botiverse/oar': '0.159.1',
      '@byok-sdk/conformance': 'workspace:*',
      '@earendil-works/chord': '1.9.1',
      '@earendil-works/pi-ai': '1.9.1',
      '@earendil-works/pi-coding-agent': '1.9.1',
      '@hono/node-server': '^2.1.6',
      esbuild: '0.28.2',
    }),
    extraBarrelExports: Object.freeze({
      '': Object.freeze([
        'localStateRelocation',
        'LocalStateRelocationError',
        'LocalStateRelocationBusyError',
        'LocalStateRelocationIntegrityError',
        'LocalStateRelocationInput',
        'LocalStateRelocationLease',
      ]),
      'internal/cli-control': Object.freeze([
        'assertDaemonOwnerAvailable',
        'assertDaemonStoreQuiescent',
      ]),
    }),
    tsup: Object.freeze({
      defineJournalWorker: true,
      mcpHttpCorePlugin: true,
      deviceCliControlPlugin: true,
      builds: Object.freeze([
        Object.freeze({
          platform: 'node',
          removeNodeProtocol: false,
          sdkTreeshake: true,
          entry: Object.freeze([
            'src/index.ts',
            'src/host-layout.ts',
            'src/agent-memory/index.ts',
            'src/assertion-client/index.ts',
            'src/mcp-server/index.ts',
            'src/mcp-server/http.ts',
            'src/internal/cli-control.ts',
          ]),
          external: Object.freeze(['#byok-mcp-server', '#byok-mcp-server-http', '#byok-device-cli-control', '@earendil-works/pi-coding-agent']),
        }),
      ]),
    }),
    vitest: Object.freeze({
      globalSetup: true,
      defineClientVersion: true,
      defineJournalWorker: true,
      selfAlias: Object.freeze([
        Object.freeze({ specifier: '@byok-sdk/platform', entry: '../platform/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/platform/internal', entry: '../platform/src/internal.ts' }),
        Object.freeze({ specifier: '@byok-sdk/runtime', entry: '../runtime/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/device', entry: './src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/device/internal/cli-control', entry: './src/internal/cli-control.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker', entry: '../worker/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/pi', entry: '../worker/src/adapters/pi/pi-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/claude', entry: '../worker/src/adapters/claude/claude-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/codex', entry: '../worker/src/adapters/codex/codex-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/agy', entry: '../worker/src/adapters/antigravity/agy-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/opencode', entry: '../worker/src/adapters/opencode/opencode-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/dsh', entry: '../worker/src/adapters/dsh/dsh-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/grok', entry: '../worker/src/adapters/grok/grok-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/testing', entry: '../worker/src/testing/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/cli', entry: '../cli/src/index.ts' }),
      ]),
      setupFiles: Object.freeze([
        './src/__tests__/setup-device-credentials.ts',
        './src/__tests__/setup-runtime-environment.ts',
        './src/__tests__/setup-gate-root.ts',
      ]),
      maxWorkers: 4,
      testTimeout: 10000,
    }),
  }),

  host: Object.freeze({
    description: 'BYOK SDK host coordinator: Workers-portable HTTP application, runs, extensions, schedules, and Node loopback server',
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './node': { types: './dist/node.d.ts', import: './dist/node.js' },
      './experimental/saas-host': { types: './dist/experimental/saas-host.d.ts', import: './dist/experimental/saas-host.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: Object.freeze({
      ...DEFAULT_SCRIPTS,
      build: 'rm -rf dist && tsup && tsc -p tsconfig.build.json',
      dev: 'rm -rf dist && tsup --watch',
    }),
    externalDependencies: Object.freeze({
      '@hono/node-server': '^2.1.6',
      hono: '^5.0.0',
      zod: '^4.6.6',
    }),
    devDependencies: Object.freeze({
      '@byok-sdk/conformance': 'workspace:*',
      tsx: '^4.23.15',
    }),
    tsup: Object.freeze({
      builds: Object.freeze([
        // Workers-portable root and SaaS host entries (`platform: 'neutral'`).
        Object.freeze({
          platform: 'neutral',
          clean: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          entry: Object.freeze([
            'src/index.ts',
            'src/experimental/saas-host.ts',
            'src/execution-core/model.ts',
            'src/execution-core/submit.ts',
            'src/task-assertion.ts',
            'src/types.ts',
            'src/steer-control.ts',
          ]),
        }),
        // Node-only loopback listener, embedded SQLite server, and lazy image upload entry.
        Object.freeze({
          platform: 'node',
          clean: false,
          removeNodeProtocol: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          chunkNames: 'chunk-node-[hash]',
          sharedNeutralModules: Object.freeze([
            'execution-core/model.ts',
            'execution-core/submit.ts',
            'task-assertion.ts',
            'types.ts',
            'steer-control.ts',
          ]),
          lazyInputImageUploadPlugin: true,
          entry: Object.freeze(['src/node.ts', 'src/input-image-upload.ts']),
        }),
      ]),
    }),
    vitest: Object.freeze({
      globalSetup: true,
      selfAlias: Object.freeze([
        Object.freeze({ specifier: '@byok-sdk/host', entry: './src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/host/node', entry: './src/node.ts' }),
        Object.freeze({ specifier: '@byok-sdk/store', entry: '../store/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/store/internal', entry: '../store/src/internal.ts' }),
        Object.freeze({ specifier: '@byok-sdk/store/sqlite', entry: '../store/src/sqlite.ts' }),
      ]),
    }),
  }),

  'bot-collaboration': Object.freeze({
    description: 'BYOK SDK bot collaboration: Workers-portable turns, threads, rules, cards, dreams, routines, and views',
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './host-kit': { types: './dist/host-kit.d.ts', import: './dist/host-kit.js' },
      './rules': { types: './dist/rules/index.d.ts', import: './dist/rules/index.js' },
      './testing': { types: './dist/testing.d.ts', import: './dist/testing.js' },
      './testing/host': { types: './dist/testing-host.d.ts', import: './dist/testing-host.js' },
      './node': { types: './dist/node.d.ts', import: './dist/node.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE']),
    scripts: Object.freeze({
      ...DEFAULT_SCRIPTS,
      build: 'rm -rf dist && tsup && tsc -p tsconfig.build.json',
      dev: 'rm -rf dist && tsup --watch',
    }),
    externalDependencies: Object.freeze({}),
    tsconfigBuildExclude: Object.freeze(['src/submit-result-measurement/**']),
    peerDependencies: Object.freeze({
      '@byok-sdk/device': 'workspace:*',
      '@byok-sdk/platform': 'workspace:*',
      '@byok-sdk/runtime': 'workspace:*',
      '@byok-sdk/worker': 'workspace:*',
      '@hono/node-server': '^2.1.6',
    }),
    peerDependenciesMeta: Object.freeze({
      '@byok-sdk/device': Object.freeze({ optional: true }),
      '@byok-sdk/platform': Object.freeze({ optional: true }),
      '@byok-sdk/runtime': Object.freeze({ optional: true }),
      '@byok-sdk/worker': Object.freeze({ optional: true }),
      '@hono/node-server': Object.freeze({ optional: true }),
    }),
    devDependencies: Object.freeze({
      '@byok-sdk/device': 'workspace:*',
      '@byok-sdk/example-host-execution-core': 'workspace:*',
      '@byok-sdk/platform': 'workspace:*',
      '@byok-sdk/runtime': 'workspace:*',
      '@byok-sdk/worker': 'workspace:*',
      '@hono/node-server': '^2.1.6',
      '@types/node': '^24',
      typescript: '^7.0.2',
      vitest: '^5.1.0',
    }),
    tsup: Object.freeze({
      builds: Object.freeze([
        // Portable entries must load cleanly on Cloudflare Workers (`platform: 'neutral'`).
        // Error/contract modules shared with `./node` are built as neutral entries with
        // splitting so `instanceof` sees a single constructor across all subpaths.
        Object.freeze({
          platform: 'neutral',
          clean: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          entry: Object.freeze([
            'src/index.ts',
            'src/host-kit.ts',
            'src/rules/index.ts',
            'src/testing.ts',
            'src/adapter-steps.ts',
            'src/commit.ts',
            'src/compaction.ts',
            'src/migration.ts',
            'src/retention.ts',
            'src/routines.ts',
            'src/topology.ts',
            'src/rules/cancel.ts',
            'src/rules/commands.ts',
            'src/rules/team.ts',
            'src/rules/threads.ts',
          ]),
        }),
        // Node-only SQLite ledger host (`BotCollaboration`, `connectPersonalHostBot`, `inspectLedger`)
        // and local L test Host entries.
        Object.freeze({
          platform: 'node',
          clean: false,
          removeNodeProtocol: false,
          splitting: true,
          chunkSideEffectTreeshake: true,
          chunkNames: 'chunk-node-[hash]',
          sharedNeutralModules: Object.freeze([
            'adapter-steps.ts',
            'commit.ts',
            'compaction.ts',
            'migration.ts',
            'retention.ts',
            'routines.ts',
            'topology.ts',
            'rules/cancel.ts',
            'rules/commands.ts',
            'rules/team.ts',
            'rules/threads.ts',
          ]),
          entry: Object.freeze(['src/node.ts', 'src/testing-host.ts']),
          external: Object.freeze([
            '@byok-sdk/device',
            '@byok-sdk/platform',
            '@byok-sdk/runtime',
            '@byok-sdk/worker',
            '@hono/node-server',
          ]),
        }),
      ]),
    }),
    vitest: Object.freeze({
      dir: 'src',
      globalSetup: true,
      maxWorkers: 1,
      testTimeout: 30000,
      hookTimeout: 10000,
    }),
  }),

  cli: Object.freeze({
    description: 'BYOK SDK CLI executable: headless daemon composition, default drivers, diagnostics, lifecycle, and packaging helpers',
    tsconfigLib: Object.freeze(['ES2024']),
    bin: Object.freeze({
      'byok-agent': './dist/bin/byok-agent.js',
      'byok-agent-message-mcp': './dist/bin/byok-agent-message-mcp.js',
      'byok-agent-result-mcp': './dist/bin/byok-agent-result-mcp.js',
      'byok-agent-memory-mcp': './dist/bin/byok-agent-memory-mcp.js',
      'byok-pi-durable': './dist/bin/byok-pi-durable.js',
      'byok-pi-prepared': './dist/bin/byok-pi-prepared.js',
      'byok-pi-rpc': './dist/bin/byok-pi-rpc.js',
      'byok-pi-provider-launcher': './dist/bin/pi-provider-launcher.js',
    }),
    exports: Object.freeze({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './packaging': { types: './dist/adapters/packaging.d.ts', import: './dist/adapters/packaging.js' },
      './package.json': './package.json',
    }),
    files: Object.freeze(['dist', 'README.md', 'LICENSE', 'upgrade-manifest.json', 'upgrade-history']),
    scripts: Object.freeze({
      ...DEFAULT_SCRIPTS,
      build: 'rm -rf dist && tsup && tsc -p tsconfig.build.json',
      dev: 'rm -rf dist && tsup --watch',
    }),
    externalDependencies: Object.freeze({
      zod: '^4.6.6',
    }),
    optionalDependencies: Object.freeze({
      koffi: '3.3.7',
    }),
    devDependencies: Object.freeze({
      '@earendil-works/chord': '1.9.1',
      '@earendil-works/pi-coding-agent': '1.9.1',
      '@hono/node-server': '^2.1.6',
      esbuild: '0.28.2',
    }),
    tsup: Object.freeze({
      defineClientVersion: true,
      thinPiBinHelperPlugin: true,
      builds: Object.freeze([
        Object.freeze({
          platform: 'node',
          removeNodeProtocol: false,
          sdkTreeshake: true,
          entry: Object.freeze([
            'src/index.ts',
            'src/adapters/packaging.ts',
            'src/bin/byok-agent.ts',
            'src/bin/byok-pi-durable.ts',
            'src/bin/byok-pi-prepared.ts',
            'src/bin/byok-pi-rpc.ts',
          ]),
        }),
        // A task or a Pi session starts a new process for each of these. An import of a package root
        // would load the whole daemon first, so each one carries the code that it uses.
        Object.freeze({
          platform: 'node',
          removeNodeProtocol: false,
          sdkTreeshake: true,
          outDir: 'dist/bin',
          workspaceSources: true,
          noExternal: Object.freeze([/^@byok-sdk\//]),
          external: Object.freeze(['koffi']),
          entry: Object.freeze([
            'src/bin/byok-agent-message-mcp.ts',
            'src/bin/byok-agent-result-mcp.ts',
            'src/bin/byok-agent-memory-mcp.ts',
            'src/bin/byok-agent-memory-describe.ts',
            'src/bin/pi-provider-launcher.ts',
          ]),
        }),
      ]),
    }),
    vitest: Object.freeze({
      globalSetup: true,
      defineClientVersion: true,
      defineJournalWorker: '../device/scripts/journal-worker-source',
      selfAlias: Object.freeze([
        Object.freeze({ specifier: '@byok-sdk/platform', entry: '../platform/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/platform/internal', entry: '../platform/src/internal.ts' }),
        Object.freeze({ specifier: '@byok-sdk/runtime', entry: '../runtime/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/device', entry: '../device/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/device/internal/cli-control', entry: '../device/src/internal/cli-control.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker', entry: '../worker/src/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/pi', entry: '../worker/src/adapters/pi/pi-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/claude', entry: '../worker/src/adapters/claude/claude-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/codex', entry: '../worker/src/adapters/codex/codex-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/agy', entry: '../worker/src/adapters/antigravity/agy-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/opencode', entry: '../worker/src/adapters/opencode/opencode-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/dsh', entry: '../worker/src/adapters/dsh/dsh-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/grok', entry: '../worker/src/adapters/grok/grok-adapter.ts' }),
        Object.freeze({ specifier: '@byok-sdk/worker/testing', entry: '../worker/src/testing/index.ts' }),
        Object.freeze({ specifier: '@byok-sdk/cli', entry: './src/index.ts' }),
      ]),
      setupFiles: Object.freeze([
        '../device/src/__tests__/setup-device-credentials.ts',
        '../device/src/__tests__/setup-runtime-environment.ts',
        '../device/src/__tests__/setup-gate-root.ts',
      ]),
      maxWorkers: 4,
      testTimeout: 10000,
    }),
  }),
});

/**
 * Modules whose contents have been hand-ported to their Stage E `new shape` API.
 * `migrate.mjs` will NEVER modify any file listed here (or any file containing the
 * `// @stage-e-hand-ported` marker) on re-runs after `git merge main`.
 */
export const handPortedModules = Object.freeze([
  'examples/desktop-bot-app/src/bridge/domains/thread.ts',
  'examples/desktop-bot-app/src/host/autonomy/view.ts',
  'examples/desktop-bot-app/src/host/connect/phone-sanitize.ts',
  'examples/desktop-bot-app/src/host/connect/remote-onboarding.ts',
  'examples/desktop-bot-app/src/host/connectors/local-report-save.test.ts',
  'examples/desktop-bot-app/src/host/connectors/local-report-save.ts',
  'examples/desktop-bot-app/src/host/conversation/card-types.ts',
  'examples/desktop-bot-app/src/host/conversation/cards.test.ts',
  'examples/desktop-bot-app/src/host/conversation/cards.ts',
  'examples/desktop-bot-app/src/host/conversation/create-bot.ts',
  'examples/desktop-bot-app/src/host/conversation/service.ts',
  'examples/desktop-bot-app/src/host/conversation/view.ts',
  'examples/desktop-bot-app/src/host/domains.ts',
  'examples/desktop-bot-app/src/host/channels/conflict-check.ts',
  'examples/desktop-bot-app/src/host/channels/decisions.test.ts',
  'examples/desktop-bot-app/src/host/channels/decisions.ts',
  'examples/desktop-bot-app/src/host/im-adapter/channel-contract.test.ts',
  'examples/desktop-bot-app/src/host/k8/conversation.test.ts',
  'examples/desktop-bot-app/src/host/k8/conversation.ts',
  'examples/desktop-bot-app/src/host/k8/domain.ts',
  'examples/desktop-bot-app/src/host/plugins/creator-protocol.ts',
  'examples/desktop-bot-app/src/host/plugins/creator.ts',
  'examples/desktop-bot-app/src/host/routines/grants.ts',
  'examples/desktop-bot-app/src/host/rules/rules.test.ts',
  'examples/desktop-bot-app/src/host/rules/service.ts',
  'examples/desktop-bot-app/src/host/store/types.ts',
  'examples/desktop-bot-app/src/host/threads/project.ts',
  'examples/desktop-bot-app/src/host/watch/service.ts',
  'examples/host-execution-core/src/retention.test.ts',
  'examples/host-execution-core/src/switch-dump.test.ts',
  'examples/hosted-bot-collaboration-worker/src/sealed.test.ts',
  'examples/hosted-bot-collaboration-worker/src/worker.test-support.ts',
  'examples/hosted-bot-collaboration/src/cards.test.ts',
  'examples/hosted-bot-collaboration/src/compaction.test.ts',
  'examples/hosted-bot-collaboration/src/due.test.ts',
  'examples/hosted-bot-collaboration/src/entry.test.ts',
  'examples/hosted-bot-collaboration/src/entry.ts',
  'examples/hosted-bot-collaboration/src/index.ts',
  'examples/hosted-bot-collaboration/src/intents.ts',
  'examples/hosted-bot-collaboration/src/memory-subject.test-support.ts',
  'examples/hosted-bot-collaboration/src/messages.ts',
  'examples/hosted-bot-collaboration/src/postgres.test-support.ts',
  'examples/hosted-bot-collaboration/src/reconcile.test.ts',
  'examples/hosted-bot-collaboration/src/reconcile.ts',
  'examples/hosted-bot-collaboration/src/retention.ts',
  'examples/hosted-bot-collaboration/src/routine-contract.test.ts',
  'examples/hosted-bot-collaboration/src/row-store.test.ts',
  'examples/hosted-bot-collaboration/src/sealed-routines.test.ts',
  'examples/hosted-bot-collaboration/src/sender.ts',
  'examples/hosted-bot-collaboration/src/store.test.ts',
  'examples/hosted-bot-collaboration/src/store.ts',
  'examples/hosted-bot-collaboration/src/switch-export.test.ts',
  'examples/hosted-bot-collaboration/src/switch.test.ts',
  'packages/bot-collaboration/src/__tests__/r1b-turn-compaction.test.ts',
  'packages/bot-collaboration/src/compaction.test.ts',
  'packages/bot-collaboration/src/row-codec.ts',
]);

/**
 * Public barrel files maintained manually after per-package `new shape` review PRs.
 * `migrate.mjs` will NEVER overwrite any barrel listed here (or any barrel containing
 * the `// @stage-e-manual-barrel` marker).
 */
export const manualBarrels = Object.freeze([
  'packages/bot-collaboration/src/index.ts',
  'packages/device/src/internal/cli-control.ts',
  'packages/host/src/index.ts',
  'packages/host/src/node.ts',
  'packages/runtime/src/index.ts',
]);

export const HAND_PORTED_PRAGMA = '@stage-e-hand-ported';
export const MANUAL_BARREL_PRAGMA = '@stage-e-manual-barrel';

export const defaultPlan = Object.freeze({
  OLD_PACKAGES,
  TARGET_PACKAGES,
  KEPT_PRODUCT_PACKAGES,
  PRIVATE_PACKAGES,
  DISSOLVED_PACKAGE_CONFIG_FILES,
  typescriptDirections,
  collisionRenames,
  productRelocations,
  assetMoves,
  testOverrides,
  renameResolution,
  oldEntrySubpathDefaults,
  crossPackagePrivateImports,
  fileSubpathRules,
  packageTemplates,
  handPortedModules,
  manualBarrels,
});
