import type { ModelProviderProfile, Runtime } from '@byok-sdk/runtime';
import { desktopRuntimeInfo, type DesktopRuntimeInfo } from '../runtime-view.ts';
import type { AgentEgressPolicy, ExecutionTarget } from '@byok-sdk/wire';
import { keyTarget, profileOfKeyModel } from '../keys/catalog.ts';
import { MODEL_PROFILES, type ModelProfileBase } from '../keys/model-profiles.ts';

/**
 * What the runs of a Bot send beside their answer. The daemon takes only an offer with exactly its own policy, so
 * `compose.ts` gives it this value and every turn offers it.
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
  /** The brand's part of the instructions of every Bot. See `bots/instructions.ts`. */
  readonly instruction: string;
  readonly roles: readonly RolePreset[];
  /**
   * Picker order and labels, keyed by runtime adapter id; the first composed one is the default execution. It decides
   * neither which runtimes exist (the Host's composed adapters do) nor which can run (detection does).
   */
  readonly models: Readonly<Record<string, ModelEntry>>;
}

/** One model that a Bot can have: what the window shows of it, and what its runtime can do. */
export interface ModelChoice {
  readonly id: string;
  readonly label: string;
  /** The id of the runtime that runs it. `settings.device` says whether this computer has it. */
  readonly runtime: string;
  /** Whether a Bot with this model can have tools. */
  readonly mcpToolsets: boolean;
  /** Whether it can have skills. */
  readonly skills: boolean;
  /** Whether it can have folders and files of the owner. */
  readonly resources: boolean;
  /** How the runtime keeps a main thread from doing the work itself. Absent when it cannot lead a main thread. */
  readonly coordinator?: DesktopRuntimeInfo['coordinator'];
  /** It runs with a saved key, so it needs no login. */
  readonly keyProfile: boolean;
  /** The runtime never asks, so it takes no work until the owner lets agents run without asking. */
  readonly onlyWithoutAsking?: true;
}

/** The part of an offer that says which runtime runs which model. */
export type ModelTarget = Extract<ExecutionTarget, { lane: 'harness' }>;

/** One model that this app can run. */
export interface CatalogModel extends ModelChoice {
  readonly target: ModelTarget;
  /** The name of the model wherever it runs. Absent for the usual model of a runtime. */
  readonly logicalModelId?: string;
  /** What the desktop knows about it. A model without it works on a thread only after the owner said what it is good for. */
  readonly modelProfile?: ModelProfileBase;
}

/** Every model that this app can run, by its id. */
export interface ModelCatalog {
  /** The first one is the model of a new Bot. */
  readonly models: ReadonlyMap<string, CatalogModel>;
  /** What the owner can pick for a Bot. */
  readonly choices: readonly ModelChoice[];
  /** What only the threads beside a main one can have, for the settings of the models. */
  readonly providers: readonly ModelChoice[];
}

/** The id of the model that runs with one saved key. */
export const profileModelId = (profileRef: string): string => `pi:${profileRef}`;

/**
 * The models of the runtimes that this app has: the usual one of each runtime, in the order of the brand; each model that
 * the desktop knows and that a subscription of a runtime can run; and one for each saved key that Pi can use.
 *
 * What this computer has now does not matter. A Bot keeps its model while the runtime is missing or signed out, and the
 * window shows why.
 *
 * @throws {Error} when no runtime can run its usual model, and when a runtime has the id of a saved key.
 */
export function modelCatalog(
  labels: ConversationBrand['models'], adapters: readonly Pick<Runtime, 'descriptor'>[], profiles: readonly ModelProviderProfile[],
): ModelCatalog {
  const order = Object.keys(labels);
  const rank = (id: string) => order.includes(id) ? order.indexOf(id) : order.length;
  const runtimes = adapters.map(adapter => desktopRuntimeInfo(adapter.descriptor()))
    .filter(descriptor => descriptor.selectionModes.includes('device-default'))
    .sort((one, other) => rank(one.id) - rank(other.id));
  if (runtimes.length === 0) throw new Error('No runtime of this app can run its usual model');
  const labelOf = (id: string) => labels[id]?.label ?? id;

  const usual = runtimes.map((descriptor): CatalogModel => ({
    ...abilities(descriptor),
    id: descriptor.id,
    label: labelOf(descriptor.id),
    keyProfile: false,
    ...(descriptor.onlyWithoutAsking === true ? { onlyWithoutAsking: true } : {}),
    target: { lane: 'harness', harnessId: descriptor.id, selection: { mode: 'device-default' } },
  }));
  const providers = runtimes.filter(({ id, selectionModes }) => id !== 'pi' && selectionModes.includes('subscription'))
    .flatMap(descriptor => Object.values(MODEL_PROFILES).flatMap((profile): CatalogModel[] => {
      const route = profile.routes.find(({ runtimeId }) => runtimeId === descriptor.id);
      if (route === undefined) return [];
      return [{
        ...abilities(descriptor),
        id: `${descriptor.id}:${profile.id}`,
        label: `${profile.id} · ${labelOf(descriptor.id)}`,
        keyProfile: false,
        logicalModelId: profile.id,
        modelProfile: profile,
        target: {
          lane: 'harness', harnessId: descriptor.id, selection: { mode: 'subscription', modelId: route.model },
          // A device refuses an effort that its runtime does not take.
          ...(route.effort !== undefined && descriptor.supportsEffort === true ? { effort: route.effort } : {}),
        },
      }];
    }));
  const pi = runtimes.find(({ id }) => id === 'pi');
  const keys = pi === undefined ? [] : profiles.flatMap((profile): CatalogModel[] => {
    const target = keyTarget(profile);
    if (target === undefined) return [];
    const known = profileOfKeyModel(profile.model);
    return [{
      ...abilities(pi),
      id: profileModelId(profile.profile_ref),
      label: profile.display_name,
      keyProfile: true,
      ...(known === undefined ? {} : { logicalModelId: known.id, modelProfile: known }),
      target,
    }];
  });

  const models = new Map<string, CatalogModel>();
  for (const model of [...usual, ...providers, ...keys]) {
    if (models.has(model.id)) throw new Error(`Two models have the id ${model.id}`);
    models.set(model.id, model);
  }
  return { models, choices: [...usual, ...keys].map(choiceOf), providers: providers.map(choiceOf) };
}

function abilities(descriptor: DesktopRuntimeInfo) {
  const { id, capabilities, readerResourceFolders, coordinator } = descriptor;
  return {
    runtime: id,
    mcpToolsets: capabilities.mcpToolsets === true,
    skills: capabilities.skills === true,
    resources: readerResourceFolders === true,
    ...(coordinator === undefined ? {} : { coordinator }),
  };
}

function choiceOf({ target: _target, logicalModelId: _id, modelProfile: _profile, ...choice }: CatalogModel): ModelChoice {
  return choice;
}
