export { runCommand } from './command-runner.js';
export { ByokKeysError } from './errors.js';
export { openKeyStore } from './key-store.js';
export type { KeyStoreOptions } from './key-store.js';
export { createService } from './lifecycle/create-service-lifecycle.js';
export type { CreateServiceOptions } from './lifecycle/create-service-lifecycle.js';
export type { LaunchdDeps } from './lifecycle/launchd.js';
export type { HeldService, ManagedService } from './lifecycle/managed-lifecycle.js';
export { applyLoginShellEnvironment } from './lifecycle/service-environment.js';
export type {
  Service,
  ServiceDefinition,
  ServiceInstallOptions,
  ServiceProgram,
  ServiceStatusResult,
  ServiceWindowsOptions,
} from './lifecycle/service-types.js';
export { ServiceUnitError } from './lifecycle/service-unit.js';
export type { SystemdDeps } from './lifecycle/systemd.js';
export type { WinswDeps } from './lifecycle/winsw.js';
export {
  RuntimeEnvironmentUnavailableError,
  setLoginShellSnapshotSource,
  setWindowsLogonRegistrySource,
} from './login-shell-environment.js';
export type { LoginShellSnapshot, ServiceEnvironmentRecord, ServiceEnvironmentStatus } from './login-shell-environment.js';
export { RuntimeDisposalFailure } from './platform/disposal-failure.js';
export type { RuntimeDisposalFailureInput, RuntimeDisposalStage } from './platform/disposal-failure.js';
export {
  DeviceCredentialCommandAbortedError,
  DeviceCredentialInteractionRequiredError,
  DeviceCredentialStoreError,
  DeviceCredentialStoreUnavailableError,
  DeviceCredentialUnknownEntryError,
} from './platform/os-credential-entry.js';
export type {
  DeviceCredentialBackend,
  DeviceCredentialConfig,
  DeviceCredentials,
  DeviceMetadata,
  DeviceRecord,
  OsCredentialEntryOptions,
  PairingAttempt,
} from './platform/os-credential-entry.js';
export { createOwnedLineProcessSpawn } from './platform/owned-line-process.js';
export type { OwnedSpawnDependencies } from './platform/owned-line-process.js';
export type { OwnedProcessGroupLedger, OwnedProcessGroupReap, OwnedProcessGroupRecord } from './platform/process-tree.js';
export { DirectoryNoSymlinkError, FileScopeGuardError } from './platform/safe-file.js';
export { ScratchRootPathError, createExecutionScratch } from './platform/scratch.js';
export type { ExecutionScratch } from './platform/scratch.js';
export {
  BYOK_SDK_HELPER_SUBCOMMAND,
  bundledSdkHelperHost,
  resolveSdkReservedHelperBin,
} from './platform/sdk-reserved-helper-host.js';
export type { ResolvedSdkReservedHelperBin, SdkHelperHostConfig, SdkReservedHelperKind } from './platform/sdk-reserved-helper-host.js';
export { Win32JobObjectFailure, assignOwnedProcessToJob } from './platform/win32-job-object.js';
export type { OwnedTreeJob } from './platform/win32-job-object.js';
export { loadSdkKoffiAsset } from './sdk-native-assets-runtime.js';
export { DEFAULT_SECRET_SERVICE_PREFIX, InMemoryKeyStore } from './secret-store.js';
export type { KeyStore } from './secret-store.js';
export { MAX_SECRET_BYTES } from './secret-value.js';
export { resolveSystemTool } from './system-tool.js';
export { copyAgentMemoryHelperAssets, resolveAgentMemoryFilesystemHelper } from './util/agent-memory-helper-release.js';
export type { CopyAgentMemoryHelperAssetsOptions } from './util/agent-memory-helper-release.js';
export { ConfiguredPathLinkError } from './util/fold-name-aliases.js';
export { PathMutationGateBusyError, acquirePathMutationGate } from './util/path-mutation-gate.js';
export type { PathMutationGate } from './util/path-mutation-gate.js';
export {
  PrivateDirectoryRefusedError,
  PrivateSocketInUseError,
  PrivateSocketModeError,
  PrivateSocketPathError,
} from './util/private-unix-socket.js';
export { ensureSecureDir } from './util/secure-dir.js';
export type { EnsureSecureDirOptions } from './util/secure-dir.js';
export type { WindowsLogonRegistry, WindowsRegistryString } from './windows-logon-registry.js';
