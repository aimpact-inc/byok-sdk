// @stage-e-manual-barrel
/** Names that only the other SDK packages use. No public API: they change without a note. */
export type { CommandRunner } from './command-runner.js';
export { BYOK_KEYS_ERROR_CODES } from './errors.js';
export type { ByokKeysErrorCode } from './errors.js';
export { createManagedService } from './lifecycle/create-service-lifecycle.js';
export { queryLaunchdService } from './lifecycle/launchd.js';
export { SERVICE_FLAG } from './lifecycle/service-environment.js';
export {
  boundServiceRedirectLogs,
  inspectServiceLogs,
  routeProcessOutputToDaemonLog,
} from './lifecycle/service-log.js';
export { nodeAgentProgram, sanitizeServiceName } from './lifecycle/service-types.js';
export type { ServiceManagerQuery } from './lifecycle/service-types.js';
export { inspectServiceOwnerRecord, serviceLauncherPath, throwPublicCommandTimeout } from './lifecycle/service-unit.js';
export type { ServiceRegistration } from './lifecycle/service-unit.js';
export { querySystemdService, systemdLocalUserUid } from './lifecycle/systemd.js';
export { queryWindowsUserService, resolveWindowsUserSid } from './lifecycle/windows-user.js';
export type { WindowsSidResolver } from './lifecycle/windows-user.js';
export { queryWinswService } from './lifecycle/winsw.js';
export { LinuxSecretServiceSecretStore } from './linux-secret-service.js';
export {
  loginShellSnapshot,
  pinLiveHome,
  serviceEnvironmentStatus,
  windowsLogonRegistry,
} from './login-shell-environment.js';
export { MacOsKeychainSecretStore } from './macos-keychain.js';
export {
  acquireAgySessionRetention,
  AGY_COORDINATOR_STORE,
  agySessionPaths,
  agySessionStoreOf,
  brandAgySessionStore,
  isAgyConversationFileName,
} from './platform/agy-session-retention.js';
export { isRuntimeDisposalFailure } from './platform/disposal-failure.js';
export { folderEntries, folderListing } from './platform/folder-listing.js';
export { asRecord } from './platform/json-record.js';
export type { JsonRecord } from './platform/json-record.js';
export {
  DEVICE_ENROLLMENT_ENTRY_ACCOUNT,
  OS_CREDENTIAL_ENTRY_MAX_BYTES,
  OsCredentialEntry,
} from './platform/os-credential-entry.js';
export { spawnOwnedLineProcess } from './platform/owned-line-process.js';
export { createOwnedTerminalProcessSpawn } from './platform/owned-terminal-process.js';
export {
  acquirePiSessionDiscovery,
  acquirePiSessionRebinding,
  acquirePiSessionRetention,
  acquirePiSessionWriter,
} from './platform/pi-session-retention.js';
export type { PiSessionRetentionLease } from './platform/pi-session-retention.js';
export { descendantsOf, observeProcessTable, signalEntries } from './platform/process-table.js';
export type {
  ProcessEntry,
  ProcessTable,
  ProcessTableObservation,
  ProcessTableSource,
} from './platform/process-table.js';
export {
  adoptOwnedProcessTree,
  attachOwnedProcessGroupLedger,
  disposeOwnedProcessTree,
  ownedProcessGroupRuns,
  reapOwnedProcessGroups,
  requestOwnedProcessTreeTermination,
  withOwnedProcessTree,
} from './platform/process-tree.js';
export {
  assertSupportedFileScopePlatform,
  createDirectoryNoSymlinkWith,
  ensureDirectoryNoSymlink,
  ensureDirectoryNoSymlinkWith,
  isFsErrno,
  isWithinPath,
  nodeFileScopeIo,
  resolveFileScopeGrant,
  syncDirectoryParent,
  syncDirectoryParents,
  syncExistingDirectoryChain,
  verifyRegularFileNoFollow,
  win32FileScopePath,
} from './platform/safe-file.js';
export type {
  FileScopeIo,
  FileScopeOpenFile,
  FileScopeStat,
  ResolveFileScopeGrantInput,
} from './platform/safe-file.js';
export { GROK_HOME_DIRECTORY, HELD_LOGIN_RESOLUTION, heldLogin, heldLogins } from './platform/scratch-held-login.js';
export {
  createDaemonScratch,
  defaultScratchRoot,
  EXECUTION_SCRATCH_TOKEN,
  privateDirectory,
  ScratchRoot,
  scratchRootSocketBudget,
  validateScratchRoot,
} from './platform/scratch.js';
export { sdkReservedHelperKinds } from './platform/sdk-reserved-helper-host.js';
export { VERSION_ID } from './platform/version-id.js';
export { KOFFI } from './sdk-native-assets-pin.js';
export { assertSecretName } from './secret-name.js';
export { sanitizeSecretStoreError, secretStoreCall } from './secret-store-call.js';
export { isPortableSecretValue } from './secret-value.js';
export { assertNoNulSpawnInput, spawnStartError } from './system-tool.js';
export { AGENT_MEMORY_HELPER_RELEASE } from './util/agent-memory-helper-release-pin.js';
export { verifyAgentMemoryFilesystemHelper } from './util/agent-memory-helper-release.js';
export { atomicWriteFile } from './util/atomic-write.js';
export { comparablePath } from './util/comparable-path.js';
export { DurableJsonlFile } from './util/durable-jsonl.js';
export { resolveExistingAncestor } from './util/existing-ancestor.js';
export type { ExistingAncestor } from './util/existing-ancestor.js';
export { sameContent, sameFile } from './util/file-state.js';
export { foldNameAliases } from './util/fold-name-aliases.js';
export { createJsonlLineDecoder, readJsonlLines } from './util/jsonl-lines.js';
export { resolveMachineId } from './util/machine-id.js';
export {
  acquirePathMutationGates,
  resolvePathWithoutCreate,
  withGateReleaseFailures,
} from './util/path-mutation-gate.js';
export {
  ensureOwnedPrivateDirectory,
  listenPrivateUnixSocket,
  openPrivatePipe,
  privateSocketEndpoint,
  probeSocketListener,
  reclaimPrivateSocketFallbackDirectory,
} from './util/private-unix-socket.js';
export {
  isLiveProcessState,
  killProcessGroupsUntilGone,
  processSignalState,
  readProcessGroupRows,
} from './util/process-signal-state.js';
export {
  createPrivateTempDir,
  ensurePiProjectionDir,
  ensureSecureFile,
  ensureSecureStoreRoot,
  isModeNot0700,
} from './util/secure-dir.js';
export {
  installationHoldsStart,
  readInstallPointer,
  readServiceInstallationRecord,
  serviceInstallationRecordPath,
} from './util/service-installation-record.js';
export type { InstallPointer, ServiceInstallationRecord } from './util/service-installation-record.js';
export { runDeviceCommand } from './util/system-command.js';
export { abortableSleep, MAX_TIMER_DELAY_MS } from './util/timer-delay.js';
export { releaseAfterFailure, withRelease } from './util/with-release.js';
export { WindowsCredentialManagerSecretStore } from './windows-credential-manager.js';
