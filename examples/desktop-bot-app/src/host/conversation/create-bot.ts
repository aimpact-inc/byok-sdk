import {
  DRAFT_CHOICE_VALUES_MAX,
  type Autonomy, type CardStart, type ConfirmableSpec, type DraftChoices,
} from '@byok-sdk/bot-collaboration/host-kit';
import { RequiredSkillsSchema } from '@byok-sdk/protocol';
import type { Json } from '@byok-sdk/server/execution-core';
import type { BotResourceModelRefusal, BotSkillRefusal, BotToolsetRefusal } from '../../bridge/domains/bot.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { CardPort, Conversation } from '../k8/conversation.ts';
import type { McpToolsetsController } from '../settings/domain.ts';
import type { CheckBotSkills, SkillsController } from '../settings/skills-controller.ts';
import { StoreConflictError, USER_BOT_SKILLS_MAX, USER_BOT_TOOLSETS_MAX, UserBotToolsetsSchema, type HostStore } from '../store/store.ts';
import type { BotProfile } from '../store/types.ts';
import type { ModelChoice } from './catalog.ts';
import { CREATE_BOT_ACTION } from './create-bot-guidance.ts';

/** Local store commit + K8 applyTeam + setBotAutonomy; small deadline. */
export const CREATE_BOT_RUN_DEADLINE_MS = 15_000;
export const CREATE_BOT_NAME_MAX = 40;
export const CREATE_BOT_ROLE_MAX = 80;
export const CREATE_BOT_PERSONA_MAX = 300;

/**
 * Closed draft schema for `create_bot`. The static `model`, `tools`, and `skills` enums are placeholders replaced on
 * every Turn freeze by {@link createBotDraftChoices} from the live catalog.
 */
export const CREATE_BOT_BRANCH: ConfirmableSpec = {
  action: CREATE_BOT_ACTION,
  runDeadlineMs: CREATE_BOT_RUN_DEADLINE_MS,
  draft: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'role', 'persona', 'model', 'tools', 'skills', 'autonomy'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: CREATE_BOT_NAME_MAX },
      role: { type: 'string', minLength: 1, maxLength: CREATE_BOT_ROLE_MAX },
      persona: { type: 'string', minLength: 1, maxLength: CREATE_BOT_PERSONA_MAX },
      model: { type: 'string', enum: ['default'] },
      tools: { type: 'array', maxItems: USER_BOT_TOOLSETS_MAX, items: { type: 'string', enum: ['_'] } },
      skills: { type: 'array', maxItems: DRAFT_CHOICE_VALUES_MAX, items: { type: 'string', enum: ['_'] } },
      autonomy: { type: 'string', enum: ['auto', 'observe'] },
    },
  },
};

export interface CreateBotDraft {
  readonly name: string;
  readonly role: string;
  readonly persona: string;
  readonly model: string;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly autonomy: Autonomy;
}

// Real model profiles, saved MCP toolsets (up to 64) and verified skills (up to 64) can exceed DRAFT_CHOICE_VALUES_MAX.
const boundChoices = (ids: readonly string[]): string[] => [...new Set(ids)].slice(0, DRAFT_CHOICE_VALUES_MAX);

/** Live per-Turn draft choices for `create_bot` from the Host's current model, toolset, and skill catalogs. */
export function createBotDraftChoices(catalog: {
  readonly models: readonly string[];
  readonly tools: readonly string[];
  readonly skills: readonly string[];
}): DraftChoices {
  return {
    [CREATE_BOT_ACTION]: {
      model: boundChoices(catalog.models),
      tools: boundChoices(catalog.tools),
      skills: boundChoices(catalog.skills),
    },
  };
}

export function selectedToolsets(input: unknown): readonly string[] {
  if (Array.isArray(input) && input.length === 0) return [];
  const result = UserBotToolsetsSchema.safeParse(input);
  if (!result.success) throw new BridgeError('invalid_params', result.error.issues[0]!.message);
  return result.data;
}

export function selectedSkills(input: unknown): readonly string[] {
  if (Array.isArray(input) && input.length === 0) return [];
  const result = RequiredSkillsSchema.safeParse(input);
  if (!result.success) throw new BridgeError('invalid_params', result.error.issues[0]!.message);
  return result.data;
}

export type BotSaveRefusal = BotToolsetRefusal | BotSkillRefusal | BotResourceModelRefusal;

export interface BotSaveDeps {
  readonly conversation: Pick<Conversation, 'saveBot' | 'setBotAutonomy'>;
  readonly store: HostStore;
  readonly models: () => readonly ModelChoice[];
  readonly checkToolsets: (ids: readonly string[], revision?: string) => BotToolsetRefusal | undefined;
  readonly checkSkills: CheckBotSkills;
  readonly defaultToolsets?: readonly string[];
  readonly pluginDefaultToolsets?: () => readonly string[];
  readonly pluginDefaultSkills?: () => readonly string[];
  readonly isDisabledToolset?: (id: string) => boolean;
  readonly isDisabledSkill?: (id: string) => boolean;
  readonly hasResources: (botId: string) => boolean;
  readonly changed: () => void;
}

export interface BotSaveInput {
  readonly profile: BotProfile;
  readonly toolsets?: readonly string[];
  readonly toolsetsRevision?: string;
  readonly skills?: readonly string[];
  readonly skillsRevision?: string;
  readonly dreaming?: boolean;
  /** Required when creating a new Bot; applied in the same command via K8 `setBotAutonomy`. */
  readonly autonomy?: Autonomy;
}

/**
 * Shared Bot roster write path for both `bot.save` and approved `create_bot` cards. Caller must hold the toolsets
 * lock before the skills lock.
 */
export async function saveBotRecord(deps: BotSaveDeps, input: BotSaveInput): Promise<null | BotSaveRefusal> {
  const { profile } = input;
  const existing = deps.store.bots().find(bot => bot.id === profile.id);
  const prior = existing && !existing.archived ? existing : undefined;
  if (!existing && input.autonomy === undefined) {
    throw new BridgeError('invalid_params', 'autonomy is required when creating a Bot (auto or observe)');
  }
  const model = deps.models().find(choice => choice.id === profile.model);
  const isNew = existing === undefined;
  const baseToolsets = input.toolsets ?? (isNew && deps.defaultToolsets?.length ? deps.defaultToolsets : undefined);
  const effectiveBaseToolsets = baseToolsets ?? prior?.toolsets ?? [];
  if (effectiveBaseToolsets.length > 0 && model?.mcpToolsets !== true) {
    return { ok: false, code: 'mcp_toolset_model_unsupported', message: `Model ${profile.model} does not support MCP toolsets` };
  }
  const priorToolsets = new Set(prior?.toolsets ?? []);
  const checkableBaseToolsets = effectiveBaseToolsets.filter(id => !(priorToolsets.has(id) && deps.isDisabledToolset?.(id)));
  if (checkableBaseToolsets.length > 0 || input.toolsetsRevision !== undefined) {
    const refusal = deps.checkToolsets(checkableBaseToolsets, input.toolsetsRevision);
    if (refusal) return refusal;
  }
  const effectiveBaseSkills = input.skills ?? prior?.skills ?? [];
  if (effectiveBaseSkills.length > 0 && model?.skills !== true) {
    return { ok: false, code: 'skill_model_unsupported', message: `Model ${profile.model} does not support skills` };
  }
  const priorSkills = new Set(prior?.skills ?? []);
  const checkableBaseSkills = effectiveBaseSkills.filter(id => !(priorSkills.has(id) && deps.isDisabledSkill?.(id)));
  if (checkableBaseSkills.length > 0 || input.skillsRevision !== undefined) {
    const refusal = deps.checkSkills(checkableBaseSkills, input.skillsRevision);
    if (refusal) return refusal;
  }
  if (prior && model?.resources !== true && deps.hasResources(profile.id)) {
    return { ok: false, code: 'resource_model_unsupported', message: `Model ${profile.model} cannot use this Bot's folders and files` };
  }

  let finalToolsets = baseToolsets;
  let finalSkills = input.skills;
  const skippedToolsets: string[] = [];
  const skippedSkills: string[] = [];
  if (isNew) {
    const pluginToolsets = deps.pluginDefaultToolsets?.() ?? [];
    if (pluginToolsets.length > 0) {
      const merged = [...effectiveBaseToolsets];
      for (const id of pluginToolsets) {
        if (merged.includes(id)) continue;
        if (model?.mcpToolsets !== true || merged.length >= USER_BOT_TOOLSETS_MAX) {
          skippedToolsets.push(id);
          continue;
        }
        let allowed = false;
        try {
          allowed = deps.checkToolsets([...merged, id]) === undefined;
        } catch {
          allowed = false;
        }
        if (!allowed) {
          skippedToolsets.push(id);
          continue;
        }
        merged.push(id);
      }
      if (merged.length > effectiveBaseToolsets.length) finalToolsets = merged;
    }
    const pluginSkills = deps.pluginDefaultSkills?.() ?? [];
    if (pluginSkills.length > 0) {
      const merged = [...effectiveBaseSkills];
      for (const id of pluginSkills) {
        if (merged.includes(id)) continue;
        if (model?.skills !== true || merged.length >= USER_BOT_SKILLS_MAX) {
          skippedSkills.push(id);
          continue;
        }
        if (deps.checkSkills([...merged, id]) !== undefined) {
          skippedSkills.push(id);
          continue;
        }
        merged.push(id);
      }
      if (merged.length > effectiveBaseSkills.length) finalSkills = merged;
    }
  }

  const dreaming = input.dreaming ?? prior?.dreaming;
  await deps.conversation.saveBot({
    ...profile,
    ...(finalToolsets === undefined ? {} : { toolsets: finalToolsets }),
    ...(finalSkills === undefined ? {} : { skills: finalSkills }),
    ...(dreaming === false ? { dreaming: false as const } : {}),
  });
  if (skippedToolsets.length > 0 || skippedSkills.length > 0) {
    deps.store.recordPluginDefaultSkips(profile.id, { toolsets: skippedToolsets, skills: skippedSkills });
  }
  if (input.autonomy !== undefined) {
    await deps.conversation.setBotAutonomy(profile.id, input.autonomy);
  }
  deps.changed();
  return null;
}

export interface CreateBotConnectorDeps {
  readonly store: HostStore;
  readonly models: () => readonly ModelChoice[];
  readonly toolsets: Pick<McpToolsetsController, 'exclusive' | 'checkBotToolsets'>;
  readonly defaultToolsets?: readonly string[];
  readonly pluginDefaultToolsets?: () => readonly string[];
  readonly pluginDefaultSkills?: () => readonly string[];
  readonly skills: Pick<SkillsController, 'exclusive'>;
  readonly hasResources: (botId: string) => boolean;
  readonly changed: () => void;
  readonly closed: () => boolean;
  readonly newBotId: () => string;
}

function codedCreateBotError(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  if (error instanceof BridgeError) return `${error.code}: ${message}`;
  if (error instanceof StoreConflictError) return `store_conflict: ${message}`;
  const explicitCode = (error as { code?: unknown } | null)?.code;
  if (typeof explicitCode === 'string' && explicitCode.length > 0) return `${explicitCode}: ${message}`;
  return `create_bot_failed: ${message}`;
}

/**
 * Bot-roster card connector for `create_bot` cards. Runs under the same toolset/skill locks and shared write path as
 * `bot.save`, mints a fresh Bot id, applies autonomy, and settles with `{ botId }` or a coded error.
 */
export function createBotConnector(
  deps: CreateBotConnectorDeps,
  port: CardPort,
  conversation: () => Pick<Conversation, 'saveBot' | 'setBotAutonomy'>,
): (card: CardStart, signal: AbortSignal) => boolean {
  return (card, signal) => {
    if (card.action !== CREATE_BOT_ACTION) return false;
    const run = async (): Promise<{ result: Json } | { error: string }> => {
      // K8 already validated card.draft against CREATE_BOT_BRANCH's frozen schema; check only blank-after-trim here.
      const draft = card.draft as unknown as CreateBotDraft;
      if (draft.name.trim() === '' || draft.role.trim() === '' || draft.persona.trim() === '') {
        return { error: 'invalid_bot_draft: name, role and persona must not be blank' };
      }
      const tools = selectedToolsets(draft.tools);
      const skills = selectedSkills(draft.skills);
      return deps.toolsets.exclusive(() => deps.skills.exclusive(async checkSkills => {
        if (deps.closed() || signal.aborted) return { error: 'cancelled: Card was cancelled before Bot creation' };
        const botId = deps.newBotId();
        const refusal = await saveBotRecord({
          conversation: conversation(),
          store: deps.store,
          models: deps.models,
          checkToolsets: (ids, revision) => deps.toolsets.checkBotToolsets(ids, revision),
          checkSkills,
          ...(deps.pluginDefaultToolsets ? { pluginDefaultToolsets: deps.pluginDefaultToolsets } : {}),
          ...(deps.pluginDefaultSkills ? { pluginDefaultSkills: deps.pluginDefaultSkills } : {}),
          hasResources: deps.hasResources,
          changed: deps.changed,
        }, {
          profile: { id: botId, name: draft.name, role: draft.role, persona: draft.persona, model: draft.model },
          toolsets: [...new Set([...tools, ...(deps.defaultToolsets ?? [])])].slice(0, USER_BOT_TOOLSETS_MAX),
          skills,
          autonomy: draft.autonomy,
        });
        if (refusal) return { error: `${refusal.code}: ${refusal.message}` };
        return { result: { botId } };
      }));
    };
    void run()
      .catch((error: unknown): { error: string } => ({ error: codedCreateBotError(error) }))
      .then(async outcome => {
        if (deps.closed() || signal.aborted) return;
        await port.settle(card.id, outcome);
        deps.changed();
      })
      .catch((error: unknown) => { console.error(`Bot creation card ${card.id} could not settle:`, error); });
    return true;
  };
}
