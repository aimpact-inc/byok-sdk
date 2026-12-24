/**
 * `@byok-sdk/cloud/experimental/saas-host`
 *
 * @experimental
 * Public barrel for the single-process, default process-local Topology H SaaS Host
 * test harness. Exports only read-only orchestration, state ports, and
 * process-local test store; root `@byok-sdk/cloud` stays unchanged.
 */
export {
  ProcessLocalSaasHostStore,
  createProcessLocalSaasHostStore,
} from '../stores/process-local-saas-host.js';
export {
  SaasHostRefusalError,
  createExperimentalSaasHost,
  evaluateSaasHostEnvironment,
  operationDigest,
  operationKey,
} from '../composition/saas-host.js';
export type {
  CapabilityActor,
  DesensitizedTenantAccount,
  SaasHostAccountLookup,
  SaasHostAccountPort,
  SaasHostGrantRevocation,
  SaasHostReceiptSettleResult,
  SaasHostStore,
  SaasHostTaskIntent,
  SaasHostTaskOwnership,
  SaasHostTaskOwnershipClaim,
  SaasHostTaskOwnershipClaimInput,
  TenantAccountStatus,
  TenantCapabilityGrant,
  TenantExecutionReceipt,
} from '../stores/saas-host-port.js';
export type {
  DesensitizedDeclarationInspection,
  EnvironmentDependency,
  ExperimentalSaasHost,
  ExperimentalSaasHostOptions,
  HarnessCapabilityRequirements,
  RegisteredSaasCapability,
  RevokeTenantCapabilityOptions,
  RevokeTenantCapabilityResult,
  SaasHostAdmissionAccepted,
  SaasHostAdmissionRefusal,
  SaasHostAdmissionRequest,
  SaasHostAdmissionResult,
  SaasHostBlocker,
  SaasHostCapability,
  SaasHostDispatchRequest,
  SaasHostDispatchResult,
  SaasHostEnvironmentEvaluation,
  SaasHostRefusalCode,
  SaasHostRequirements,
  SaasHostTaskState,
} from '../composition/saas-host.js';
