import type { OarStartErrorClasses } from '../../packages/client/src/adapters/runtime-start-failure';
type ErrorExports<M> = Extract<keyof M, `${string}Error`>;
// Check source types across the private JS/declaration boundary.
// The bridge exposes a smaller surface than the full OAR adapter.
import type * as HostBridge from '../../packages/client/src/runtime/oar-host.js';
import type * as VendorHost from '../../packages/client/vendor/oar/shared/byok-host.js';
import type { AdapterSession, ControlResult, RawEvent, Session, StartSession } from '../../packages/client/vendor/oar/contracts/session.js';
import type { spawnOwnedLineProcess } from '../../packages/client/src/runtime/owned-line-process.js';
import type { spawnOwnedTerminalProcess } from '../../packages/client/src/runtime/owned-terminal-process.js';
import type { buildRuntimeEnvironment } from '../../packages/client/src/runtime/environment.js';
import type { CodexProjection, CodexRecord } from '../../packages/client/src/adapters/codex/projection.js';
import type * as NpmCodexDriver from '../../packages/client/src/adapters/codex/npm-driver.js';
import type { SessionNotFoundError as VendorSessionNotFoundError } from '../../packages/client/vendor/oar/contracts/session-not-found-error.js';
import type { SessionUnavailableError as VendorSessionUnavailableError } from '../../packages/client/vendor/oar/contracts/session-unavailable-error.js';

type Assert<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
    ? (<T>() => T extends B ? 1 : 2) extends (<T>() => T extends A ? 1 : 2) ? true : false
    : false;
type Assignable<A, B> = [A] extends [B] ? true : false;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Flatten<T> = { [K in keyof T]: T[K] };
type Field<T, K extends PropertyKey> = T extends unknown ? K extends keyof T ? T[K] : never : never;
type WidenString<T> = T extends string ? string : T;

// Verify the thin-seam host scope bridge matches vendor/oar/shared/byok-host.ts and real SDK transports.
export type CheckHostExports = Assert<Equal<keyof typeof HostBridge, 'runWithByokOarHost' | 'currentByokHost' | 'requireByokHost'>>;
export type CheckHostBridgeToVendor = Assert<Assignable<HostBridge.ByokOarHost, VendorHost.ByokOarHost>>;
export type CheckHostSpawnLine = Assert<Assignable<typeof spawnOwnedLineProcess, NonNullable<VendorHost.ByokOarHost['spawnLineProcess']>>>;
export type CheckHostSpawnTerminal = Assert<Assignable<typeof spawnOwnedTerminalProcess, NonNullable<VendorHost.ByokOarHost['spawnTerminal']>>>;
export type CheckHostExitError = Assert<Equal<
  ReturnType<ReturnType<typeof spawnOwnedLineProcess>['exitError']>,
  ReturnType<NonNullable<VendorHost.ByokLineProcess['exitError']>>
>>;

// The control view omits record metadata and widens string discriminators.
// Numeric and null exit codes must still come from the vendor response union.
type ResponseBody = ControlResult['response']['body'];
type BridgeControl = {
  response: { body: {
    kind: WidenString<ResponseBody['kind']>;
    code?: WidenString<Field<ResponseBody, 'code'>>;
    reason?: Field<ResponseBody, 'reason'>;
  } };
};
// The agy adapter reads OAR's class on a refusal (input_too_large past the input bound).
type AcpBridgeControl = {
  response: { body: {
    kind: WidenString<ResponseBody['kind']>;
    code?: WidenString<Field<ResponseBody, 'code'>>;
    reason?: Field<ResponseBody, 'reason'>;
    failure?: WidenString<Field<ResponseBody, 'failure'>>;
  } };
};
type BridgeRecord = Pick<RawEvent, 'seq' | 'sessionId' | 'agentPath'> & {
  readonly kind: WidenString<RawEvent['kind']>;
  readonly body: unknown;
};
type BridgeInput<T extends (...args: never[]) => unknown> = [input: Parameters<T>[0], options?: Pick<NonNullable<Parameters<T>[1]>, 'inputId' | 'images'>];
import type { RuntimeInputOptions } from '../../packages/client/src/types.js';
export type CheckInputOptions = Assert<Equal<RuntimeInputOptions, NonNullable<BridgeInput<AdapterSession['prompt']>[1]>>>;
export type CheckProjectionRecord = Assert<Equal<Parameters<CodexProjection['consume']>[1], CodexRecord>>;
export type CheckProjectionInput = Assert<Assignable<RawEvent, Parameters<CodexProjection['consume']>[1]>>;

// The ACP bridge: upstream StartSession signature over runWithByokOarHost.
import type * as AcpBridge from '../../packages/client/src/runtime/acp-session-runtime.js';
import type { AcpError as VendorAcpError } from '../../packages/client/vendor/oar/shared/acp/errors.js';
import type { RuntimeFailureError as VendorRuntimeFailureError } from '../../packages/client/vendor/oar/contracts/runtime-failure-error.js';
import type { UnsupportedOptionError as VendorUnsupportedOptionError } from '../../packages/client/vendor/oar/contracts/errors.js';
import type { ModelConfirmationError as VendorModelConfirmationError } from '../../packages/client/vendor/oar/contracts/model-confirmation-error.js';
import type { grokSession as vendorGrokSession } from '../../packages/client/vendor/oar/runtimes/grok/session.js';
import type { antigravitySession as vendorAntigravitySession } from '../../packages/client/vendor/oar/runtimes/antigravity/session.js';

type AcpBridgeArgs = Parameters<AcpBridge.StartAcpSession>;

type AcpBridgeSession = {
  readonly capabilities: Pick<Session['capabilities'], 'images'>;
  readonly id: Session['id'];
  prompt(...args: BridgeInput<Session['prompt']>): Promise<AcpBridge.AcpControl>;
  queue(...args: BridgeInput<Session['queue']>): Promise<AcpBridge.AcpControl>;
  withdraw?(...args: Parameters<NonNullable<Session['withdraw']>>): Promise<AcpBridge.AcpControl>;
  steer?(...args: BridgeInput<NonNullable<Session['steer']>>): Promise<AcpBridge.AcpControl>;
  abort(...args: Parameters<Session['abort']>): Promise<AcpBridge.AcpControl>;
  records(): readonly AcpBridge.AcpRecord[];
  dispose: Session['dispose'];
};

export type CheckAcpExports = Assert<Equal<keyof typeof AcpBridge, keyof OarStartErrorClasses | 'AcpError' | 'cursorSession' | 'cursorListModels'>>;
import type { cursorSession as CursorSessionImplementation } from '../../packages/client/src/runtime/cursor-acp-profile.js';
import type { cursorListModels as CursorListModelsImplementation } from '../../packages/client/src/runtime/cursor-list-models.js';
export type CheckCursorSessionBridge = Assert<Assignable<typeof CursorSessionImplementation, AcpBridge.StartAcpSession>>;
export type CheckCursorListModelsBridge = Assert<Equal<typeof CursorListModelsImplementation, typeof AcpBridge.cursorListModels>>;
export type CheckAcpRuntimeFailure = Assert<Assignable<VendorRuntimeFailureError, AcpBridge.RuntimeFailureError>>;
export type CheckAcpRuntimeFailureFields = Assert<Equal<Pick<VendorRuntimeFailureError, 'name'>, Pick<AcpBridge.RuntimeFailureError, 'name'>>>;
export type CheckAcpUnsupportedOption = Assert<Assignable<VendorUnsupportedOptionError, AcpBridge.UnsupportedOptionError>>;
export type CheckAcpUnsupportedOptionName = Assert<Equal<Pick<VendorUnsupportedOptionError, 'name'>, Pick<AcpBridge.UnsupportedOptionError, 'name'>>>;
export type CheckGrokVendor = Assert<Equal<typeof vendorGrokSession, StartSession>>;
export type CheckAntigravityVendor = Assert<Equal<typeof vendorAntigravitySession, StartSession>>;
export type CheckAntigravityBridge = Assert<Assignable<Awaited<ReturnType<typeof antigravityRuntime.session>>, AcpBridge.RawAcpSession>>;
export type CheckAcpNotFound = Assert<Equal<AcpBridge.SessionNotFoundError, VendorSessionNotFoundError>>;
export type CheckAcpNotFoundConstructor = Assert<Equal<
  ConstructorParameters<typeof AcpBridge.SessionNotFoundError>,
  ConstructorParameters<typeof VendorSessionNotFoundError>
>>;
export type CheckAcpControl = Assert<Equal<AcpBridge.AcpControl, AcpBridgeControl>>;
export type CheckAcpRecord = Assert<Equal<AcpBridge.AcpRecord, Flatten<BridgeRecord>>>;
export type CheckAcpSession = Assert<Equal<AcpBridge.RawAcpSession, AcpBridgeSession>>;
export type CheckAcpVendorSession = Assert<Assignable<Session, AcpBridge.RawAcpSession>>;
export type CheckAcpReturn = Assert<Equal<ReturnType<AcpBridge.StartAcpSession>, Promise<AcpBridge.RawAcpSession>>>;
export type CheckAcpVendorStart = Assert<Assignable<StartSession, AcpBridge.StartAcpSession>>;
export type CheckAcpPermissionHook = Assert<Assignable<
  (request: AcpBridge.AcpPermissionRequest) => AcpBridge.AcpPermissionResponse,
  NonNullable<VendorHost.ByokOarHost['onAcpPermission']>
>>;
export type CheckAcpHookRecord = Assert<Assignable<RawEvent, AcpBridge.AcpRecord>>;
export type CheckAcpEnv = Assert<Equal<Readonly<Awaited<ReturnType<typeof buildRuntimeEnvironment>>['env']>, AcpBridgeArgs[1]['env']>>;

// The SDK normalizes OAR's failure classes at the wire boundary.
import type { FailureClass } from '../../packages/client/vendor/oar/contracts/failure.js';
import type { RuntimeFailureClass } from '../../packages/protocol/src/index.js';

export type CheckRuntimeFailureClass = Assert<Equal<RuntimeFailureClass, Exclude<FailureClass, 'model_refused'>>>;

export type CheckAcpUnavailable = Assert<Equal<AcpBridge.SessionUnavailableError, VendorSessionUnavailableError>>;
export type CheckAcpStartErrors = Assert<Equal<ErrorExports<typeof AcpBridge>, keyof OarStartErrorClasses | 'AcpError'>>;
export type CheckAcpTransportError = Assert<Equal<AcpBridge.AcpError, VendorAcpError>>;
export type CheckAcpModelConfirmation = Assert<Equal<AcpBridge.ModelConfirmationError, VendorModelConfirmationError>>;

// Claude sessions run on published `@botiverse/oar/runtimes/claude` via `#byok-npm-claude`.
import type { ClaudeStreamSessionOptions } from '../../packages/client/src/adapters/claude/stream-session.js';
type ClaudeExecutionOptions = 'effort' | 'serviceTier' | 'serviceTierFallback';
export type CheckClaudeExecutionOptions = Assert<Equal<
  Mutable<Pick<ClaudeStreamSessionOptions, ClaudeExecutionOptions>>,
  Mutable<Pick<Parameters<typeof claudeRuntime.session>[1], ClaudeExecutionOptions>>
>>;

import type { Runtime as VendorRuntime } from '../../packages/client/vendor/oar/contracts/runtime.js';
export type CheckRuntimeMinVersionOmitted = Assert<Equal<VendorRuntime['minVersion'], string | undefined>>;
export type CheckRuntimeSessionCapabilitiesOmitted = Assert<Equal<VendorRuntime['sessionCapabilities'], ((installation: import('../../packages/client/vendor/oar/contracts/installation.js').AvailableInstallation) => import('../../packages/client/vendor/oar/contracts/runtime.js').SessionCapabilityDeclaration) | undefined>>;

// Published npm OAR readers and npm DSH session contract.
import type { ListModelsResult } from '../../packages/client/vendor/oar/contracts/list-models.js';
import type { AccountUsageSnapshot } from '../../packages/client/vendor/oar/contracts/account-usage.js';
import type { RuntimeAccountUsage, RuntimeModelCatalog } from '../../packages/client/src/runtime/runtime-reader-types.js';
import type { RawDshSession } from '../../packages/client/src/adapters/dsh/npm-driver.js';
import type { antigravityRuntime, claudeRuntime, codexRuntime, dshRuntime, grokRuntime, PublishedSuggestions } from '../../packages/client/src/__tests__/support/oar-npm-types.js';
export type CheckClaudeListModels = Assert<Assignable<Awaited<ReturnType<typeof claudeRuntime.listModels>>, RuntimeModelCatalog>>;
export type CheckClaudeAccountUsage = Assert<Assignable<Awaited<ReturnType<typeof claudeRuntime.accountUsage>>, RuntimeAccountUsage>>;
export type CheckCodexListModels = Assert<Assignable<Awaited<ReturnType<typeof codexRuntime.listModels>>, RuntimeModelCatalog>>;
export type CheckCodexAccountUsage = Assert<Assignable<Awaited<ReturnType<typeof codexRuntime.accountUsage>>, RuntimeAccountUsage>>;
type NpmCodexSession = Awaited<ReturnType<typeof codexRuntime.session>>;
export type CheckCodexSession = Assert<Assignable<NpmCodexSession & Required<Pick<NpmCodexSession, 'steer'>>, NpmCodexDriver.RawCodexSession>>;
export type CheckCodexOpenOptions = Assert<Assignable<NpmCodexDriver.CodexOpenOptions, Parameters<typeof codexRuntime.session>[1]>>;
export type CheckCodexRecord = Assert<Assignable<ReturnType<Awaited<ReturnType<typeof codexRuntime.session>>['records']>[number], CodexRecord>>;
export type CheckCodexStartErrors = Assert<Equal<keyof typeof NpmCodexDriver.errors, keyof OarStartErrorClasses>>;
export type CheckDshListModels = Assert<Assignable<Awaited<ReturnType<typeof dshRuntime.listModels>>, RuntimeModelCatalog>>;
export type CheckDshSession = Assert<Assignable<Awaited<ReturnType<typeof dshRuntime.session>>, RawDshSession>>;
export type CheckDshMinVersion = Assert<Assignable<typeof dshRuntime.minVersion, string>>;
export type CheckAntigravityListModels = Assert<Assignable<Awaited<ReturnType<typeof antigravityRuntime.listModels>>, RuntimeModelCatalog>>;
import type { ReaderResults } from '../../packages/client/src/adapters/npm-reader.js';
export type CheckAntigravityAuth = Assert<Equal<Awaited<ReturnType<typeof antigravityRuntime.authStatus>>['kind'], ReaderResults['agy.auth']>>;
export type CheckAntigravityUsage = Assert<Assignable<Awaited<ReturnType<typeof antigravityRuntime.accountUsage>>, RuntimeAccountUsage>>;
export type CheckGrokSession = Assert<Assignable<Awaited<ReturnType<typeof grokRuntime.session>>, AcpBridge.RawAcpSession>>;
export type CheckGrokListModels = Assert<Assignable<Awaited<ReturnType<typeof grokRuntime.listModels>>, RuntimeModelCatalog>>;
export type CheckGrokAccountUsage = Assert<Assignable<Awaited<ReturnType<typeof grokRuntime.accountUsage>>, RuntimeAccountUsage>>;
export type CheckModelCatalog = Assert<Equal<RuntimeModelCatalog, ListModelsResult>>;
export type CheckUsageSnapshot = Assert<Assignable<AccountUsageSnapshot, RuntimeAccountUsage>>;
export type CheckUsageKinds = Assert<Equal<AccountUsageSnapshot['kind'], RuntimeAccountUsage['kind']>>;

import type * as Suggestions from '../../packages/client/src/runtime/oar-suggested-versions.js';
export type CheckSuggestedManifestUrl = Assert<Assignable<typeof PublishedSuggestions.SUGGESTED_VERSIONS_URL, typeof Suggestions.SUGGESTED_RUNTIME_VERSIONS_URL>>;
export type CheckSuggestedEntry = Assert<Equal<PublishedSuggestions.SuggestedVersionEntry, Suggestions.SuggestedRuntimeVersionEntry>>;
export type CheckSuggestedManifest = Assert<Equal<PublishedSuggestions.SuggestedVersionsManifest, Suggestions.SuggestedRuntimeVersionsManifest>>;
export type CheckSuggestedAdvice = Assert<Equal<PublishedSuggestions.SuggestedVersionAdvice, Suggestions.SuggestedRuntimeVersionAdvice>>;
export type CheckSuggestedSnapshot = Assert<Equal<typeof PublishedSuggestions.suggestedVersions, typeof Suggestions.suggestedRuntimeVersions>>;
export type CheckParseSuggested = Assert<Equal<typeof PublishedSuggestions.parseSuggestedVersions, typeof Suggestions.parseSuggestedRuntimeVersions>>;
export type CheckSuggestedLookup = Assert<Equal<typeof PublishedSuggestions.checkSuggestedVersion, typeof Suggestions.checkSuggestedVersion>>;
