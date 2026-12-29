/**
 * `@byok-sdk/conformance` — one assertion source, every composition.
 *
 * A private workspace package that is never published and has no build step:
 * consumers resolve its TypeScript directly, which is fine because every
 * consumer is a test in this repo.
 *
 * The dependency direction is strictly one way — `conformance → core + cloud`,
 * and nothing here depends on a durable adapter. A composition that wants to be
 * certified takes THIS package as a devDependency and calls
 * `runCoreConformance` / `runCloudConformance` with a factory, which is why
 * `@byok-sdk/cloud-dataplane` owns its own composition entry rather than this
 * package owning a file that imports it: an adapter⇄suite cycle is exactly the
 * edge that moving `CORE_PORT_*` into core's shipped source was meant to break.
 */
export { runCoreConformance, withComposition } from './core/index';
export type { CoreCompositionFactory, CoreCompositionHandle } from './core/index';

export {
  ackAndCollectMailbox,
  conformanceMailbox,
  CLOUD_CONFORMANCE_PORTS,
  runCloudConformance,
  withCloudComposition,
} from './cloud/index';
export type {
  CloudCompositionFactory,
  CloudCompositionHandle,
  CloudConformanceMailbox,
  CloudConformancePortName,
  CloudConformanceStores,
} from './cloud/index';
export { runHeadApprovalConformance } from './cloud/head-approval';
export { runDeviceAssertionReplayConformance } from './device-assertion-replay';
export type {
  DeviceAssertionReplayCompositionFactory,
  DeviceAssertionReplayCompositionHandle,
} from './device-assertion-replay';

export {
  runPairingSimulatorConformance,
  withPairingSimulatorComposition,
} from './simulator/index';
export type {
  PairingSimulatorComposition,
  PairingSimulatorCompositionFactory,
} from './simulator/index';

export { runCoreRetentionConformance } from './core/retention';

export { runCloudRetentionConformance } from './cloud/retention';

export type { ConformanceHostOptions } from './cloud/host';
export { runAgentMessageDraftConformance } from './cloud/agent-message-draft';
export type { AgentMessageDraftCompositionHandle, AgentMessageDraftCompositionFactory } from './cloud/agent-message-draft';

export { runE2eeMemberStoreConformance } from './cloud/e2ee-member';
export type { E2eeMemberCompositionHandle, E2eeMemberCompositionFactory } from './cloud/e2ee-member';

export { runAttemptRulesConformance } from './rules/attempt-rules';
export type { AttemptRulesComposition, AttemptRulesFactory } from './rules/attempt-host';

export { runRunRulesConformance } from './rules/run-rules';
export { runAppConformance } from './rules/app-rules';
export type { AppDatabase, AppProcess } from './rules/app-device';
export { runRunStoreConformance } from './rules/run-store-rules';
export type {
  RunStoreConformanceFactory,
  RunStoreConformanceHandle,
} from './rules/run-store-rules';
export type {
  RunKernelChange,
  RunKernelDecision,
  RunRulesComparison,
  RunRulesKernel,
  RunSubmitDecision,
} from './rules/run-rules';
export { readRunTable } from './rules/run-table';
export type {
  RunAttempt,
  RunConclusion,
  RunForgetCase,
  RunHome,
  RunPhase,
  RunQueue,
  RunRecord,
  RunRefusal,
  RunRetry,
  RunRuleCommand,
  RunState,
  RunStateRow,
  RunSubmission,
  RunSubmissionCase,
  RunTable,
  RunTableDecision,
  RunWritten,
} from './rules/run-table';

export { runDeviceRulesConformance } from './rules/device-rules';
export type { DeviceRuleDecide, DeviceRuleObserved } from './rules/device-rules';
export { readDeviceTable } from './rules/device-table';
export type {
  DeviceRuleCommand,
  DeviceRuleDecision,
  DeviceRuleEffect,
  DeviceRuleMessage,
  DeviceRuleNotSteered,
  DeviceRuleOffer,
  DeviceRuleOpen,
  DeviceRuleOpenFault,
  DeviceRulePhase,
  DeviceRuleRefusal,
  DeviceRuleReport,
  DeviceRuleRunner,
  DeviceRuleSaid,
  DeviceRuleState,
  DeviceRuleVerdict,
  DeviceTable,
} from './rules/device-table';
