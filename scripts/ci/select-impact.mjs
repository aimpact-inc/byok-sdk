import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyReviewedContent, changedApiOwners, publicManifests } from './reviewed-content.mjs';
import { documentationChecks } from './documentation-checks.mjs';
import { resolveScriptChecks, scriptTestInputs } from './script-test-inputs.mjs';

// The golden description moved to README.md (#2284), so api-surface/ holds only
// generated files. Only the deletion of this one path is reviewed.
const RETIRED_API_SURFACE_README = 'api-surface/README.md';

// #3071: retired ui-runtime and live-activity-host paths; a PR that deletes them still lists them.
const RETIRED_UI_RUNTIME_FILES = new Set([
  'api-surface/ui-runtime.d.ts',
  'examples/live-activity-host/README.md',
  'examples/live-activity-host/package.json',
  'examples/live-activity-host/src/__tests__/fix-timeline-redaction.test.ts',
  'examples/live-activity-host/src/__tests__/host.test.ts',
  'examples/live-activity-host/src/index.ts',
  'examples/live-activity-host/tsconfig.build.json',
  'examples/live-activity-host/tsconfig.json',
  'examples/live-activity-host/tsup.config.ts',
  'packages/ui-runtime/LICENSE',
  'packages/ui-runtime/README.md',
  'packages/ui-runtime/package.json',
  'packages/ui-runtime/src/__tests__/approval-timeline.test.ts',
  'packages/ui-runtime/src/__tests__/constraints.test.ts',
  'packages/ui-runtime/src/__tests__/fix-timeline-redaction.test.ts',
  'packages/ui-runtime/src/__tests__/timeline.test.ts',
  'packages/ui-runtime/src/__tests__/todo-progress.test.ts',
  'packages/ui-runtime/src/approval-timeline.ts',
  'packages/ui-runtime/src/approval-types.ts',
  'packages/ui-runtime/src/index.ts',
  'packages/ui-runtime/src/timeline-rules.ts',
  'packages/ui-runtime/src/timeline.ts',
  'packages/ui-runtime/src/todo-progress.ts',
  'packages/ui-runtime/src/types.ts',
  'packages/ui-runtime/tsconfig.build.json',
  'packages/ui-runtime/tsconfig.json',
  'packages/ui-runtime/tsup.config.ts',
  'tests/unit/registry-readback-ui-runtime.test.ts',
]);

// #1316: the archived upgrade manifests, one exact path each.
const UPGRADE_HISTORY_FILES = new Set(['0.31.0-0.32.0', '0.32.0-0.33.0', '0.33.0-0.34.0', '0.34.0-0.35.0', '0.35.0-0.36.0', '0.36.0-0.37.0', '0.37.0-0.38.0', '0.38.0-0.39.0', '0.39.0-0.40.0', '0.40.0-0.41.0', '0.41.0-0.42.0', '0.42.0-0.43.0', '0.43.0-0.44.0', '0.44.0-0.44.1', '0.44.1-0.45.0', '0.45.0-0.45.1', '0.45.1-0.46.0', '0.46.0-0.46.1', '0.46.1-0.47.0', '0.47.0-0.47.1', '0.47.1-0.48.0', '0.48.0-0.49.0', '0.49.0-0.50.0', '0.50.0-0.51.0', '0.51.0-0.52.0', '0.52.0-0.53.0', '0.53.0-0.54.0', '0.54.0-0.55.0', '0.55.0-0.56.0'].map(name => `packages/client/upgrade-history/${name}.json`));

// Reviewed workspace graph; the contract test detects manifest drift.
export const workspaceGraph = {
  "examples/basic": {
    "name": "@byok-sdk/example-basic",
    "dependencies": [
      "@byok-sdk/client",
      "@byok-sdk/core",
      "@byok-sdk/protocol",
      "@byok-sdk/server"
    ]
  },
  "examples/byok-mcp-server": {
    "name": "@byok-sdk/example-byok-mcp-server",
    "dependencies": [
      "@byok-sdk/client",
      "@byok-sdk/core",
      "@byok-sdk/example-host-execution-core",
      "@byok-sdk/protocol",
      "@byok-sdk/server",
      "@byok-sdk/testkit"
    ]
  },
  "examples/codex-interaction-host": {
    "name": "@byok-sdk/example-codex-interaction-host",
    "dependencies": [
      "@byok-sdk/client"
    ]
  },
  "examples/desktop-bot-app": {
    "name": "@byok-sdk/example-desktop-bot-app",
    "dependencies": [
      "@byok-sdk/bot-collaboration",
      "@byok-sdk/client",
      "@byok-sdk/core",
      "@byok-sdk/keys",
      "@byok-sdk/market-data",
      "@byok-sdk/protocol",
      "@byok-sdk/server",
      "@byok-sdk/watch-worker"
    ]
  },
  "examples/host-execution-core": {
    "name": "@byok-sdk/example-host-execution-core",
    "dependencies": [
      "@byok-sdk/client",
      "@byok-sdk/cloud",
      "@byok-sdk/core",
      "@byok-sdk/protocol",
      "@byok-sdk/server"
    ]
  },
  "examples/hosted-bot-collaboration": {
    "name": "@byok-sdk/example-hosted-bot-collaboration",
    "dependencies": [
      "@byok-sdk/bot-collaboration",
      "@byok-sdk/client",
      "@byok-sdk/cloud",
      "@byok-sdk/cloud-dataplane",
      "@byok-sdk/core",
      "@byok-sdk/example-host-execution-core",
      "@byok-sdk/protocol",
      "@byok-sdk/server"
    ]
  },
  "examples/hosted-bot-collaboration-worker": {
    "name": "@byok-sdk/example-hosted-bot-collaboration-worker",
    "dependencies": [
      "@byok-sdk/bot-collaboration",
      "@byok-sdk/client",
      "@byok-sdk/cloud",
      "@byok-sdk/cloud-dataplane",
      "@byok-sdk/core",
      "@byok-sdk/example-host-execution-core",
      "@byok-sdk/example-hosted-bot-collaboration",
      "@byok-sdk/server"
    ]
  },
  "examples/packaging": {
    "name": "@byok-sdk/example-packaging",
    "dependencies": [
      "@byok-sdk/client",
      "@byok-sdk/keys",
      "@byok-sdk/server"
    ]
  },
  "examples/salesko-connector-broker": {
    "name": "@byok-sdk/example-salesko-connector-broker",
    "dependencies": [
      "@byok-sdk/keys"
    ]
  },
  "examples/service-upgrade": {
    "name": "@byok-sdk/example-service-upgrade",
    "dependencies": ["@byok-sdk/client", "@byok-sdk/server"]
  },
  "packages/bot-collaboration": {
    "name": "@byok-sdk/bot-collaboration",
    "dependencies": [
      "@byok-sdk/client",
      "@byok-sdk/cloud",
      "@byok-sdk/core",
      "@byok-sdk/example-host-execution-core",
      "@byok-sdk/protocol",
      "@byok-sdk/server"
    ]
  },
  "packages/client": {
    "name": "@byok-sdk/client",
    "dependencies": [
      "@byok-sdk/core",
      "@byok-sdk/protocol",
      "@byok-sdk/server"
    ]
  },
  "packages/cloud": {
    "name": "@byok-sdk/cloud",
    "dependencies": [
      "@byok-sdk/core",
      "@byok-sdk/protocol"
    ]
  },
  "packages/cloud-dataplane": {
    "name": "@byok-sdk/cloud-dataplane",
    "dependencies": [
      "@byok-sdk/cloud",
      "@byok-sdk/conformance",
      "@byok-sdk/core",
      "@byok-sdk/protocol"
    ]
  },
  "packages/conformance": {
    "name": "@byok-sdk/conformance",
    "dependencies": [
      "@byok-sdk/cloud",
      "@byok-sdk/core",
      "@byok-sdk/protocol",
      "@byok-sdk/testkit"
    ]
  },
  "packages/core": {
    "name": "@byok-sdk/core",
    "dependencies": []
  },
  "packages/keys": {
    "name": "@byok-sdk/keys",
    "dependencies": [
      "@byok-sdk/core"
    ]
  },
  "packages/market-data": {
    "name": "@byok-sdk/market-data",
    "dependencies": []
  },
  "packages/protocol": {
    "name": "@byok-sdk/protocol",
    "dependencies": []
  },
  "packages/server": {
    "name": "@byok-sdk/server",
    "dependencies": [
      "@byok-sdk/cloud",
      "@byok-sdk/conformance",
      "@byok-sdk/core",
      "@byok-sdk/protocol"
    ]
  },
  "packages/testkit": {
    "name": "@byok-sdk/testkit",
    "dependencies": [
      "@byok-sdk/core",
      "@byok-sdk/protocol"
    ]
  },
  "packages/watch-worker": {
    "name": "@byok-sdk/watch-worker",
    "dependencies": [
      "@byok-sdk/core",
      "@byok-sdk/protocol"
    ]
  }
};

export const knownFamilies = Object.freeze([
  'build-test', 'macos-client', 'agent-memory-export-linux', 'agent-memory-helper-non-darwin', 'agent-memory-helper',
  'execution-recovery-native', 'adapter-lifecycle-smoke', 'dataplane',
  'windows-client', 'packageability-smoke', 'packaging-consistency', 'npm-release-pack',
  'release-pack-migrate', 'service-upgrade-smoke', 'linux-systemd-smoke', 'windows-service-smoke', 'ipc-smoke', 'credential-isolation-audit',
  'agy-real-windows', 'opencode-real-windows', 'runtime-contract', 'desktop',
]);
// A routine PR selects a platform family only when it changes a path that the
// family owns: its tests, smoke scripts and the source they qualify. Package
// membership alone never selects a platform family; the Linux targeted job
// runs the complete owning and dependent workspace suites, and explicit
// release validation runs every family. The contract test reads each family
// job in ci.yml and checks that a change to each test file and script it runs
// selects that family.
export const familyOwners = Object.freeze({
  'agent-memory-export-linux': [
    /^examples\/host-execution-core\/src\/fixtures\/memory-restore-crash\.ts$/,
    // #1106: the K4 memory source now lives in the server execution core.
    /^packages\/server\/src\/execution-core\/memory(?:-restore)?\.ts$/,
    /^examples\/host-execution-core\/src\/memory-restore\.test\.ts$/,
    /^examples\/host-execution-core\/src\/memory-linux\.test\.ts$/,
    /^packages\/client\/src\/daemon\/agent-memory-(?:export|filesystem|fs-helper)\.ts$/,
    /^packages\/client\/src\/__tests__\/agent-memory-export[^/]*$/,
  ],
  'agent-memory-helper-non-darwin': [
    /^packages\/client\/native\/agent-memory-fs\//,
    /^packages\/client\/scripts\/[a-z-]*agent-memory-helper[a-z-]*\.mjs$/,
    /^scripts\/release\/agent-memory-helper-source\.test\.mjs$/,
  ],
  'agent-memory-helper': [
    /^packages\/client\/native\/agent-memory-fs\//,
    /^packages\/client\/scripts\/[a-z-]*agent-memory[a-z-]*\.mjs$/,
    /^scripts\/release\/agent-memory-helper-source\.test\.mjs$/,
    /^packages\/client\/src\/(?:agent-memory\/|agent-home|daemon\/(?:agent-memory|resolve-agent-memory)|util\/agent-memory-helper)/,
    /^packages\/client\/src\/__tests__\/(?:agent-memory|agent-home-directory-barrier|daemon-conn-hello-capabilities)[^/]*$/,
    // daemon-conn-hello-capabilities' win32 branch spawns through this fixture; only this Windows leg runs it.
    /^packages\/client\/src\/__tests__\/fixtures\/script-command\.ts$/,
    // #605 W5: the power-cut harness modules live in their own directory.
    /^packages\/client\/src\/__tests__\/agent-memory-powercut\//,
  ],
  'execution-recovery-native': [
    /^packages\/client\/src\/(?:daemon\/journal|util\/sqlite-support\.ts)/,
    /^packages\/client\/src\/__tests__\/(?:execution-recovery|journal-sqlite)[^/]*$/,
    // #2354: the fixture entries execution-recovery-kill.test.ts compiles with
    // `bun build --compile`, and the test-side modules they or the test import,
    // feed the compiled execution-recovery job, so changing them selects it too.
    /^packages\/client\/src\/__tests__\/(?:fixtures\/(?:execution-recovery-daemon|execution-recovery-cloud|lifecycle-barrier|runtime-env|execution-scratch)|support\/cleanup-retry)\.ts$/,
    /^packages\/client\/vendor\/oar\/[a-f0-9]{7,40}\/(?:runtimes|shared)\//,
  ],
  'adapter-lifecycle-smoke': [
    /^packages\/client\/src\/(?:adapters|runtime)\//,
    /^packages\/client\/vendor\/oar\/[a-f0-9]{7,40}\/(?:runtimes|shared)\//,
    /^packages\/client\/scripts\/adapter-task-smoke\.mjs$/,
    /^examples\/host-execution-core\//,
    /^packages\/bot-collaboration\//,
    // #1106: the K4 source the K4 Windows qualification runs against.
    /^packages\/server\/src\/execution-core\//,
    /^examples\/basic\/goal-btw\.test-support\.ts$/,
    /^scripts\/ci\/run-windows-bot-tests\.mjs$/,
    /^packages\/keys\/src\/(?:windows-credential-custody[^/]*|(?:windows-credential-manager|device-sealing-key|sealed-provisioning|pi-provider-launcher-core|provider-profile|provider-profile-binding|secret-store|secret-value|sqlite-profile-store|command-runner)\.ts)$/,
  ],
  'windows-client': [
    // #2286: an existing journal past MAX_PATH reopened through the read-only check and the writable open.
    /^packages\/(?:client\/src\/(?:__tests__\/journal-sqlite-path\.test\.ts|util\/sqlite-support\.ts|daemon\/journal\/sqlite-journal\.ts)|core\/src\/sqlite-node\.ts)$/,
    // Runtime PATH detection is exercised on Windows, including native and batch candidates.
    /^packages\/client\/src\/(?:adapters\/(?:runtime-invocation\.ts|antigravity\/resolve-bin\.ts|opencode\/resolve-bin\.ts)|__tests__\/runtime-executable-detection\.test\.ts)$/,
    /^packages\/client\/src\/daemon\/(?:auth-manager|daemon-lifecycle|daemon-record)\.ts$/,
    /^packages\/client\/src\/(?:util\/(?:secure-dir|atomic-write|fold-name-aliases|daemon-owner)\.ts|diagnostics\/|bin\/commands\/)/,
    /^packages\/client\/src\/__tests__\/(?:secure-dir|diagnostics|support-bundle|daemon-auth|daemon-stop-shutdown-parity|service-enrollment-handover|local-state-relocation|agent-home-contract)[^/]*$/,
    // #1165: service enrollment's handover on a named-pipe control endpoint.
    /^packages\/client\/src\/daemon\/(?:control-server|create-daemon\/(?:control-methods|lifecycle|start-run|start))\.ts$/,
    // #738: the Agent-home file write crash test, its child process and the code it qualifies.
    /^packages\/client\/src\/(?:agent-home\.ts|__tests__\/(?:fixtures\/)?agent-home-write-file[^/]*)$/,
    // #1423: the file-scope guard on win32, the code it qualifies and the suites the job runs.
    /^packages\/client\/src\/(?:file-scope-[^/]+\.ts|tool-authorization\.ts|daemon\/task-runner\/file-scope-admission\.ts)$/,
    /^packages\/client\/src\/__tests__\/(?:file-scope-(?:guard|policy|launch|tool-approval|discovery-tools)|pi-scoped-file-tools)\.test\.ts$/,
    // #1317: the win32 runtime environment base and the suite that reads the real registry.
    /^packages\/client\/src\/(?:runtime\/environment\.ts|(?:login-shell-environment|windows-logon-registry)\.ts|__tests__\/environment\.test\.ts)$/,
    // The reserved MCP context file on win32: the writer, the scratch ACL it relies on and the suite.
    /^packages\/client\/src\/(?:daemon\/task-runner\/mcp-contexts\.ts|daemon\/retention\/scratch\.ts|__tests__\/task-assertion-broker\.test\.ts)$/,
    // #1710: the Pi host payload forms and the projection ACL on win32, with the code they qualify.
    /^packages\/client\/src\/__tests__\/(?:pi-host-payload|pi-runtime-launch)\.test\.ts$/,
    /^packages\/client\/src\/(?:adapters\/pi\/runtime-launch|adapters\/win32-job-object|sdk-native-assets-runtime)\.ts$/,
  ],
  // The real agy run on Windows, its contract suite and the code it qualifies.
  'agy-real-windows': [
    /^packages\/client\/src\/adapters\/(?:antigravity\/|agent-persona\.ts$)/,
    /^packages\/client\/src\/runtime\/acp-session-runtime\.(?:js|d\.ts)$/,
    /^packages\/client\/src\/__tests__\/runtime-contract\/(?:agy\.contract|contract|loopback)\.ts$/,
    /^packages\/client\/vendor\/oar\/[a-f0-9]{7,40}\/(?:runtimes\/antigravity|shared\/acp)\//,
    /^scripts\/ci\/runtime-contract-install(?:\.test)?\.mjs$/,
  ],
  // #1593: the OpenCode runtime contract on Windows, its lifecycle cases and the code it qualifies.
  'opencode-real-windows': [
    /^packages\/client\/src\/adapters\/opencode\//,
    /^packages\/client\/src\/adapters\/agent-persona\.ts$/,
    /^packages\/client\/src\/runtime\/acp-session-runtime\.(?:js|d\.ts)$/,
    // The shared spawn, environment, ownership and cleanup code the adapter runs on.
    /^packages\/client\/src\/runtime\/(?:environment|owned-line-process|owned-terminal-process)\.ts$/,
    /^packages\/client\/src\/runtime\/oar-process-tree\.(?:js|d\.ts)$/,
    /^packages\/client\/src\/adapters\/(?:runtime-invocation|runtime-executable|detect-outcome)\.ts$/,
    /^packages\/client\/src\/(?:runtime-failure|runtime-version-policy|login-shell-environment|windows-logon-registry)\.ts$/,
    /^packages\/client\/src\/util\/(?:async-queue|jsonl-lines)\.ts$/,
    /^packages\/client\/src\/__tests__\/runtime-contract\/(?:opencode[12]\.contract|opencode-contract|contract|loopback)\.ts$/,
    /^packages\/client\/vendor\/oar\/[a-f0-9]{7,40}\/(?:runtimes\/opencode|shared\/acp)\//,
    /^scripts\/ci\/runtime-contract-install(?:\.test)?\.mjs$/,
  ],
  'packageability-smoke': [
    /^examples\/packaging\//,
    /^templates\/packaging\//,
    /^packages\/client\/native\/agent-memory-fs\//,
    /^packages\/client\/src\/(?:sdk-native-assets|sdk-reserved-helper-host|lifecycle\/sdk-reserved-helper-command)/,
    /^packages\/client\/scripts\/single-file-sdk-helper-smoke\.mjs$/,
    /^packages\/server\/src\/(?:__tests__\/)?loopback[^/]*$/,
    /^examples\/byok-mcp-server\/src\/loopback[^/]*$/,
  ],
  // #1104: the embedded Host bundled as ESM, CJS and SEA on each OS, and the SDK bundle and asset code it qualifies.
  'packaging-consistency': [
    /^examples\/packaging\/(?:embedded-host-(?:fixture\.ts|smoke\.mjs)|bundle-import-meta\.test\.ts)$/,
    /^packages\/client\/src\/(?:adapters\/packaging|sdk-native-assets|sdk-reserved-helper-host|sdk-distribution-bins|lifecycle\/sdk-reserved-helper-command)\b/,
    /^packages\/client\/src\/adapters\/pi\/(?:(?:runtime-assets|todo-locale-assets|client-manifest)\.ts|jiti-seed\.mjs)$/,
    /^packages\/keys\/src\/pi-provider-launcher-core\.ts$/,
  ],
  // #1804: the private desktop example; its lane builds the NSH Mixed app and runs its Host, bridge and package checks.
  desktop: [
    /^examples\/desktop-bot-app\//,
    /^scripts\/ci\/nsh-appimage-smoke\.mjs$/,
    /^scripts\/ci\/install-nextest(?:\.test)?\.mjs$/,
    /^\.config\/nextest\.toml$/,
  ],
  'service-upgrade-smoke': [
    /^packages\/client\/src\/__tests__\/lifecycle-installation\.test\.ts$/,
    /^examples\/service-upgrade\//,
    /^templates\/service\//,
    /^packages\/client\/src\/lifecycle\//,
    /^packages\/client\/src\/bin\/(?:byok-agent|commands\/(?:service|upgrade))\.ts$/,
    /^packages\/client\/src\/daemon\/control-client\.ts$/,
    /^packages\/client\/src\/(?:daemon\/owned-process-ledger|util\/daemon-owner)\.ts$/,
    /^packages\/client\/src\/(?:diagnostics\/store-compatibility|adapters\/packaging)\.ts$/,
    // #1366: operational health hardens storeDir through ensureSecureDir.
    /^packages\/client\/src\/daemon\/operational-health\.ts$/,
  ],
  'linux-systemd-smoke': [
    /^templates\/service\/systemd\//,
    /^packages\/client\/src\/(?:lifecycle\/|util\/(?:secure-dir|exec-runner|path-mutation-gate)\.ts$)/,
  ],
  'windows-service-smoke': [
    /^templates\/service\/winsw\//,
    /^packages\/client\/src\/(?:lifecycle\/|util\/(?:secure-dir|exec-runner)\.ts$)/,
    // #1165: the control socket check pairs, queries and unpairs a WinSW
    // service daemon through service enrollment's handover to normal startup.
    /^packages\/client\/src\/daemon\/(?:control-server|create-daemon\/(?:control-methods|lifecycle|start-run|start))\.ts$/,
    /^packages\/client\/src\/bin\/commands\/unpair\.ts$/,
    /^packages\/client\/src\/daemon\/control-client\.ts$/,
    /^packages\/client\/scripts\/control-socket-check\.mjs$/,
    /^packages\/client\/src\/daemon\/operational-health\.ts$/,
  ],
  'ipc-smoke': [
    /^packages\/client\/src\/daemon\/(?:control-protocol|control-server|device-credential-provider|device-credential-store)\.ts$/,
    /^packages\/client\/src\/(?:daemon\/control-client|util\/atomic-write)\.ts$/,
    /^packages\/client\/src\/__tests__\/device-credential-store[^/]*$/,
    /^packages\/client\/scripts\/(?:ipc-smoke|control-socket-check)\.mjs$/,
  ],
  // #1103: the runtime contract suite against each qualified runtime CLI, the
  // adapter and runtime code it qualifies, and its installer.
  'runtime-contract': [
    /^packages\/client\/src\/(?:adapters|runtime|mcp)\//,
    /^packages\/client\/src\/(?:tool-authorization[a-z-]*|runtime-detection|types)\.ts$/,
    /^packages\/client\/src\/bin\/pi-[a-z-]+\.ts$/,
    /^packages\/client\/vendor\/oar\/[a-f0-9]{7,40}\/(?:runtimes|shared)\//,
    /^packages\/client\/src\/__tests__\/runtime-contract\//,
    /^scripts\/ci\/runtime-contract-install(?:\.test)?\.mjs$/,
    /^scripts\/ci\/vendor\/npm-runtimes\//,
    // The reserved helpers' context file: their entries, argv and reader.
    /^packages\/client\/src\/(?:daemon\/task-runner\/mcp-contexts|sdk-reserved-helper-context|bin\/sdk-reserved-helper-runners|bin\/byok-agent-(?:message|result|memory)-mcp|lifecycle\/sdk-reserved-helper-command)\.ts$/,
  ],
  'credential-isolation-audit': [
    /^packages\/client\/src\/adapters\//,
    /^packages\/client\/vendor\/oar\/[a-f0-9]{7,40}\/(?:runtimes|shared)\//,
    /^packages\/client\/scripts\/(?:credential-audit-core|credential-audit-positive-control|linux-credential-audit|adapter-task-smoke)\.mjs$/,
    /^packages\/keys\/src\//,
    // The reserved helpers' context file: their entries, argv and reader.
    /^packages\/client\/src\/(?:daemon\/task-runner\/mcp-contexts|sdk-reserved-helper-context|bin\/sdk-reserved-helper-runners|bin\/byok-agent-(?:message|result|memory)-mcp|lifecycle\/sdk-reserved-helper-command)\.ts$/,
  ],
  // #1364: the Windows leg runs these suites under a freshly created
  // standard-user account.
  'npm-release-pack': [
    // The real Pi projection ACL query, its evidence budget and native suite.
    /^packages\/keys\/src\/(?:pi-provider-launcher-core\.ts|pi-projection-windows\.test\.ts|fixtures\/acl-evidence-budget\.ts)$/,
    // #385: the keys launch sequence against the built pi-rpc host.
    /^packages\/client\/src\/__tests__\/pi-rpc-key-custody\.test\.ts$/,
    // #1445: real Credential Manager under the standard-user token.
    /^packages\/client\/src\/__tests__\/device-credential-store\.native\.test\.ts$/,
    // The reserved helper argv that a packed product re-enters.
    /^packages\/client\/src\/(?:bin\/sdk-reserved-helper-runners|bin\/byok-agent-(?:message|result|memory)-mcp|lifecycle\/sdk-reserved-helper-command)\.ts$/,
  ],
});
// #649 and #702: release script paths that the owner reviewed for 0.28.2.
// `tests` run the path (scripts/ci/run-targeted.mjs runs them); `install` marks
// tests that need installed packages, so the targeted job installs first;
// `families` are the family jobs that the path selects.
export const reviewedScripts = Object.freeze({
  'scripts/architecture/dependency-graph.mjs': { tests: ['scripts/architecture/dependency-graph.test.mjs'], install: true },
  'scripts/architecture/dependency-graph.test.mjs': { tests: ['scripts/architecture/dependency-graph.test.mjs'], install: true },
  'scripts/architecture/dependency-baseline.json': { tests: ['scripts/architecture/dependency-graph.test.mjs'], install: true },
  'scripts/public-packages.mjs': { tests: ['scripts/api-surface/check-api-surface.test.mjs', 'scripts/release/check-upgrade-manifest.test.mjs'], install: true, families: ['npm-release-pack'] },
  'scripts/release/install-graph.mjs': { tests: ['scripts/release/pack-and-smoke.test.mjs'], install: true, families: ['npm-release-pack'] },
  'scripts/docs/device-setup.mjs': { tests: ['scripts/docs/device-setup.test.mjs'] },
  'scripts/docs/device-setup.test.mjs': { tests: ['scripts/docs/device-setup.test.mjs'] },
  // #1387: the test imports acorn (module-scan.mjs), and install also selects the
  // build job that runs check:api-surface.
  'scripts/api-surface/check-api-surface.mjs': { tests: ['scripts/api-surface/check-api-surface.test.mjs'], install: true },
  'scripts/api-surface/check-api-surface.test.mjs': { tests: ['scripts/api-surface/check-api-surface.test.mjs'], install: true },
  'scripts/api-surface/entry-closure.mjs': { tests: ['scripts/api-surface/entry-closure.test.mjs'], install: true, families: ['npm-release-pack'] },
  'scripts/api-surface/module-scan.mjs': { tests: ['scripts/api-surface/check-api-surface.test.mjs', 'scripts/api-surface/entry-closure.test.mjs'], install: true, families: ['agent-memory-helper', 'dataplane', 'npm-release-pack', 'release-pack-migrate'] },
  'scripts/api-surface/entry-closure.test.mjs': { tests: ['scripts/api-surface/entry-closure.test.mjs'], install: true },
  'scripts/api-surface/check-version-authority.mjs': { tests: ['scripts/api-surface/check-version-authority.test.mjs'] },
  'scripts/api-surface/check-version-authority.test.mjs': { tests: ['scripts/api-surface/check-version-authority.test.mjs'] },
  'scripts/release/beta-release.test.mjs': { tests: ['scripts/release/beta-release.test.mjs'] },
  // pack-and-smoke.mjs runs this check after building in each of its 4 family
  // jobs; #702 selects npm-release-pack alone. With the install, the targeted
  // job also runs it directly (check:release-graph).
  'scripts/release/check-package-graph.mjs': {
    tests: ['scripts/release/pack-and-smoke.test.mjs', 'scripts/release/beta-release.test.mjs'],
    install: true, families: ['npm-release-pack'],
  },
  // #1383: every targeted run also runs this scan itself, without an install.
  // check-package-graph.mjs calls it, so a change also builds for the targeted
  // check:release-graph and selects npm-release-pack; scriptTestInputs adds the
  // release script tests.
  'scripts/release/check-retired-identities.mjs': { tests: [], install: true, families: ['npm-release-pack'] },
  'scripts/release/pack-and-smoke.mjs': {
    tests: ['scripts/release/pack-and-smoke.test.mjs', 'scripts/release/agent-memory-helper-source.test.mjs'],
    install: true, families: ['agent-memory-helper', 'dataplane', 'npm-release-pack', 'release-pack-migrate'],
  },
  // #1828: each of the same families runs pack-and-smoke.mjs, which runs this NodeNext probe on the installed tarballs.
  'scripts/release/node-next-consumer-probe.mjs': {
    tests: [], families: ['agent-memory-helper', 'dataplane', 'npm-release-pack', 'release-pack-migrate'],
  },
  // #1378: the shared Secret Service wrapper that these family jobs run their
  // suites under. build-test also runs it, but plan-ci never lets a routine
  // path select build-test (the same rule as .node-version).
  'scripts/ci/with-secret-service.sh': {
    tests: [], families: ['dataplane', 'execution-recovery-native', 'npm-release-pack', 'release-pack-migrate'],
  },
  // pack-and-smoke.mjs copies this smoke next to the installed tarballs and
  // runs it in every family job; #925 selects npm-release-pack alone.
  'scripts/release/execution-submit-smoke.mjs': { tests: [], families: ['npm-release-pack'] },
  // #1104: pack-and-smoke.mjs copies the packaging plugin smoke into its clean install.
  'scripts/release/packaging-plugin-smoke.mjs': { tests: [], families: ['npm-release-pack'] },
  // pack-and-smoke.mjs copies this smoke next to the installed tarballs and runs
  // it against the packed client's Pi launcher and todo assets.
  'scripts/release/pi-launcher-smoke.mjs': { tests: [], families: ['npm-release-pack'] },
  // #1378: release-pack-migrate runs this migration smoke on the packed tarballs.
  'scripts/release/pg-migrate-smoke.mjs': { tests: [], families: ['release-pack-migrate'] },
  // The Pi closure definition: the family jobs that run pack-and-smoke.mjs check
  // the installed closure against it, and client input preparation imports it.
  'scripts/release/pi-runtime-identity.mjs': {
    tests: ['scripts/release/pack-and-smoke.test.mjs'],
    install: true,
    families: ['adapter-lifecycle-smoke', 'agent-memory-helper', 'credential-isolation-audit', 'dataplane', 'npm-release-pack', 'release-pack-migrate', 'runtime-contract'],
  },
  'scripts/release/pack-and-smoke.test.mjs': { tests: ['scripts/release/pack-and-smoke.test.mjs'], install: true },
  // pack-and-smoke.mjs imports this tarball guard and runs it in each of its family jobs.
  'scripts/release/published-store-paths.mjs': {
    tests: ['scripts/release/pack-and-smoke.test.mjs'],
    install: true, families: ['agent-memory-helper', 'dataplane', 'npm-release-pack', 'release-pack-migrate'],
  },
  'scripts/release/publish.test.mjs': { tests: ['scripts/release/publish.test.mjs'], install: true },
  'scripts/release/publish-recovery.test.mjs': { tests: ['scripts/release/publish-recovery.test.mjs'], install: true },
  'scripts/release/registry-npm.test.mjs': { tests: ['scripts/release/registry-npm.test.mjs'] },
  'scripts/release/publish.mjs': {
    tests: [
      'scripts/release/publish.test.mjs', 'scripts/release/publish-recovery.test.mjs', 'scripts/release/beta-release.test.mjs',
      'scripts/release/install-matrix.test.mjs', 'scripts/release/registry-contract.test.mjs', 'scripts/release/agent-memory-helper-source.test.mjs',
    ],
    install: true,
  },
  'scripts/release/registry-readback.mjs': { tests: ['scripts/release/beta-release.test.mjs'] },
  'scripts/release/registry-contract.mjs': {
    tests: ['scripts/release/registry-contract.test.mjs', 'scripts/release/registry-npm.test.mjs', 'scripts/release/beta-release.test.mjs'],
  },
  // #1102: the upgrade-manifest gate. Every targeted run also runs the gate itself.
  'scripts/release/check-upgrade-manifest.mjs': { tests: ['scripts/release/check-upgrade-manifest.test.mjs'] },
  'scripts/release/check-upgrade-manifest.test.mjs': { tests: ['scripts/release/check-upgrade-manifest.test.mjs'] },
  // The api-surface golden renderer shares the declaration graph, so a change
  // here also needs its test and the build job that runs check:api-surface.
  'scripts/release/upgrade-manifest/dts-surface.mjs': { tests: ['scripts/release/check-upgrade-manifest.test.mjs', 'scripts/api-surface/check-api-surface.test.mjs'], install: true },
  'scripts/release/upgrade-manifest/history.mjs': { tests: ['scripts/release/check-upgrade-manifest.test.mjs'] },
  'scripts/release/upgrade-manifest/manifest.mjs': { tests: ['scripts/release/check-upgrade-manifest.test.mjs'] },
  'scripts/release/upgrade-manifest/snapshot.mjs': { tests: ['scripts/release/check-upgrade-manifest.test.mjs'] },
  'scripts/release/upgrade-manifest/next.mjs': { tests: ['scripts/release/check-upgrade-manifest.test.mjs'] },
});
export const scriptChecksForPaths = paths => {
  const resolved = resolveScriptChecks(paths, reviewedScripts);
  if (paths.some(path => path.startsWith('examples/mobile-remote-app/'))) {
    return { ...resolved, install: true };
  }
  return resolved;
};

// An OAR or rpiv-todo re-vendor adds one snapshot directory and deletes the
// previous one. A snapshot path is reviewed only when that snapshot's
// source-manifest.json lists it (or is that manifest or its PROVENANCE.md):
// read from the checkout, or from the exact comparison base for a deleted
// snapshot. Any other path under those vendor roots still refuses.
function vendorSnapshotListed(path, pattern, packageName, { base, cwd = process.cwd() } = {}) {
  const match = pattern.exec(path);
  if (!match) return false;
  const manifestPath = `${match[1]}/source-manifest.json`;
  let text;
  if (existsSync(resolve(cwd, manifestPath))) text = readFileSync(resolve(cwd, manifestPath), 'utf8');
  else if (/^[a-f0-9]{40}$/.test(base ?? '') && !/^0+$/.test(base)) {
    try {
      text = execFileSync('git', ['show', `${base}:${manifestPath}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { return false; }
  } else return false;
  const manifest = JSON.parse(text);
  return manifest.format === 'byok.vendor-source' && manifest.package === packageName && Array.isArray(manifest.files)
    && (manifest.files.some(row => row.path === match[2]) || match[2] === 'source-manifest.json' || match[2] === 'PROVENANCE.md');
}
function oarSnapshotListed(path, context) {
  return vendorSnapshotListed(path, /^(packages\/client\/vendor\/oar\/[a-f0-9]{7,40})\/(.+)$/, '@botiverse/oar', context);
}
function todoSnapshotListed(path, context) {
  return vendorSnapshotListed(path, /^(packages\/client\/vendor\/rpiv-todo\/\d+\.\d+\.\d+)\/(.+)$/, '@juicesharp/rpiv-todo', context);
}
// #1030: the workspaces whose vitest.config.ts uses scripts/vitest/tmp-root.mjs.
export const vitestTmpRootConsumers = Object.freeze([
  'examples/basic', 'examples/byok-mcp-server', 'examples/codex-interaction-host', 'examples/desktop-bot-app',
  'examples/host-execution-core', 'examples/hosted-bot-collaboration', 'examples/hosted-bot-collaboration-worker',
  'examples/packaging', 'examples/service-upgrade', 'packages/bot-collaboration', 'packages/client', 'packages/cloud-dataplane', 'packages/keys', 'packages/server',
  'packages/watch-worker',
]);
// Reviewed M build inputs: exact paths retain workspace consumers and packed-artifact checks.
const reviewedBuildConfigOwners = Object.freeze({
  'packages/bot-collaboration/tsup.config.ts': 'packages/bot-collaboration',
  'packages/client/tsup.sealed.config.ts': 'packages/client', // retired by #1589; a deleting PR still lists it
  'packages/cloud-dataplane/tsup.config.ts': 'packages/cloud-dataplane',
  'packages/cloud/tsup.config.ts': 'packages/cloud',
  'packages/market-data/tsup.config.ts': 'packages/market-data',
  'packages/protocol/tsup.config.ts': 'packages/protocol',
  'packages/server/tsup.config.ts': 'packages/server',
  'packages/testkit/tsup.config.ts': 'packages/testkit',
  'packages/watch-worker/tsup.config.ts': 'packages/watch-worker',
});
const archContextFiles = new Set(['.archcontext/manifest.yaml', '.archcontext/product.yaml', '.archcontext/policies/review.yaml',
  '.archcontext/projections/targets.json', 'docs/architecture/.projection-manifest.json', 'docs/architecture/archimap.html',
  'docs/architecture/requests/.gitkeep']);
// #1619: retained probe source and captures are research evidence, never CI inputs.
const dshWakeEvidenceFiles = new Set([
  'background-job.jsonl', 'background-subagent.jsonl', 'job-kill.jsonl',
  'job-output-wait.jsonl', 'two-background-jobs.jsonl', 'summary.json', 'probe.ts',
].map(name => `docs/researches/2026-11-12-1619-dsh-wake-probe/${name}`));
// Owner 2026-12-12: the main chat design mockups (page and its shots) are research evidence, never CI inputs.
const mainChatDesignFiles = new Set(['index.html', 'now-receipt-light.png',
  ...['desktop-main', 'desktop-thread', 'phone-main', 'phone-thread'].flatMap(shot => [`${shot}-light.png`, `${shot}-dark.png`]),
].map(name => `docs/researches/2026-12-12-main-chat-claude-style/${name}`));
const rootDocs = new Set(['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'packages/AGENTS.md', 'packages/CLAUDE.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md']);
// #605 W5: w5-runner-probe.yml is workflow_dispatch only and reads no repo
// file, so it selects only the CI script checks.
// #1103: runtime-contract-nightly.yml runs on a schedule against the latest CLIs; it never gates a PR.
// #1105: client-retention-soak.yml is a schedule/workflow_dispatch artifact
// producer, not a PR gate; it selects only the CI script checks too.
// #2595: host-toolset-qualification.yml triggers manually or on its own paths, is never a PR gate, and selects only CI script checks.
// release.yml is deleted; its entry remains because deleted paths are selector inputs.
const rootCi = new Set(['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/w5-runner-probe.yml', '.github/workflows/security-advisories.yml',
  '.github/workflows/runtime-contract-nightly.yml', '.github/workflows/client-retention-soak.yml', '.github/workflows/host-toolset-qualification.yml']);
const sorted = values => [...values].sort();
const helperPackFamilies = ['packageability-smoke', 'packaging-consistency', 'npm-release-pack', 'dataplane', 'release-pack-migrate', 'desktop'];
export const helperArtifactConsumers = Object.freeze(['agent-memory-helper', 'agent-memory-helper-non-darwin', ...helperPackFamilies]);
export const helperArtifactJobs = Object.freeze(['agent-memory-helper-artifacts', 'agent-memory-helper-pin']);
// An unmapped path is a selector gap. Fix it with a reviewed mapping; a
// feature PR never falls back to the complete release matrix.
function requireMapping(path) {
  throw new Error(`Reviewed CI mapping required: unmapped or broad-impact path ${JSON.stringify(path)}; add it to scripts/ci/select-impact.mjs`);
}

/** Deleted paths remain inputs. Never silently convert unknown impact to a full run. */
export function selectImpact(paths, context = {}) {
  context = { ...context, workspaceGraph };
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('Changed paths must be a nonempty JSON array; reviewed CI mapping required');
  const files = new Set();
  const dirs = new Set();
  const leafDirs = new Set();
  const dependencyDirs = new Set();
  const families = new Set();
  let scripts = false;
  let fullMatrixReason;
  for (const path of paths) {
    if (typeof path !== 'string' || !path || /[\\\x00-\x1f\x7f]/.test(path)
      || path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..')) requireMapping(path);
    files.add(path);
    let owned = false;
    if (!path.endsWith('.md')) {
      for (const [id, owners] of Object.entries(familyOwners)) {
        if (owners.some(owner => owner.test(path))) { families.add(id); owned = true; }
      }
    }
    if (path === '.gitattributes') {
      verifyReviewedContent(path, context);
      continue;
    }
    // #702: the Node pin is the runtime of every platform job, so a reviewed
    // exact version selects every routine family. The complete test suite
    // stays nightly/release-validation only.
    if (path === '.node-version') {
      verifyReviewedContent(path, context);
      for (const id of knownFamilies) if (id !== 'build-test' && id !== 'macos-client') families.add(id);
      continue;
    }
    if (RETIRED_UI_RUNTIME_FILES.has(path)) { scripts = true; continue; }
    if (path === RETIRED_API_SURFACE_README) {
      if (existsSync(resolve(context.cwd ?? process.cwd(), path))) requireMapping(path);
      scripts = true; continue;
    }
    if (path === 'packages/protocol/src/__tests__/golden/v3.releases.json') { leafDirs.add('packages/protocol'); continue; }
    if (path === 'package.json' || path === 'bun.lock' || /^(?:packages|examples)\/[^/]+\/package\.json$/.test(path)) {
      // A reviewed dependency move also runs the suites of the workspaces that declare it.
      const impact = verifyReviewedContent(path, context);
      for (const dir of impact.dirs) { dirs.add(dir); dependencyDirs.add(dir); }
      if (impact.fullMatrixReason) fullMatrixReason = impact.fullMatrixReason;
      if (path === 'package.json') {
        scripts = true;
        if (dependencyDirs.size) families.add('npm-release-pack');
        // The Bun pin runs every platform job, like .node-version; the complete suite stays nightly/release validation.
        if (impact.toolchain) for (const id of knownFamilies) if (id !== 'build-test' && id !== 'macos-client') families.add(id);
        continue;
      }
      if (path === 'bun.lock') { families.add('npm-release-pack'); continue; }
      const dir = path.slice(0, -'/package.json'.length);
      if (!workspaceGraph[dir]) requireMapping(path);
      if (dir.startsWith('examples/')) dirs.add(dir);
      families.add('npm-release-pack'); continue;
    }
    // These root-level fixtures are executed by the relocated native SEA smoke.
    if (path === 'examples/packaging/native-assets-fixture.ts' || path === 'examples/packaging/native-assets-smoke.mjs') {
      dirs.add('examples/packaging'); families.add('packageability-smoke'); continue;
    }
    // SQLite ESM/CJS and relocated SEA probes share the packaging smoke owner.
    if (path === 'examples/packaging/sqlite-fixture.ts' || path === 'examples/packaging/sqlite-smoke.mjs') {
      dirs.add('examples/packaging'); families.add('packageability-smoke'); continue;
    }
    // The path-mutation gate ESM/CJS and relocated SEA probe (#1149) shares the packaging smoke owner.
    if (path === 'examples/packaging/gate-fixture.ts' || path === 'examples/packaging/gate-smoke.mjs') {
      dirs.add('examples/packaging'); families.add('packageability-smoke'); continue;
    }
    // #1104: the packaging consistency lane bundles and runs this fixture; its bundle test runs in the example suite.
    if (/^examples\/packaging\/(?:embedded-host-(?:fixture\.ts|smoke\.mjs)|bundle-import-meta\.test\.ts|vitest\.config\.ts)$/.test(path)) {
      dirs.add('examples/packaging'); continue;
    }
    // Both packaging recipes compile this launcher; the packageability smoke runs it.
    if (path === 'examples/packaging/launcher.ts') {
      dirs.add('examples/packaging'); families.add('packageability-smoke'); continue;
    }
    if (path === 'examples/basic/goal-btw.test-support.ts') {
      // Shared runtime fixture is imported directly across these example suites.
      for (const dir of ['examples/basic', 'examples/host-execution-core', 'packages/bot-collaboration']) dirs.add(dir);
      continue;
    }
    if (path === 'examples/basic/clarification.ts' || path === 'examples/basic/clarification.test.ts'
      || path === 'examples/basic/clarification-store.ts' || path === 'examples/basic/goal-btw-store.ts'
      || path === 'examples/basic/goal-btw.ts' || path === 'examples/basic/goal-btw.test.ts' || path === 'examples/basic/goal-btw-close.test.ts'
      || path === 'examples/basic/quickstart-smoke.test.ts' || path === 'examples/basic/server.ts'
      || path === 'examples/basic/task-events-route.ts' || path === 'examples/basic/task-events-route.test.ts') {
      dirs.add('examples/basic'); continue;
    }
    // The example page and its DOM test.
    if (path === 'examples/basic/public/index.html' || path === 'examples/basic/page-runtimes.test.ts') { dirs.add('examples/basic'); continue; }
    // The usage notes of the clarification and goal/btw examples.
    if (path === 'examples/basic/clarification-usage.md' || path === 'examples/basic/goal-btw-usage.md') { dirs.add('examples/basic'); continue; }
    // #1061: Codex reference Host fixture (questions-only after native permission fold).
    if (path === 'examples/codex-interaction-host/fixtures/fake-codex.mjs') {
      dirs.add('examples/codex-interaction-host'); continue;
    }
    // The Salesko recovery integration fixture runs the client daemon; no CI job runs scripts/integration.
    if (path === 'scripts/integration/fixtures/salesko-recurring-daemon.ts' || path === 'scripts/integration/salesko-recurring.test.ts') {
      dirs.add('packages/client'); continue;
    }
    // #1844: the in-memory backend of @byok-sdk/client/testing, imported through
    // dist/testing by the built adapter and packaging smokes. The two removed
    // scripts/testing paths stay inputs of the PR and push that deleted them.
    if (path === 'packages/client/src/testing/device-credentials.ts'
      || path === 'scripts/testing/device-credentials.mjs' || path === 'scripts/testing/device-credentials.d.mts') {
      dirs.add('packages/client');
      families.add('adapter-lifecycle-smoke'); families.add('packageability-smoke');
      continue;
    }
    // #1445, #1710: the asset root of the test Hosts that bundle the SDK on Windows.
    if (path === 'scripts/testing/sdk-koffi-asset-root.mjs' || path === 'scripts/testing/sdk-koffi-asset-root.d.mts') {
      dirs.add('packages/client');
      families.add('execution-recovery-native'); families.add('service-upgrade-smoke'); families.add('windows-client');
      continue;
    }
    // #2704: the committed-Turn wait shared by the bot-collaboration and desktop Host timing tests.
    if (path === 'scripts/testing/host-turn.ts') {
      dirs.add('packages/bot-collaboration'); dirs.add('examples/desktop-bot-app'); continue;
    }
    if (path === 'scripts/testing/desktop/notion.test.ts') {
      dirs.add('examples/desktop-bot-app'); families.add('desktop'); continue;
    }
    if (path === 'api-surface/entries.json') {
      for (const dir of changedApiOwners(context)) {
        // #3071: the package is deleted; its deleted paths select API and release checks.
        if (dir === 'packages/ui-runtime') continue;
        if (!workspaceGraph[dir]) requireMapping(path);
        dirs.add(dir);
      }
      continue;
    }
    if (Object.hasOwn(reviewedBuildConfigOwners, path)) {
      dirs.add(reviewedBuildConfigOwners[path]); families.add('npm-release-pack'); continue;
    }
    // Client build inputs: the adapters entry check, the main build config, the
    // todo build config (check-adapters-entry.mjs --build-todo runs it) and the
    // retired vendored-subagents build plugin, sealed host build check and
    // Hermes session entry check (a PR that deletes a path still lists it).
    if (path === 'packages/client/scripts/check-hermes-session-entry.mjs' || path === 'packages/client/scripts/check-adapters-entry.mjs'
      || path === 'packages/client/tsup.config.ts' || path === 'packages/client/tsup.todo.config.ts' || path === 'packages/client/scripts/build-sealed-host.mjs'
      || path === 'packages/client/scripts/subagents-build.ts') {
      dirs.add('packages/client'); families.add('npm-release-pack'); continue;
    }
    // #636: the keys pi-catalog subpath entry, and the generator that keys
    // source imports and the client drift test re-runs.
    // #1927: the Pi jiti seed generator; it builds client dist assets, gates the release pack, and its seed ships in every Pi asset root.
    if (path === 'packages/client/scripts/build-pi-jiti-seed.mjs') {
      dirs.add('packages/client'); families.add('npm-release-pack'); families.add('packaging-consistency'); continue;
    }
    // #2332: the journal worker source generator. tsup and vitest define its bundle, which ships inside every client
    // bundle and compiled launcher, and the compiled execution-recovery fixtures pass it to `bun build`.
    if (path === 'packages/client/scripts/journal-worker-source.ts') {
      dirs.add('packages/client'); families.add('npm-release-pack'); families.add('packageability-smoke'); families.add('execution-recovery-native'); continue;
    }
    if (path === 'packages/keys/tsup.config.ts') { dirs.add('packages/keys'); families.add('npm-release-pack'); continue; }
    // The live market-data smoke does not run in CI.
    if (path === 'packages/market-data/scripts/smoke-live.ts') { dirs.add('packages/market-data'); continue; }
    // #654: the core sealed-payload subpath entry.
    if (path === 'packages/core/tsup.config.ts') { dirs.add('packages/core'); families.add('npm-release-pack'); continue; }
    if (path === 'scripts/keys/generate-pi-model-catalog.ts') { dirs.add('packages/keys'); dirs.add('packages/client'); continue; }
    // The generated Pi defaults: keys source, and the client drift test re-renders them.
    if (path === 'packages/keys/src/pi-runtime-defaults.generated.ts') { dirs.add('packages/keys'); dirs.add('packages/client'); continue; }
    // pack-and-smoke.mjs runs it against the packed client.
    if (path === 'packages/client/scripts/packed-cli-mcp-smoke.mjs' || path === 'packages/client/scripts/fixtures/packed-cli-mcp-codex.mjs') {
      dirs.add('packages/client'); families.add('npm-release-pack'); continue;
    }
    // #605 L2: the standalone verifier builds its pinned fixture itself.
    // run-targeted executes it with Node in the existing targeted job.
    if (/^scripts\/agent-memory-a7\/(?:(?:bridge|evidence|run|verify|verifier\.test)\.mjs|result\.schema\.json)$/.test(path)) {
      scripts = true; continue;
    }
    // #1105: the dedicated schedule/dispatch workflow runs the soak and its smoke.
    // Changes to either script select the PR's CI script checks.
    if (path === 'scripts/soak/client-retention-soak.mjs' || path === 'scripts/soak/client-retention-soak.test.mjs') {
      scripts = true; continue;
    }
    // The operator collector writes official-pi-closure.json, which is mapped
    // on its own; nothing runs or imports the collector.
    if (path === 'scripts/release/collect-official-pi-closure.mjs') { scripts = true; continue; }
    if (path === 'packages/client/scripts/packed-agent-memory-helper-smoke.mjs'
      || path === 'scripts/release/agent-memory-helper-source.test.mjs') {
      dirs.add('packages/client'); families.add('npm-release-pack'); continue;
    }
    if (/^scripts\/release\/registry-(?:contract\.test\.mjs|expectations\.json)$/.test(path)) { scripts = true; continue; }
    // #1102: the released baseline snapshot, and the manifest the client
    // tarball ships. The targeted job's gate step reads both.
    if (path === 'scripts/release/upgrade-manifest/baseline.json') { scripts = true; continue; }
    if (path === 'packages/client/upgrade-manifest.json') { scripts = true; families.add('npm-release-pack'); continue; }
    // #2928: a next-release manifest entry file. The gate in Release bookkeeping
    // reads it on every targeted run; nothing builds or ships it.
    if (/^docs\/releases\/next\/[a-z0-9][a-z0-9-]*\.json$/.test(path)) continue;
    // #1316: the released manifests the client tarball ships beside it.
    if (UPGRADE_HISTORY_FILES.has(path)) { scripts = true; families.add('npm-release-pack'); continue; }
    // #1102: the store precheck fixtures, their index and generator. The server,
    // keys and client suites check every fixture against its `expected` verdicts.
    if (/^scripts\/release\/fixtures\/stores\/(?:generate\.mjs|index\.json|(?:\d+\.\d+\.\d+|main)\/[a-z0-9/-]+\.(?:db|sqlite))$/.test(path)) {
      dirs.add('packages/server'); dirs.add('packages/keys'); dirs.add('packages/client'); continue;
    }
    // #1094: the generated DaemonConfig schema. The client drift test regenerates
    // it, the upgrade-manifest gate reads its config:<field> items, and the tarball ships it.
    if (path === 'packages/client/daemon-config.schema.json') {
      dirs.add('packages/client'); scripts = true; families.add('npm-release-pack'); continue;
    }
    // Deleted paths remain CI inputs; packed NodeNext consumers cover this codemod's former output.
    if (path === 'scripts/codemod/relative-js-specifiers.mjs') { scripts = true; families.add('npm-release-pack'); continue; }
    if (Object.hasOwn(reviewedScripts, path) || Object.hasOwn(scriptTestInputs, path)) {
      scripts = true;
      for (const id of reviewedScripts[path]?.families ?? []) families.add(id);
      continue;
    }
    if (/^scripts\/docs\/[a-z0-9-]+(?:\.test)?\.mjs$/.test(path)) {
      const checks = documentationChecks(context.cwd ?? process.cwd());
      if (!checks.some(check => path === check.source || path === check.test)) requireMapping(path);
      scripts = true; continue;
    }
    // #652 trims these reviewed files in the pinned OAR snapshot.
    if (/^packages\/client\/vendor\/oar\/6a14c78\/(?:runtimes\/codex\/(?:app-server-client|rpc-control|session)|shared\/(?:acp\/session|session-kernel))\.ts$/.test(path)) {
      dirs.add('packages/client'); continue;
    }
    if (/^packages\/client\/vendor\/oar\/[a-f0-9]{7,40}\/(?:PROVENANCE\.md|source-manifest\.json|runtimes\/grok\/session\.ts)$/.test(path)) {
      dirs.add('packages/client'); continue;
    }
    if (oarSnapshotListed(path, context)) { dirs.add('packages/client'); continue; }
    // The private todo build bundles the vendored rpiv-todo snapshot and packs its locale assets.
    if (todoSnapshotListed(path, context)) { dirs.add('packages/client'); families.add('npm-release-pack'); continue; }
    // The client build copies vendor notices and OAR provenance into dist.
    if (path === 'packages/client/scripts/build-todo-assets.mjs' || path === 'packages/client/vendor/THIRD-PARTY.md' || path === 'packages/client/vendor/third-party-manifest.json') {
      dirs.add('packages/client'); families.add('npm-release-pack'); continue;
    }
    // The OAR bridge contract: run-targeted runs check-oar-bridge.test.mjs
    // (it typechecks oar-bridge-types.ts) against the installed client.
    if (/^scripts\/api-surface\/(?:check-oar-bridge\.test\.mjs|oar-bridge-types\.ts|tsconfig\.oar-bridge\.json)$/.test(path)) {
      dirs.add('packages/client'); continue;
    }
    // #2040: the operator-only OpenCode native canary imports the built client.
    // Build and test its owner without running the credential-dependent canary in CI.
    if (path === 'scripts/qualification/opencode-native-canary.ts') { dirs.add('packages/client'); continue; }
    // Opt-in Codex probes select their client runtime owner; CI does not invoke the probes.
    if (path === 'packages/client/scripts/codex-app-server-real.mjs'
      || path === 'packages/client/scripts/codex-reserved-mcp-loopback.mjs'
      || path === 'packages/client/scripts/codex-mcp-hub-comparison.mjs') { dirs.add('packages/client'); continue; }
    // #701: the retired vendored pi-subagents 0.60.0 snapshot. The client now
    // depends on the installed package; only this snapshot's deletion remains.
    if (/^packages\/client\/vendor\/pi-subagents\/0\.60\.0\/(?:index\.ts|LICENSE|package\.json|PROVENANCE\.md|source-manifest\.json|src\/.+\.ts)$/.test(path)) {
      dirs.add('packages/client'); continue;
    }
    if (path === 'examples/host-execution-core/VALIDATION.md'
      || path === 'packages/bot-collaboration/VALIDATION.md' || path === 'packages/bot-collaboration/SECOND-DEVICE.md'
      || path === 'examples/host-execution-core/PLAN-612.md'
      || path === 'templates/service/README.md'
      || /^examples\/byok-mcp-server\/docs\/[a-z0-9-]+\.md$/.test(path)) continue;

    // A published package's LICENSE ships in its tarball; the release pack checks it equals the root LICENSE.
    if (/^packages\/[^/]+\/LICENSE$/.test(path) && publicManifests.includes(path.replace(/LICENSE$/, 'package.json'))) {
      families.add('npm-release-pack'); continue;
    }
    if (path === 'scripts/ci/run-windows-bot-tests.mjs') {
      families.add('adapter-lifecycle-smoke'); continue;
    }
    // #654: the dataplane job runs hosted-plaintext-inventory.test.ts, which
    // checks the inventory table in this doc against real Postgres and S3.
    if (path === 'docs/device-setup.md') { dirs.add('packages/client'); continue; }
    if (path === 'docs/security.md') { families.add('dataplane'); continue; }
    // The dataplane job is the only one that brings this substrate up (`docker compose -f docker-compose.test.yml up`).
    if (path === 'docker-compose.test.yml') { families.add('dataplane'); continue; }
    // Shared cargo-nextest config consumed by the desktop job's Rust crate test steps.
    if (path === '.config/nextest.toml') { families.add('desktop'); continue; }
    // #654 E2c: `deploy/sql` is the only authored copy of the Postgres
    // migrations. cloud-dataplane builds it into `dist/sql`, its suites migrate
    // from it, and the packed tarball must carry it and migrate a database.
    if (/^deploy\/sql\/\d{4}_[a-z0-9_]+\.sql$/.test(path)) {
      dirs.add('packages/cloud-dataplane');
      families.add('dataplane'); families.add('release-pack-migrate');
      continue;
    }
    // The cloud-dataplane invariant suites run this file after migrating.
    if (path === 'tests/sql/control_plane_invariants.sql') { dirs.add('packages/cloud-dataplane'); continue; }
    // The dataplane job's live workerd E2E serves this fixture over wrangler dev.
    if (/^packages\/cloud-dataplane\/worker-smoke\/(?:src\.ts|wrangler\.jsonc)$/.test(path)) { dirs.add('packages/cloud-dataplane'); continue; }
    // #1322: the ArchContext model, its review policy and projection config, and
    // the projected archimap. They select no family. Every targeted run scans
    // .projection-manifest.json, docs/architecture/*.md, README.md and CHANGELOG.md
    // for retired @byok/ ids (check-retired-identities.mjs), so they need no build.
    // Exact files and the model's stable-id kinds and domains (sdk, desktop) only,
    // so a new model kind, domain or generated file still fails here.
    if (archContextFiles.has(path)
      || /^\.archcontext\/model\/(?:nodes\/(?:capability|component|module)|relations\/relation|flows\/flow)\.(?:sdk|desktop)\.[a-z0-9-]+\.yaml$/.test(path)) continue;
    if (dshWakeEvidenceFiles.has(path) || mainChatDesignFiles.has(path)) continue;
    if (path === '.gitignore' || rootDocs.has(path) || /^(docs|tasks|deploy\/runbooks)\/.+\.md$/.test(path)) continue;
    // #2596: the harness publication policy is read by `rh` and by no build or
    // test input, so an exact-path change needs no job. The exact file only: any
    // other .ai/ path stays fail-closed here.
    if (path === '.ai/harness/policy.json') continue;
    // Agent skills installed by `npx skills add`, their lock file, and the cloud
    // agent environment setup manifest are read by coding agents only, never by
    // a build or test. Other `.agents/` paths stay fail-closed here.
    if (path === 'skills-lock.json' || path === '.agents/environment.json' || /^\.agents\/skills\/[a-z0-9-]+\/.+\.md$/.test(path)) continue;
    // W7: a ci.yml change can change any family job, so it selects every
    // routine family. The client suite also runs: two of its tests read this
    // workflow. The complete test suite stays nightly/release-validation only.
    if (path === '.github/workflows/ci.yml') {
      scripts = true; dirs.add('packages/client');
      for (const id of knownFamilies) if (id !== 'build-test' && id !== 'macos-client') families.add(id);
      continue;
    }
    // W7: agent-memory-windows.yml is removed. Its checks run in the
    // agent-memory-helper jobs of ci.yml, so the path selects those families.
    if (path === '.github/workflows/agent-memory-windows.yml') {
      families.add('agent-memory-helper'); families.add('agent-memory-helper-non-darwin'); continue;
    }
    // #1030: the shared vitest globalSetup. A change reruns every consumer's
    // suite and each family with a windows-latest vitest leg, the only legs that
    // run its win32 branch. run-targeted.mjs runs its own test for either path.
    if (path === 'scripts/vitest/tmp-root.mjs') {
      for (const dir of vitestTmpRootConsumers) dirs.add(dir);
      for (const id of ['adapter-lifecycle-smoke', 'agent-memory-helper', 'ipc-smoke', 'npm-release-pack',
        'packageability-smoke', 'windows-client']) families.add(id);
      continue;
    }
    if (path === 'scripts/vitest/tmp-root.test.mjs') { scripts = true; continue; }
    if (path === 'scripts/ci/security-advisories-fixtures/vulnerable-bun.lock') { scripts = true; continue; }
    // The archived Hermes installer copies (#1854): a PR that deletes them still lists them.
    if (/^scripts\/ci\/vendor\/hermes\/(?:\.gitattributes|manifest\.json|[a-f0-9]{40}\/install\.(?:sh|ps1))$/.test(path)) { scripts = true; continue; }
    if (/^scripts\/ci\/vendor\/npm-runtimes\/(?:dsh|claude|codex|grok|opencode1|opencode2)\/package(?:-lock)?\.json$/.test(path)) { scripts = true; continue; }
    if (rootCi.has(path) || /^scripts\/ci\/[a-z0-9-]+(?:\.test)?\.mjs$/.test(path)) { scripts = true; continue; }
    const golden = /^api-surface\/([a-z-]+)\.d\.ts$/.exec(path);
    if (golden) {
      const dir = `packages/${golden[1]}`;
      if (!workspaceGraph[dir]) requireMapping(path);
      dirs.add(dir); continue;
    }
    const template = /^templates\/(packaging\/(sea|bun)|service\/(winsw|launchd|systemd))\//.exec(path);
    if (template) {
      if (path.endsWith('/README.md')) continue;
      if (!/\.(?:mjs|js|sh|xml|plist|service)$/.test(path)) requireMapping(path);
      dirs.add('packages/client');
      families.add('packageability-smoke'); families.add('npm-release-pack');
      if (template[3] === 'winsw') families.add('windows-service-smoke');
      if (template[3] === 'systemd') families.add('linux-systemd-smoke');
      continue;
    }
    // #3088/#3092: standalone NSH 0.9 mobile remote app & byok-keychain nshm (isolated from npm workspaces and desktop crates).
    if (/^examples\/mobile-remote-app\/(?:\.gitignore|nsh\.(?:json|lock)|capabilities\.expected\.json|tsconfig\.json|App\.tsx|scripts\/verify-keychain\.test\.mjs|device\/[a-z0-9-]+\.test\.tsx|src\/(?:[a-z0-9-]+\/)*[A-Za-z0-9._-]+\.tsx?|ext\/byok-keychain\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|src\/.+\.rs))$/.test(path)) {
      scripts = true; continue;
    }
    const match = /^(packages|examples)\/([^/]+)\/(.+)$/.exec(path);
    if (!match) requireMapping(path);
    const dir = `${match[1]}/${match[2]}`;
    const relative = match[3];
    if (!workspaceGraph[dir]) requireMapping(path);
    if (/^(?:README|AGENTS|CLAUDE)\.md$/.test(relative)) continue;
    if (path === 'examples/desktop-bot-app/FORKING.md') continue;
    if (path === 'examples/desktop-bot-app/nsh-app/DESIGN.md') continue;
    if (path === 'examples/desktop-bot-app/nsh-app/src/ui/README.md') continue;
    if (/^(?:tsconfig(?:\.[a-z-]+)?\.json|vitest\.config\.[cm]?ts)$/.test(relative)) { dirs.add(dir); continue; }
    if (dir === 'packages/client' && /^native\/agent-memory-fs\//.test(relative)) {
      const rustSource = /^native\/agent-memory-fs\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|(?:src|tests)\/.+\.rs)$/;
      if (!rustSource.test(relative)) {
        // The selector receives deleted paths on the cutover diff.
        const cwd = context.cwd ?? process.cwd();
        const retired = /^native\/agent-memory-fs\/(?:[a-z0-9_]+\.go|go\.mod)$/.test(relative);
        const base = context.base;
        if (!retired || !/^[a-f0-9]{40}$/.test(base ?? '') || existsSync(resolve(cwd, path))
          || !execFileSync('git', ['ls-tree', '--name-only', base, '--', path], { cwd, encoding: 'utf8' }).trim()) requireMapping(path);
      }
      dirs.add(dir);
      for (const family of helperPackFamilies) families.add(family);
      continue;
    }
    if (dir === 'packages/core'
      && /^tests\/rust-hpke-interop\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|src\/.+\.rs)$/.test(relative)) {
      dirs.add(dir); continue;
    }
    if (dir === 'examples/desktop-bot-app'
      && /^native\/byok-shell\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|build\.rs|(?:src|tests)\/.+\.rs)$/.test(relative)) {
      dirs.add(dir); continue;
    }
    // #2788: the nsh-kline nshm, moved to fin-ui in #2927; its deleted paths still select the desktop example.
    if (dir === 'examples/desktop-bot-app'
      && /^native\/nsh-kline\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|README\.md|LICENSE|(?:src|tests)\/.+\.rs|tests\/fixtures\/[a-z0-9-]+\.(?:json|mjs))$/.test(relative)) {
      dirs.add(dir); continue;
    }
    // #2988: nsh-app/assets/fonts/ moved to nsh-app/brand/assets/fonts/; its deleted paths still select the desktop example.
    if (dir === 'examples/desktop-bot-app'
      && /^nsh-app\/(?:nsh\.(?:json|lock)|tsconfig\.json|capabilities\.expected\.json|App(?:\.test)?\.tsx|src\/.+\.tsx?|locales\/(?:en|zh-Hans|zh-Hant)\.json|brand\/(?:ui\.ts|locales\/(?:en|zh-Hans|zh-Hant)\.json|assets\/(?:[A-Za-z0-9@-]+\.(?:svg|png)|fonts\/(?:[A-Za-z0-9]+-[0-9]{3}\.woff2|OFL-[A-Za-z0-9]+\.txt)))|src\/features\/gallery\/translations\.json|assets\/tray\/(?:[A-Za-z0-9@-]+\.png|trayTemplate\.svg)|assets\/brand\/app-icon\.png|assets\/icons\/(?:[a-z0-9-]+\.svg|LICENSE)|assets\/connectors\/[a-z0-9-]+\.svg|assets\/fonts\/(?:[A-Za-z0-9]+-[0-9]{3}\.woff2|OFL-[A-Za-z0-9]+\.txt))$/.test(relative)) {
      dirs.add(dir); continue;
    }
    if (dir === 'examples/desktop-bot-app'
      && /^nsh-app\/ext\/byok-nsh-adapter\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|build\.rs|(?:src|tests)\/.+\.rs)$/.test(relative)) {
      dirs.add(dir); continue;
    }
    if (dir === 'examples/desktop-bot-app'
      && /^scripts\/(?:nsh-pin\.json|nsh(?:\.test)?\.mjs|sync-icons(?:\.test)?\.mjs)$/.test(relative)) {
      dirs.add(dir); continue;
    }
    if (dir === 'packages/client' && /^scripts\/(?:(?:build|check|verify|copy)-agent-memory-helper[^/]*|agent-memory-helper-source)\.[cm]?[jt]s$/.test(relative)) {
      dirs.add(dir);
      for (const family of helperPackFamilies) families.add(family);
      continue;
    }
    // A workspace smoke script is accepted only when a platform family owns it.
    if (owned && /^scripts\/[a-z0-9-]+\.mjs$/.test(relative)) {
      dirs.add(dir);
      if (dir === 'examples/packaging') families.add('npm-release-pack');
      continue;
    }
    if (path === 'examples/desktop-bot-app/scripts/keys-submit.browser.mjs') { dirs.add(dir); continue; }
    // #2704 D13 slice 4: the real-model report-check harness; its test runs in the desktop app's own suite.
    if (/^examples\/desktop-bot-app\/scripts\/report-checks\/(?:[a-z-]+(?:\.test)?\.(?:ts|mjs)|scenarios\.json)$/.test(path)) { dirs.add(dir); continue; }
    if (/^examples\/service-upgrade\/(?:app-installer(?:\.test)?\.ts|upgrade-smoke\.mjs)$/.test(path)) { dirs.add(dir); continue; }
    if (path === 'examples/desktop-bot-app/scripts/package/appimage-runtime-notice.txt') { dirs.add(dir); continue; }
    // The hosted example loads the same declaration and starter operation (#3167).
    if (/^examples\/desktop-bot-app\/extensions\/(?:preview|starter)\.ts$/.test(path)) dirs.add('examples/hosted-bot-collaboration');
    if (/^examples\/desktop-bot-app\/(?:brand\.config\.ts|extensions\/(?:host\.ts|packaging\.mjs|inspect\.ts|(?:starter|preview)(?:\.test)?\.ts)|src\/renderer\/index\.html|src\/host\/browser\/viewer\.html|src\/renderer\/(?:[^/]+\/)*[^/]+\.css|assets\/tray\/(?:[A-Za-z0-9@-]+\.png|trayTemplate\.svg)|electron-builder\.config\.mjs|scripts\/package\/[a-z0-9-]+(?:\.test)?\.(?:mjs|ts|plist))$/.test(path)) { dirs.add(dir); continue; }
    if (path === 'packages/client/src/__tests__/fixtures/native-sessions/pi-1.5.0.jsonl') {
      dirs.add('packages/client'); continue;
    }
    if (dir === 'examples/desktop-bot-app' && /^src\/host\/store\/fixtures\/store-v\d+\.sqlite$/.test(relative)) {
      dirs.add(dir); continue;
    }
    if (!/^(?:src|test|tests|migrations)\//.test(relative)
      || !/\.(?:[cm]?[jt]sx?|json|ndjson|sql|sh|go|txt|md)$/.test(relative)) requireMapping(path);
    dirs.add(dir);
    if (dir === 'examples/packaging') { families.add('packageability-smoke'); families.add('npm-release-pack'); }
    if (/\.sql$/.test(relative) || /(?:migrat(?:e|ion)|schema)/i.test(relative)) {
      families.add('dataplane'); families.add('release-pack-migrate');
    }
  }
  // Related-file discovery cannot reliably follow dependencies imported from dist.
  // Select complete owning and transitive dependent workspace suites instead.
  let changed = true;
  while (changed) {
    changed = false;
    const impacted = new Set([...dirs].map(dir => workspaceGraph[dir].name));
    for (const [dir, info] of Object.entries(workspaceGraph)) {
      if (!dirs.has(dir) && info.dependencies.some(name => impacted.has(name))) {
        dirs.add(dir); changed = true;
      }
    }
  }
  // A dependency change reaching the client can change native/adapter behavior
  // without touching any owned source path. Qualify its routine platform legs.
  if (dependencyDirs.size && dirs.has('packages/client')) {
    for (const family of knownFamilies) if (family !== 'build-test' && family !== 'macos-client') families.add(family);
  }
  // #3087: core's isolated NSH suite imports built keys and protocol entries.
  // This is test coverage only, not a reverse runtime dependency.
  if (dirs.has('packages/keys') || dirs.has('packages/protocol')) leafDirs.add('packages/core');
  for (const dir of leafDirs) dirs.add(dir);
  // #793 O5: the hosted example also runs in the dataplane job, the only job with a real Postgres.
  // #794 D3: so does its Worker composition, which needs that Postgres and wrangler.
  if (dirs.has('packages/cloud-dataplane') || dirs.has('packages/conformance') || dirs.has('examples/hosted-bot-collaboration')
    || dirs.has('examples/hosted-bot-collaboration-worker')) families.add('dataplane');
  if (fullMatrixReason) for (const family of knownFamilies) families.add(family);
  const checks = scriptChecksForPaths([...files]);
  scripts ||= checks.tests.length > 0;
  for (const family of checks.families) families.add(family);
  return { dirs: sorted(dirs), files: sorted(files), families: sorted(families),
    reason: fullMatrixReason ?? (dirs.size || families.size ? 'impacted' : scripts ? 'root-ci-scripts' : 'docs-only') };
}

if (import.meta.main) {
  try {
    if (process.argv.length > 3) throw new Error('Usage: select-impact.mjs [changed-paths.json] (otherwise JSON stdin)');
    console.log(JSON.stringify(selectImpact(JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8')), { base: process.env.CI_BASE })));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
