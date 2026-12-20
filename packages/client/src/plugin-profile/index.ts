// Host Manifest Loader for vertical plugins (#3402): Stage 3 capture, Stages
// 2–5 compile and whole-generation publish. Stage 1 is
// `@byok-sdk/protocol/plugin-manifest`.
export {
  PLUGIN_BUNDLE_FILE_MAX_BYTES,
  PLUGIN_BUNDLE_MAX_BYTES,
  PLUGIN_BUNDLE_MAX_FILES,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_TOOL_FIXTURES_DIR,
  pluginSnapshotDigest,
  pluginSnapshotIntact,
  snapshotPluginBundle,
  unsafePathSegment,
  type PluginBundleSnapshot,
  type PluginSnapshotFile,
  type PluginSnapshotResult,
} from './snapshot.js';
export {
  compilePluginProfile,
  PLUGIN_BUILTIN_WIDGET_CAPABILITIES,
  PLUGIN_RUNTIME_CAPABILITIES,
  PLUGIN_TOOL_FIXTURE_MAX_CASES,
  pluginCapabilityAvailable,
  pluginCapabilityDigest,
  pluginOperationReviewKey,
} from './compile.js';
export { compileSessionPreview } from './preview.js';
export {
  pluginDaemonSkillsParticipant,
  PluginDaemonSkillsError,
  type PluginSkillsDaemon,
} from './daemon-skills.js';
export {
  CompositionGenerationPublisher,
  pluginSnapshotStoreParticipant,
  PluginSnapshotStoreError,
  verifyPluginSnapshotDirectory,
  type CompositionGeneration,
  type CompositionGenerationLease,
  type CompositionGenerationParticipant,
  type PreparedGenerationChange,
  type PublishGenerationResult,
} from './generation.js';
export type {
  CompiledPluginProfile,
  CompiledPluginRoutine,
  CompiledPluginSlot,
  CompiledPluginSummary,
  CompiledPluginTool,
  CompiledPluginWriteBinding,
  CompiledUserPluginToolset,
  CompilePluginProfileResult,
  CompileSessionPreviewResult,
  HostPluginPolicy,
  PluginActivationStatus,
  PluginBundleInput,
  PluginDegradedNotice,
  PluginGenUiValidator,
  PluginHostKind,
  PluginPreviewFixtureCase,
  PluginPreviewLiveReads,
  PluginPreviewOverlay,
  PluginPreviewPolicy,
  PluginPreviewTool,
  PluginPreviewToolResult,
  PluginPreviewToolset,
  UserPluginApprovalGrant,
} from './types.js';
