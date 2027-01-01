// Check published @botiverse/oar types against BYOK brain adapters and readers.
import type { OarStartErrorClasses } from '../../packages/worker/src/adapters/runtime-start-failure.js';
import type { buildBrainEnvironment } from '../../packages/worker/src/runtime/environment.js';
import type { CodexProjection, CodexRecord } from '../../packages/worker/src/adapters/codex/projection.js';
import type * as NpmCodexDriver from '../../packages/worker/src/adapters/codex/npm-driver.js';
import type { BrainInputOptions } from '../../packages/brain/src/types.js';
import type { BrainFailureClass } from '../../packages/brain/src/runtime-contract/types.js';
import type * as AcpTypes from '../../packages/worker/src/adapters/acp-types.js';
import type * as OarStartErrors from '../../packages/worker/src/adapters/runtime-start-failure.js';
import type { ClaudeStreamSessionOptions } from '../../packages/worker/src/adapters/claude/stream-session.js';
import type { BrainAccountUsage, BrainModelCatalog } from '../../packages/brain/src/runtime/runtime-reader-types.js';
import type { RawDshSession } from '../../packages/worker/src/adapters/dsh/npm-driver.js';
import type { ReaderResults } from '../../packages/worker/src/adapters/npm-reader.js';
import type * as Suggestions from '../../packages/worker/src/runtime/oar-suggested-versions.js';
import type {
  AccountUsageSnapshot,
  AdapterSession,
  antigravityRuntime,
  AvailableInstallation,
  claudeRuntime,
  codexRuntime,
  ControlResult,
  dshRuntime,
  FailureClass,
  grokRuntime,
  ListModelsResult,
  ModelConfirmationError,
  opencodeRuntime,
  PublishedSuggestions,
  RawEvent,
  Runtime,
  RuntimeFailureError,
  Session,
  SessionCapabilityDeclaration,
  SessionNotFoundError,
  SessionUnavailableError,
  StartSession,
  UnsupportedOptionError,
} from '../../packages/worker/src/__tests__/support/oar-npm-types.js';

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

// The control view omits record metadata and widens string discriminators.
type ResponseBody = ControlResult['response']['body'];
// The agy adapter reads OAR's class on a refusal (input_too_large past the input bound).
type AcpNpmControl = {
  response: { body: {
    kind: WidenString<ResponseBody['kind']>;
    code?: WidenString<Field<ResponseBody, 'code'>>;
    reason?: Field<ResponseBody, 'reason'>;
    failure?: WidenString<Field<ResponseBody, 'failure'>>;
  } };
};
type NpmRecord = Pick<RawEvent, 'seq' | 'sessionId' | 'agentPath'> & {
  readonly kind: WidenString<RawEvent['kind']>;
  readonly body: unknown;
};
type NpmInput<T extends (...args: never[]) => unknown> = [input: Parameters<T>[0], options?: Pick<NonNullable<Parameters<T>[1]>, 'inputId' | 'images'>];

export type CheckInputOptions = Assert<Equal<BrainInputOptions, NonNullable<NpmInput<AdapterSession['prompt']>[1]>>>;
export type CheckProjectionRecord = Assert<Equal<Parameters<CodexProjection['consume']>[1], CodexRecord>>;
export type CheckProjectionInput = Assert<Assignable<RawEvent, Parameters<CodexProjection['consume']>[1]>>;

type AcpArgs = Parameters<AcpTypes.StartAcpSession>;
type AcpNpmSession = {
  readonly capabilities: Pick<Session['capabilities'], 'images'>;
  readonly id: Session['id'];
  prompt(...args: NpmInput<Session['prompt']>): Promise<AcpTypes.AcpControl>;
  queue(...args: NpmInput<Session['queue']>): Promise<AcpTypes.AcpControl>;
  withdraw?(...args: Parameters<NonNullable<Session['withdraw']>>): Promise<AcpTypes.AcpControl>;
  steer?(...args: NpmInput<NonNullable<Session['steer']>>): Promise<AcpTypes.AcpControl>;
  abort(...args: Parameters<Session['abort']>): Promise<AcpTypes.AcpControl>;
  records(): readonly AcpTypes.AcpRecord[];
  dispose: Session['dispose'];
};

export type CheckAcpBrainFailure = Assert<Assignable<RuntimeFailureError, OarStartErrors.OarRuntimeFailureError>>;
export type CheckAcpBrainFailureFields = Assert<Equal<Pick<RuntimeFailureError, 'name'>, Pick<OarStartErrors.OarRuntimeFailureError, 'name'>>>;
export type CheckAcpUnsupportedOption = Assert<Assignable<UnsupportedOptionError, OarStartErrors.OarUnsupportedOptionError>>;
export type CheckAcpUnsupportedOptionName = Assert<Equal<Pick<UnsupportedOptionError, 'name'>, Pick<OarStartErrors.OarUnsupportedOptionError, 'name'>>>;
export type CheckAntigravitySession = Assert<Assignable<Awaited<ReturnType<typeof antigravityRuntime.session>>, AcpTypes.RawAcpSession>>;
export type CheckAcpNotFound = Assert<Equal<OarStartErrors.OarSessionNotFoundError, SessionNotFoundError>>;
export type CheckAcpControl = Assert<Equal<AcpTypes.AcpControl, AcpNpmControl>>;
export type CheckAcpRecord = Assert<Equal<AcpTypes.AcpRecord, Flatten<NpmRecord>>>;
export type CheckAcpSession = Assert<Equal<AcpTypes.RawAcpSession, AcpNpmSession>>;
export type CheckAcpNpmSession = Assert<Assignable<Session, AcpTypes.RawAcpSession>>;
export type CheckAcpReturn = Assert<Equal<ReturnType<AcpTypes.StartAcpSession>, Promise<AcpTypes.RawAcpSession>>>;
export type CheckAcpNpmStart = Assert<Assignable<StartSession, AcpTypes.StartAcpSession>>;
export type CheckAcpHookRecord = Assert<Assignable<RawEvent, AcpTypes.AcpRecord>>;
export type CheckAcpEnv = Assert<Equal<Readonly<Awaited<ReturnType<typeof buildBrainEnvironment>>['env']>, AcpArgs[1]['env']>>;

// The SDK normalizes OAR's failure classes at the wire boundary.
export type CheckBrainFailureClass = Assert<Equal<BrainFailureClass, Exclude<FailureClass, 'model_refused' | 'runtime_exited'> | 'brain_exited'>>;
export type CheckAcpUnavailable = Assert<Equal<OarStartErrors.OarSessionUnavailableError, SessionUnavailableError>>;
export type CheckAcpModelConfirmation = Assert<Equal<OarStartErrors.OarModelConfirmationError, ModelConfirmationError>>;

// Claude sessions run on published `@botiverse/oar/runtimes/claude` via `#byok-npm-claude`.
type ClaudeExecutionOptions = 'effort' | 'serviceTier' | 'serviceTierFallback';
export type CheckClaudeExecutionOptions = Assert<Equal<
  Mutable<Pick<ClaudeStreamSessionOptions, ClaudeExecutionOptions>>,
  Mutable<Pick<Parameters<typeof claudeRuntime.session>[1], ClaudeExecutionOptions>>
>>;

export type CheckBrainMinVersionOmitted = Assert<Equal<Runtime['minVersion'], string | undefined>>;
export type CheckBrainSessionCapabilitiesOmitted = Assert<Equal<Runtime['sessionCapabilities'], ((installation: AvailableInstallation) => SessionCapabilityDeclaration) | undefined>>;

// Published npm OAR readers and brain sessions.
export type CheckClaudeListModels = Assert<Assignable<Awaited<ReturnType<typeof claudeRuntime.listModels>>, BrainModelCatalog>>;
export type CheckClaudeAccountUsage = Assert<Assignable<Awaited<ReturnType<typeof claudeRuntime.accountUsage>>, BrainAccountUsage>>;
export type CheckCodexListModels = Assert<Assignable<Awaited<ReturnType<typeof codexRuntime.listModels>>, BrainModelCatalog>>;
export type CheckCodexAccountUsage = Assert<Assignable<Awaited<ReturnType<typeof codexRuntime.accountUsage>>, BrainAccountUsage>>;
type NpmCodexSession = Awaited<ReturnType<typeof codexRuntime.session>>;
export type CheckCodexSession = Assert<Assignable<NpmCodexSession & Required<Pick<NpmCodexSession, 'steer'>>, NpmCodexDriver.RawCodexSession>>;
export type CheckCodexOpenOptions = Assert<Assignable<NpmCodexDriver.CodexOpenOptions, Parameters<typeof codexRuntime.session>[1]>>;
export type CheckCodexRecord = Assert<Assignable<ReturnType<Awaited<ReturnType<typeof codexRuntime.session>>['records']>[number], CodexRecord>>;
export type CheckCodexStartErrors = Assert<Equal<keyof typeof NpmCodexDriver.errors, keyof OarStartErrorClasses>>;
export type CheckDshListModels = Assert<Assignable<Awaited<ReturnType<typeof dshRuntime.listModels>>, BrainModelCatalog>>;
export type CheckDshSession = Assert<Assignable<Awaited<ReturnType<typeof dshRuntime.session>>, RawDshSession>>;
export type CheckDshMinVersion = Assert<Assignable<typeof dshRuntime.minVersion, string>>;
export type CheckAntigravityListModels = Assert<Assignable<Awaited<ReturnType<typeof antigravityRuntime.listModels>>, BrainModelCatalog>>;
export type CheckAntigravityAuth = Assert<Equal<Awaited<ReturnType<typeof antigravityRuntime.authStatus>>['kind'], ReaderResults['agy.auth']>>;
export type CheckAntigravityUsage = Assert<Assignable<Awaited<ReturnType<typeof antigravityRuntime.accountUsage>>, BrainAccountUsage>>;
export type CheckAntigravityMinVersion = Assert<Assignable<typeof antigravityRuntime.minVersion, string>>;
export type CheckGrokSession = Assert<Assignable<Awaited<ReturnType<typeof grokRuntime.session>>, AcpTypes.RawAcpSession>>;
export type CheckGrokListModels = Assert<Assignable<Awaited<ReturnType<typeof grokRuntime.listModels>>, BrainModelCatalog>>;
export type CheckGrokAccountUsage = Assert<Assignable<Awaited<ReturnType<typeof grokRuntime.accountUsage>>, BrainAccountUsage>>;
export type CheckOpencodeListModels = Assert<Assignable<Awaited<ReturnType<typeof opencodeRuntime.listModels>>, BrainModelCatalog>>;
export type CheckModelCatalog = Assert<Equal<BrainModelCatalog, ListModelsResult>>;
export type CheckUsageSnapshot = Assert<Assignable<AccountUsageSnapshot, BrainAccountUsage>>;
export type CheckUsageKinds = Assert<Equal<AccountUsageSnapshot['kind'], BrainAccountUsage['kind']>>;

export type CheckSuggestedManifestUrl = Assert<Assignable<typeof PublishedSuggestions.SUGGESTED_VERSIONS_URL, typeof Suggestions.SUGGESTED_BRAIN_VERSIONS_URL>>;
export type CheckSuggestedEntry = Assert<Equal<PublishedSuggestions.SuggestedVersionEntry, Suggestions.SuggestedBrainVersionEntry>>;
export type CheckSuggestedManifest = Assert<Equal<PublishedSuggestions.SuggestedVersionsManifest, Suggestions.SuggestedBrainVersionsManifest>>;
export type CheckSuggestedAdvice = Assert<Equal<PublishedSuggestions.SuggestedVersionAdvice, Suggestions.SuggestedBrainVersionAdvice>>;
export type CheckSuggestedSnapshot = Assert<Equal<typeof PublishedSuggestions.suggestedVersions, typeof Suggestions.suggestedBrainVersions>>;
export type CheckParseSuggested = Assert<Equal<typeof PublishedSuggestions.parseSuggestedVersions, typeof Suggestions.parseSuggestedBrainVersions>>;
export type CheckSuggestedLookup = Assert<Equal<typeof PublishedSuggestions.checkSuggestedVersion, typeof Suggestions.checkSuggestedVersion>>;
