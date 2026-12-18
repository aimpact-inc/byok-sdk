/**
 * The settings bridge domain: device status, settings and diagnostics export. Owned by A5 #1809.
 * Methods are named `settings.<verb>`; the Host handlers live in `src/host/settings/domain.ts`.
 */
import type { BridgeDomain } from '../domain.ts';
import type {
  ClearProviderExhaustionParams, DeviceParams, DeviceView, DreamingSetting, HostSettings, NextPromptSetting, ProvidersView,
  RemoveSkillParams, RemoveToolsetParams, SetProvidersParams, SkillFolderParams,
  SkillsLibraryView, SkillsMutationResult, ToolsetMutationResult, ToolsetRegistryView,
} from '../../host/settings/types.ts';

export type {
  BotProviderSettings, ClearProviderExhaustionParams, DesktopMcpToolsetRefusalCode, DeviceParams, EffectiveModelProfile,
  ModelClassification, ModelProfileOverlay, ProviderConfiguration, ProviderExhaustionView, ProviderModelView,
  ProviderQuotaSummary, ProviderSettings, ProvidersView, RemoveSkillParams, RemoveToolsetParams,
  SetProvidersParams, SkillFolderParams, SkillsLibraryView, SkillsMutationResult,
  ThreadModelPick, ToolsetMutationRefusal, ToolsetMutationResult, ToolsetRegistryView, ToolsetView,
} from '../../host/settings/types.ts';

/** Whether the app opens at login, as the OS reports it. Linux has no login item: `supported` is false there. */
export interface LoginItemView {
  readonly supported: boolean;
  readonly enabled: boolean;
}

export interface SettingsMethods {
  'settings.device': { params: DeviceParams | undefined; result: DeviceView };
  'settings.get': { params: undefined; result: HostSettings };
  /** Persists the switch and model list; K8 reads them when the Host next starts. */
  'settings.setDreaming': { params: DreamingSetting; result: HostSettings };
  /** Persists the next-message switch and applies it from the next Turn on. */
  'settings.setNextPrompt': { params: NextPromptSetting; result: HostSettings };
  /** Writes the SDK support bundle to a new file under the Host's diagnostics directory and returns its path; the renderer never names the path. */
  /**
   * Export problem report: the SDK support bundle and the Host's state in one new file. `inReports`: it went to the
   * user's Downloads folder, so the screen can say where to find it without naming a path.
   */
  'settings.exportDiagnostics': { params: undefined; result: { path: string; inReports: boolean } };
  'settings.toolsets': { params: undefined; result: ToolsetRegistryView };
  'settings.removeToolset': { params: RemoveToolsetParams; result: ToolsetMutationResult };
  'settings.reloadToolsets': { params: undefined; result: ToolsetRegistryView };
  'settings.skills': { params: undefined; result: SkillsLibraryView };
  'settings.addSkillFolder': { params: SkillFolderParams; result: SkillsMutationResult };
  /**
   * #2704: points a saved skill at another folder, after its folder moved. The id, and so every Bot that uses it, stays;
   * a folder that does not verify is refused and the saved one is kept.
   */
  'settings.locateSkill': { params: SkillFolderParams; result: SkillsMutationResult };
  'settings.removeSkill': { params: RemoveSkillParams; result: SkillsMutationResult };
  'settings.reloadSkills': { params: undefined; result: SkillsMutationResult };
  /** Reads App-level and Bot-level provider settings, effective profiles, quota summaries and exhaustion marks (ADR-064 D3–D6). */
  'settings.providers': { params: undefined; result: ProvidersView };
  /** Replaces App-level and Bot-level provider settings in K8's ledger. Refuses non-coordinator models with `invalid_coordinator_model`. */
  'settings.setProviders': { params: SetProvidersParams; result: ProvidersView };
  /** Clears a provider's runtime quota-exhaustion mark on the named device (ADR-064 D5). */
  'settings.clearProviderExhaustion': { params: ClearProviderExhaustionParams; result: ProvidersView };
  /** Main only: the OS's login item setting is the authority, read on every call. */
  'settings.loginItem': { params: undefined; result: LoginItemView };
  /** Main only: applies the switch through the OS and returns what the OS then reports; refused on Linux. */
  'settings.setLoginItem': { params: { enabled: boolean }; result: LoginItemView };
}

export const SETTINGS_DOMAIN = {
  renderer: [
    'settings.device', 'settings.get', 'settings.setDreaming', 'settings.setNextPrompt', 'settings.exportDiagnostics',
    'settings.toolsets', 'settings.removeToolset', 'settings.reloadToolsets',
    'settings.skills', 'settings.addSkillFolder', 'settings.locateSkill', 'settings.removeSkill', 'settings.reloadSkills',
    'settings.providers', 'settings.setProviders', 'settings.clearProviderExhaustion',
  ],
  main: ['settings.loginItem', 'settings.setLoginItem'],
  shellToHost: [],
} as const satisfies BridgeDomain<SettingsMethods>;
