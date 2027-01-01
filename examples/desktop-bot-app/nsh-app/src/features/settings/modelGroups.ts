import { t } from "../../i18n.ts";
import { brainDisplayName } from "./runtimeStatus.ts";

/** What a picker needs of a model: the Host's `ModelChoice` and Settings' `ProviderModelView` both carry it. */
export interface GroupableModel {
  readonly id: string;
  readonly label: string;
  readonly brain: string;
  readonly keyProfile: boolean;
  readonly logicalModelId?: string;
  readonly modelName?: string;
}

/** The models of one agent (brain), in the order the Host listed them. */
export interface AgentGroup<M extends GroupableModel> {
  readonly brain: string;
  readonly agent: string;
  readonly models: readonly M[];
}

/**
 * A model's own name inside its agent (#2992): the agent's own default for the brain's entry, the keys profile's name
 * for a Pi profile, and the model's name for a subscription route. The agent is the group's label, never repeated here.
 */
export function modelName(model: GroupableModel): string {
  if (model.keyProfile) return model.label;
  if (model.logicalModelId !== undefined) return model.modelName ?? model.logicalModelId;
  return t("models.agentDefault");
}

/** Models grouped by agent, agents in the order their first model appears: pick the agent, then its model (#2992). */
export function groupByAgent<M extends GroupableModel>(models: readonly M[]): AgentGroup<M>[] {
  const groups = new Map<string, M[]>();
  for (const model of models) {
    const group = groups.get(model.brain);
    if (group === undefined) groups.set(model.brain, [model]);
    else group.push(model);
  }
  return [...groups].map(([brain, members]) => ({ brain, agent: brainDisplayName(brain), models: members }));
}
