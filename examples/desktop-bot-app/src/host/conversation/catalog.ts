import type { BotExecutionTemplate } from '@byok-sdk/bot-collaboration';
import type { RuntimeAdapter, RuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import type { ModelProviderProfile } from '@byok-sdk/runtime';
import { MODEL_PROFILES } from '../keys/model-profiles.ts';
import { catalogEntryFor } from '../keys/catalog.ts';
import { REMOTE_SETUP_GUIDANCE } from '../connect/remote-onboarding-guidance.ts';
import { WIDGET_GUIDANCE, WIDGET_TOOLSET_ID } from '../widgets/protocol.ts';
import { NEXT_PROMPT_GUIDANCE } from './next-prompt.ts';
import { CREATE_BOT_GUIDANCE } from './create-bot-guidance.ts';
import { INSTALL_PLUGIN_GUIDANCE } from '../plugins/creator-protocol.ts';

/**
 * The Agent egress policy of this Host. The daemon consumes only an offer carrying exactly its configured policy, so
 * `compose.ts` configures the daemon with this value and every template offers it.
 */
export const AGENT_EGRESS_POLICY: AgentEgressPolicy = {
  policyRevision: 'desktop-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};

/** One brand label: the picker shows it for the runtime adapter of the same id. */
export interface ModelEntry {
  readonly label: string;
}
/** The stable reference in the conversation snapshot. Renderers resolve its copy from the brand. */
export interface RolePreset {
  readonly id: string;
}

export type RoleLocale = 'en' | 'zh-Hans' | 'zh-Hant';

/** The label and defaults a renderer uses when starting a new Bot. */
export interface RolePresetCopy {
  readonly label: string;
  readonly role: string;
  readonly persona: string;
  /**
   * Tasks a new Bot of this preset suggests in its empty chat (DESIGN.md §31), each one plain sentence the owner could
   * send as is; three show at a time and "More ideas" shows the next three.
   */
  readonly starters: readonly string[];
}
/** What the Host reads from the brand config for conversations. */
export interface ConversationBrand {
  /**
   * The brand's part of the base instruction of every Bot Turn. K8 puts the base instruction after its role prompt, before
   * the request and ContextPack (`withHostInstruction`); the Host adds its widget guidance when it has widgets.
   */
  readonly instruction: string;
  readonly roles: readonly RolePreset[];
  /**
   * Picker order and labels, keyed by runtime adapter id; the first composed one is the default execution. It decides
   * neither which runtimes exist (the Host's composed adapters do) nor which can run (detection does).
   */
  readonly models: Readonly<Record<string, ModelEntry>>;
}

/** One model a Bot can pick: its catalog id, the label the UI shows and the runtime adapter facts the picker needs. */
export interface ModelChoice {
  readonly id: string;
  readonly label: string;
  /** The runtime adapter id the model runs on; the renderer joins it with `settings.device` detection for availability. */
  readonly runtime: string;
  /** The adapter's `capabilities.mcpToolsets` (omission is unsupported): whether a Bot on this model can take toolsets. */
  readonly mcpToolsets: boolean;
  /** Whether the adapter can accept the skills selected for this Bot. */
  readonly skills: boolean;
  /** Whether the adapter can accept reader resource folders (`descriptor.readerResourceFolders`, ADR-043). */
  readonly resources: boolean;
  /** Coordinator capability declared by the adapter (`tools-off` | `prompt-only`), absent if it cannot coordinate (ADR-064 D6). */
  readonly coordinator?: RuntimeAdapterDescriptor['coordinator'];
  /** A `pi:<profile_ref>` entry: its keys profile is the credential, so the runtime's own login state does not apply. */
  readonly keyProfile: boolean;
  /** The runtime never asks, so it takes no task until the owner lets agents run without asking (`descriptor.onlyWithoutAsking`). */
  readonly onlyWithoutAsking?: true;
}

/** The catalog id of the Pi entry pinned to one keys profile. */
export const profileModelId = (profileRef: string): string => `pi:${profileRef}`;

/**
 * K8's execution templates (#1499 s1.4 "Models", #2546): one fresh-lane template per runtime adapter the Host composed
 * that takes a `device-default` selection, in brand order and then the unbranded ones under their adapter id; then one
 * Pi entry per keys profile Pi can launch, pinned to that profile (R6, `catalogEntryFor`). A profile without `pi_model`
 * has none, and the enabled profile is not read as a default. Detection never removes a template: a Bot keeps its model
 * while its runtime is missing, signed out or version-blocked, and the picker shows why. A brand label for a runtime the
 * Host did not compose is unused. All run on this device and reply through `messageEgress`. K8 sets each Bot's
 * `agentRef` and its outcome projection when it freezes a Turn, and puts the template's instruction (the brand's, plus the
 * widget guidance when the widget toolset is required and the next-message guidance while that setting is on) after its
 * role prompt. Every template requires `requiredToolsets`,
 * the Host's own toolsets.
 */
export function executionCatalog(
  brand: Pick<ConversationBrand, 'instruction' | 'models'>, deviceId: string,
  adapters: readonly Pick<RuntimeAdapter, 'descriptor'>[], profiles: readonly ModelProviderProfile[],
  requiredToolsets: readonly string[] = [],
  options?: { readonly remoteSetup?: boolean; readonly nextPrompt?: boolean; readonly extraGuidance?: readonly string[] },
): {
  readonly execution: BotExecutionTemplate;
  readonly models: Readonly<Record<string, BotExecutionTemplate>>;
  readonly choices: readonly ModelChoice[];
  /** Classified thread providers on harness subscriptions (ADR-064 D2), keyed in `models`; not Bot picker choices. */
  readonly providers: readonly ModelChoice[];
} {
  const runnable = adapters.map(adapter => adapter.descriptor).filter(descriptor => descriptor.selectionModes.includes('device-default'));
  const rank = (id: string) => {
    const index = Object.keys(brand.models).indexOf(id);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  // A stable sort: unbranded adapters keep their composition order after the branded ones.
  const ordered = runnable.sort((a, b) => rank(a.id) - rank(b.id));
  const first = ordered[0];
  if (first === undefined) throw new Error('The Host composed no runtime adapter that takes a device-default selection');
  const instruction = [
    brand.instruction,
    CREATE_BOT_GUIDANCE,
    INSTALL_PLUGIN_GUIDANCE,
    ...(options?.remoteSetup === true ? [REMOTE_SETUP_GUIDANCE] : []),
    ...(requiredToolsets.includes(WIDGET_TOOLSET_ID) ? [WIDGET_GUIDANCE] : []),
    ...(options?.nextPrompt === true ? [NEXT_PROMPT_GUIDANCE] : []),
    ...(options?.extraGuidance ?? []).map(text => text.trim()).filter(text => text !== ''),
  ].join('\n\n');
  const template = (harnessId: string): BotExecutionTemplate => ({
    deviceId, agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'desktop' },
    payload: {
      target: { lane: 'harness', harnessId, selection: { mode: 'device-default' } }, session: { mode: 'fresh' }, instruction, agentRef: { agentId: 'host', profileRevision: '1' },
      egressPolicy: AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
      terminalProjection: { mode: 'result-document', contract: 'desktop-turn-v1', schema: { type: 'object' } },
      ...(requiredToolsets.length === 0 ? {} : { requiredToolsets: [...requiredToolsets] }),
    },
  });
  const models: Record<string, BotExecutionTemplate> = {};
  const choices: ModelChoice[] = [];
  for (const descriptor of ordered) {
    models[descriptor.id] = template(descriptor.id);
    choices.push({
      id: descriptor.id, label: brand.models[descriptor.id]?.label ?? descriptor.id, runtime: descriptor.id,
      mcpToolsets: descriptor.capabilities.mcpToolsets === true, skills: descriptor.capabilities.skills === true,
      resources: descriptor.readerResourceFolders === true,
      ...(descriptor.coordinator === undefined ? {} : { coordinator: descriptor.coordinator }),
      keyProfile: false,
      ...(descriptor.onlyWithoutAsking === true ? { onlyWithoutAsking: true as const } : {}),
    });
  }
  // ADR-064 D2: each built-in logical model with a route on a composed harness that takes a `subscription` selection is one
  // classified provider, keyed `<runtime>:<logical id>`, so `main` can open threads on a fresh install. These are thread
  // providers, not Bot models: they stay out of `choices` (the Bot picker) and go to `providers` (Settings, provider order).
  const providers: ModelChoice[] = [];
  for (const descriptor of ordered) {
    if (descriptor.id === 'pi' || !descriptor.selectionModes.includes('subscription')) continue;
    for (const profile of Object.values(MODEL_PROFILES)) {
      const route = profile.routes.find(candidate => candidate.runtimeId === descriptor.id);
      if (route === undefined) continue;
      const id = `${descriptor.id}:${profile.id}`;
      const base = template(descriptor.id);
      models[id] = {
        ...base, logicalModelId: profile.id, modelProfile: profile,
        payload: { ...base.payload, target: { lane: 'harness', harnessId: descriptor.id, selection: { mode: 'subscription', modelId: route.model },
          // The profile's route effort, where the runtime takes one (offers with an unsupported effort are refused).
          ...(route.effort !== undefined && descriptor.supportsEffort === true ? { effort: route.effort } : {}) } },
      };
      providers.push({
        id, label: `${profile.id} · ${brand.models[descriptor.id]?.label ?? descriptor.id}`, runtime: descriptor.id,
        mcpToolsets: descriptor.capabilities.mcpToolsets === true, skills: descriptor.capabilities.skills === true,
        resources: descriptor.readerResourceFolders === true,
        ...(descriptor.coordinator === undefined ? {} : { coordinator: descriptor.coordinator }),
        keyProfile: false,
      });
    }
  }
  // A profile entry runs on the Pi adapter: without it there is none.
  const pi = ordered.find(descriptor => descriptor.id === 'pi');
  for (const profile of pi === undefined ? [] : profiles) {
    const entry = catalogEntryFor(profile, template('pi'));
    if (entry === undefined) continue;
    const id = profileModelId(profile.profile_ref);
    if (Object.hasOwn(models, id)) throw new Error(`Runtime ${id} collides with the keys profile ${profile.profile_ref}`);
    models[id] = entry;
    choices.push({
      id, label: profile.display_name, runtime: 'pi',
      mcpToolsets: pi?.capabilities.mcpToolsets === true, skills: pi?.capabilities.skills === true,
      resources: pi?.readerResourceFolders === true,
      ...(pi?.coordinator === undefined ? {} : { coordinator: pi.coordinator }),
      keyProfile: true,
    });
  }
  return { execution: models[first.id]!, models, choices, providers };
}
