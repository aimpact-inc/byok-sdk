/**
 * The home of each source file: the target package that it moves to, by its present package. A path that
 * ends with `/` is a directory, and the longest path wins. A directory has a home only when all of its files
 * share it, apart from the ones named; the rest are named one by one, so that a new file needs a decision.
 * An entry without a file is harmless, and `package-directions.mjs --write` prints it.
 */
export const homes = {
  kernel: { entry: ['index.ts'], kernel: ['task-state.ts'] },
  core: {
    entry: ['index.ts'],
    kernel: ['approval.ts', 'attempt.ts', 'digest.ts', 'errors.ts', 'principals.ts', 'provider-model-id.ts', 'retention.ts', 'run.ts', 'tenant.ts', 'time.ts'],
    wire: [
      'attestation.ts', 'capabilities.ts', 'crypto.ts', 'device-assertion.ts', 'direct-channel/', 'hpke.ts',
      'pairing.ts', 'sealed-payload/', 'sealed-provider-secret.ts', 'total-parse.ts', 'webcrypto.ts', 'wire-scalars.ts',
    ],
    store: [
      'blob.ts', 'board.ts', 'clock.ts', 'device-assertion-replay.ts', 'mailbox.ts', 'ports-contract.ts', 'presence.ts', 'quota.ts', 'run-store.ts', 'sqlite-node.ts',
      'store-compatibility.ts', 'stores.ts', 'truth.ts',
    ],
    device: ['local-skill.ts'],
    host: ['device-assertion-auth.ts'],
    runtime: ['provider-model.ts'],
    platform: ['system-tool.ts'],
  },
  protocol: {
    entry: ['index.ts'],
    wire: [
      'agent-egress.ts', 'agent-event.ts', 'agent-home-projection.ts',
      'agent-memory.ts', 'base64url.ts', 'blob.ts', 'bot-turn-outcome-contract.ts', 'bot-turn-outcome.ts', 'capability-constants.ts',
      'codec.ts', 'constants.ts', 'e2ee-member.ts', 'envelope.ts', 'errors.ts', 'failure-reason.ts', 'host-offer-input.ts', 'http-api.ts',
      'input-preparation.ts', 'messages-agent.ts', 'messages-common.ts', 'messages-conn.ts', 'messages-task-lifecycle.ts',
      'messages-task-offer.ts', 'messages-task-terminal.ts', 'messages.ts', 'open-vocabulary.ts', 'pair-device-digest.ts', 'plain-json.ts',
      'provider-profile-binding.ts', 'provider-provisioning.ts', 'reaction-emoji.ts', 'result-schema.ts', 'routine-schedule.ts',
      'sealed-payload.ts', 'sealed-split-table.ts', 'steer-refusal.ts', 'terminal-projection.ts', 'version.ts', 'wire-additions.ts',
    ],
    host: ['extension-preview.ts'],
    'bot-collaboration': ['dream.ts', 'handoff-pack.ts', 'model-profile-merge.ts'],
    product: ['model-profiles.ts', 'report-layout-surface.ts', 'report-layout-testing.ts', 'report-layout.ts'],
  },
  keys: {
    entry: ['index.ts'],
    runtime: ['pi-api.ts', 'pi-model-config.ts', 'provider-profile-binding.ts', 'provider-profile-error.ts', 'provider-profile.ts', 'url.ts'],
    platform: [
      'command-runner.ts', 'errors.ts', 'linux-secret-service.ts', 'macos-keychain.ts', 'secret-name.ts', 'secret-scope.ts',
      'secret-store-call.ts', 'secret-store.ts', 'secret-value.ts', 'windows-credential-manager.ts',
    ],
    worker: ['pi-image-models.ts', 'pi-provider-projection.ts'],
    cli: ['bin/', 'pi-provider-launcher-core.ts'],
    device: [
      'anthropic-client.ts', 'credential-namespace.ts', 'custody.ts', 'headers.ts',
      'http.ts', 'model-discovery.ts', 'openai-client.ts', 'profile-store.ts', 'provider-credential-store.ts', 'provider-key-check.ts',
      'provider-secret-recovery.ts', 'registry.ts', 'sqlite-profile-store.ts', 'sqlite-support.ts',
      'store-compatibility.ts',
    ],
    product: [
      'model-route.ts', 'pi-catalog.ts', 'pi-model-catalog.generated.ts', 'pi-model-catalog.ts',
      'pi-runtime-defaults.generated.ts', 'provider-catalog.ts',
    ],
  },
  client: {
    entry: ['index.ts', 'daemon/config-schema/index.ts'],
    kernel: [
      'daemon/task-runner/constants.ts', 'daemon/task-runner/device-machine.ts',
    ],
    runtime: [
      'adapters/pi/memory-lane-contract.ts', 'adapters/sandbox-option.ts',
      'agent-memory/prepared-agent-memory.ts', 'agent-memory/prepared-agent-result.ts', 'agent-memory/prepared-capability.ts',
      'file-scope-types.ts', 'input-preparation.ts', 'mcp/authority-error.ts', 'mcp/client.ts', 'mcp/event-identity.ts', 'mcp/frame-limit.ts', 'mcp/observation.ts',
      'mcp/projection.ts', 'mcp/server-pool.ts', 'native-interactions.ts', 'runtime-contract/', 'runtime-detection.ts', 'runtime-failure.ts', 'runtime-unavailable.ts',
      'runtime-version-policy.ts', 'runtime/compare-runtime-semver.d.ts', 'runtime/compare-runtime-semver.js',
      'runtime/runtime-reader-types.ts', 'sdk-reserved-mcp.ts', 'service-environment-unavailable.ts', 'steer-not-delivered.ts',
      'testing/stub-runtime-descriptor.ts', 'tool-authorization.ts', 'types.ts', 'util/compare-code-units.ts', 'util/plain-data.ts',
      'util/rpc-frame.ts',
    ],
    store: ['util/sqlite-support.ts'],
    platform: [
      'adapters/process-tree.ts', 'adapters/taskkill-pid-set.ts', 'adapters/win32-job-object.ts',
      'daemon/retention/scratch.ts', 'daemon/win32-credential-api.ts',
      'lifecycle/control-chars.ts', 'lifecycle/create-service-lifecycle.ts', 'lifecycle/launchd.ts', 'lifecycle/managed-lifecycle.ts',
      'lifecycle/platform-command.ts', 'lifecycle/service-environment.ts', 'lifecycle/service-log.ts', 'lifecycle/service-types.ts',
      'lifecycle/service-unit.ts', 'lifecycle/systemd.ts', 'lifecycle/windows-user.ts', 'lifecycle/winsw.ts',
      'login-shell-environment.ts', 'platform/', 'runtime/owned-line-process.ts',
      'runtime/owned-terminal-process.ts', 'runtime/pipe-close.ts', 'runtime/process-table.ts', 'sdk-native-assets-pin.ts',
      'sdk-native-assets-runtime.ts', 'testing/device-credentials.ts', 'util/', 'windows-logon-registry.ts',
    ],
    worker: [
      'adapters/', 'bin/pi-durable-host.ts',
      'bin/pi-extension-factories.d.ts', 'bin/pi-extension-factories.js', 'bin/pi-host-network-defaults.ts', 'bin/pi-memory-lane.ts',
      'bin/pi-prepared-host.ts', 'bin/pi-rpc-host.ts', 'bin/pi-runtime-host.ts', 'bin/pi-session-runtime.ts',
      'bin/pi-subagent-file-scope.ts', 'bin/pi-subagent-gate.ts', 'bin/pi-todo-runtime.d.ts', 'bin/pi-todo-runtime.js',
      'file-scope-gate-binding.ts', 'file-scope-guard.ts', 'file-scope-launch.ts', 'file-scope-serialization.ts', 'file-scope-tools.ts',
      'runtime/', 'sdk-native-assets.ts', 'sdk-reserved-helper-host.ts', 'testing/index.ts', 'tool-authorization-ipc.ts',
      'util/agy-session-retention.ts', 'util/async-queue.ts', 'util/pi-session-retention.ts',
    ],
    device: [
      'accounts/',
      'agent-home-execution.ts', 'agent-home-fs.ts', 'agent-home-lease-markers.ts', 'agent-home-lease-scan.ts', 'agent-home-projection.ts',
      'agent-home-reader-retention.ts', 'agent-home-readers.ts', 'agent-home-writer.ts', 'agent-home.ts', 'agent-memory/index.ts',
      'agent-memory/mcp-server.ts', 'agent-memory/tool-manifest.ts', 'assertion-client/', 'daemon-config-invalid-error.ts',
      'daemon-config-runtime-ids.generated.ts', 'daemon-config-version-policy.ts', 'daemon/', 'host-extensions.ts', 'host-layout.ts',
      'local-state-relocation.ts', 'mcp-server/', 'mcp/', 'release-identity.ts', 'resident-memory.ts', 'sdk-reserved-helper-context.ts',
      'util/daemon-owner.ts',
    ],
    cli: [
      'adapters/packaging.ts', 'bin/agent-message-mcp-server.ts', 'bin/agent-result-mcp-server.ts', 'bin/byok-agent-memory-describe.ts',
      'bin/byok-agent-memory-mcp.ts', 'bin/byok-agent-message-mcp.ts', 'bin/byok-agent-result-mcp.ts', 'bin/byok-agent.ts',
      'bin/byok-pi-durable.ts', 'bin/byok-pi-prepared.ts', 'bin/byok-pi-rpc.ts',
      'bin/commands/', 'bin/config.ts', 'bin/official-release.ts',
      'bin/sdk-reserved-helper-runners.ts', 'bin/version.ts', 'daemon/config-schema/check.ts', 'diagnostics/', 'lifecycle/', 'sdk-hosting.ts', 'service-payload-manifest.ts',
    ],
  },
  cloud: {
    entry: ['index.ts'],
    store: [
      'agent-message-draft.ts', 'attempt-report.ts', 'attempt-transition.ts', 'blob-url-ttl.ts', 'coordination.ts', 'crypto/', 'e2ee-member.ts', 'errors.ts', 'head-approval.ts', 'live-dedup/', 'mailbox-wake.ts',
      'maintenance.ts', 'receipt-retention.ts', 'sealed-comparison.ts', 'stores/', 'task-archive.ts', 'task-events-wake.ts',
      'task-redaction.ts', 'tenant-stores.ts', 'truth/',
    ],
    host: [
      'agent-execution.ts', 'agent-home-projections.ts', 'agent-message-disposition.ts', 'api/', 'auth/', 'board-projection.ts',
      'capabilities.ts', 'cloud.ts', 'composition/', 'experimental/', 'handlers/', 'inbound.ts', 'input-images.ts', 'input-preparations.ts',
      'json-bytes.ts', 'offer-identity.ts', 'router/', 'sealed-ciphertext.ts', 'steer-control.ts', 'task-agent-message.ts',
      'terminal-result.ts',
    ],
  },
  'cloud-dataplane': {
    entry: ['index.ts'],
    store: [''],
  },
  server: {
    kernel: ['execution-core/canonical.ts', 'execution-core/run-decide.ts'],
    store: [
      'embedded-blob-access.ts', 'rate-limiter.ts', 'sqlite-support.ts',
      'store-compatibility.ts', 'stores.ts', 'stores/', 'wakes/store.ts', 'wakes/types.ts',
    ],
    host: [
      'event-queue.ts', 'execution-core/', 'index.ts', 'input-image-ref-error.ts', 'input-image-upload.ts', 'input-images.ts',
      'live-progress.ts', 'loopback.ts', 'maintenance-scheduler.ts', 'projection-waiters.ts', 'relay.ts', 'snapshot.ts', 'task-assertion.ts', 'task-events.ts',
      'task-handle.ts', 'types.ts', 'wakes/scheduler.ts',
    ],
  },
  'bot-collaboration': {
    entry: ['index.ts'],
    'bot-collaboration': [''],
    device: ['persona.ts'],
    cli: ['personal-host-device.ts'],
    product: ['personal-host.ts'],
    checks: ['channel-contract.test-support.ts', 'channel-contract.ts', 'l-test-host.test-support.ts', 'submit-result-measurement/', 'testing-host.ts'],
  },
  'market-data': {
    product: [''],
  },
  'watch-worker': {
    product: [''],
  },
  conformance: {
    checks: [''],
  },
  testkit: {
    checks: [''],
  },
};
