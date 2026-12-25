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
  SaasHostRefusalError,
  createExperimentalSaasHost,
  createProcessLocalSaasHostStore,
  evaluateSaasHostEnvironment,
  operationDigest,
  operationKey,
} from '../composition/saas-host.js';
export type {
  CapabilityActor,
  DesensitizedDeclarationInspection,
  DesensitizedTenantAccount,
  EnvironmentDependency,
  ExperimentalSaasHost,
  ExperimentalSaasHostOptions,
  HarnessCapabilityRequirements,
  RegisteredSaasCapability,
  RevokeTenantCapabilityOptions,
  RevokeTenantCapabilityResult,
  SaasHostAccountLookup,
  SaasHostAccountPort,
  SaasHostAdmissionAccepted,
  SaasHostAdmissionRefusal,
  SaasHostAdmissionRequest,
  SaasHostAdmissionResult,
  SaasHostBlocker,
  SaasHostCapability,
  SaasHostDispatchRequest,
  SaasHostDispatchResult,
  SaasHostEnvironmentEvaluation,
  SaasHostGrantRevocation,
  SaasHostReceiptSettleResult,
  SaasHostRefusalCode,
  SaasHostRequirements,
  SaasHostStore,
  SaasHostTaskIntent,
  SaasHostTaskOwnership,
  SaasHostTaskOwnershipClaim,
  SaasHostTaskOwnershipClaimInput,
  SaasHostTaskState,
  TenantAccountStatus,
  TenantCapabilityGrant,
  TenantExecutionReceipt,
} from '../composition/saas-host.js';
