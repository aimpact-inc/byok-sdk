/**
 * `@byok-sdk/conformance` — one assertion source, every composition.
 *
 * A private workspace package that is never published and has no build step:
 * consumers resolve its TypeScript directly, which is fine because every
 * consumer is a test in this repo.
 *
 * It knows no backend. A composition takes this package as a devDependency and calls the suites with a factory, so the
 * store can use it without a cycle.
 */
export { runCoreConformance } from './core/harness';
export type { CoreCompositionFactory, CoreCompositionHandle } from './core/harness';

export { runCloudConformance } from './cloud/harness';
export type { CloudCompositionFactory, CloudCompositionHandle } from './cloud/harness';
export { runDeviceAssertionReplayConformance } from './device-assertion-replay';

export { runPairingSimulatorConformance } from './simulator/harness';
export type { PairingSimulatorCompositionFactory } from './simulator/harness';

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
