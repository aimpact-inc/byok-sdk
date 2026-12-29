/** Saving a Bot, for the editor and for the card on which a Bot proposes a new one. */
import { type BotId, botId, DRAFT_CHOICE_VALUES_MAX, type DraftChoices } from '@byok-sdk/bot-collaboration/next';
import { type Card, type Mode, UnfitError } from '@byok-sdk/bot-collaboration/next/rules';
import type { ActionDefinition, Call, Outcome } from '@byok-sdk/host/extensions';
import { RequiredSkillsSchema } from '@byok-sdk/wire';
import type { BotResourceModelRefusal, BotSkillRefusal, BotToolsetRefusal } from '../../bridge/domains/bot.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { notDone } from '../bots/action-registry.ts';
import type { ActionGroupFactory, CardFace, Roster } from '../bots/contract.ts';
import type { McpToolsetsController } from '../settings/domain.ts';
import type { CheckBotSkills, SkillsController } from '../settings/skills-controller.ts';
import { StoreConflictError, USER_BOT_TOOLSETS_MAX, UserBotToolsetsSchema, type HostStore, type NewBotDefaults } from '../store/store.ts';
import type { BotProfile } from '../store/types.ts';
import { failureText } from './cards.ts';
import type { CardFailureCode, CardLabelledId } from './card-types.ts';
import type { ModelChoice } from './catalog.ts';
import { CREATE_BOT_ACTION, CREATE_BOT_GUIDANCE } from './create-bot-guidance.ts';

export const CREATE_BOT_NAME_MAX = 40;
export const CREATE_BOT_ROLE_MAX = 80;
export const CREATE_BOT_PERSONA_MAX = 300;
/** The package refuses a longer choice, and with it every turn of the Bot. */
const CHOICE_MAX_LENGTH = 64;
/** Stands in a schema where {@link createBotDraftChoices} puts the values of this computer. */
const NO_CHOICE = '_';

export const CREATE_BOT: ActionDefinition = {
  about: {
    name: CREATE_BOT_ACTION,
    description: 'Creates a new Bot with a name, a role, a persona, a model, tools and skills. "auto" lets it start work by itself, "observe" lets it only suggest work.',
    inputSchema: JSON.stringify({
      type: 'object',
      additionalProperties: false,
      required: ['name', 'role', 'persona', 'model', 'tools', 'skills', 'autonomy'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: CREATE_BOT_NAME_MAX },
        role: { type: 'string', minLength: 1, maxLength: CREATE_BOT_ROLE_MAX },
        persona: { type: 'string', minLength: 1, maxLength: CREATE_BOT_PERSONA_MAX },
        model: { type: 'string', enum: [NO_CHOICE] },
        tools: { type: 'array', maxItems: USER_BOT_TOOLSETS_MAX, items: { type: 'string', enum: [NO_CHOICE] } },
        skills: { type: 'array', maxItems: DRAFT_CHOICE_VALUES_MAX, items: { type: 'string', enum: [NO_CHOICE] } },
        autonomy: { type: 'string', enum: ['auto', 'observe'] },
      },
    }),
  },
  connector: null,
  repeatable: true,
  limitMs: 15_000,
};

export interface CreateBotDraft {
  readonly name: string;
  readonly role: string;
  readonly persona: string;
  readonly model: string;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly autonomy: Mode;
}

/** A computer can have more models, tools and skills than a draft can choose from. */
const boundChoices = (ids: readonly string[]): string[] =>
  [...new Set(ids)].filter(id => id.length <= CHOICE_MAX_LENGTH).slice(0, DRAFT_CHOICE_VALUES_MAX);

/** What a draft of `create_bot` can choose from on this computer now. */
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
  readonly roster: Pick<Roster, 'save' | 'setMode'>;
  readonly store: Pick<HostStore, 'bots'>;
  readonly models: () => readonly ModelChoice[];
  readonly checkToolsets: (ids: readonly string[], revision?: string) => BotToolsetRefusal | undefined;
  readonly checkSkills: CheckBotSkills;
  /** Applied to a new Bot when the caller omits `toolsets` or `skills`. */
  readonly newBotDefaults?: NewBotDefaults;
  readonly hasResources: (botId: string) => boolean;
  readonly changed: () => void;
}

export interface BotSaveInput {
  readonly profile: BotProfile;
  readonly toolsets?: readonly string[];
  readonly toolsetsRevision?: string;
  readonly skills?: readonly string[];
  readonly skillsRevision?: string;
  /** A new Bot needs it. */
  readonly autonomy?: Mode;
}

/**
 * Makes or edits a Bot, for `bot.save` and for a confirmed `create_bot`. The caller holds the lock of the toolsets and
 * then the one of the skills. The Bot is there before its mode is set, so an app that closes between the two leaves a new
 * Bot that only suggests work.
 */
export async function saveBotRecord(deps: BotSaveDeps, input: BotSaveInput): Promise<null | BotSaveRefusal> {
  const { profile } = input;
  const existing = deps.store.bots().find(bot => bot.id === profile.id);
  const prior = existing && !existing.archived ? existing : undefined;
  if (!existing && input.autonomy === undefined) {
    throw new BridgeError('invalid_params', 'autonomy is required when creating a Bot (auto or observe)');
  }
  const model = deps.models().find(choice => choice.id === profile.model);
  const defaults = existing === undefined ? deps.newBotDefaults?.(profile.model) : undefined;
  const selected = input.toolsets ?? (defaults?.toolsets.length ? defaults.toolsets : undefined);
  const effectiveToolsets = selected ?? prior?.toolsets ?? [];
  if (effectiveToolsets.length > 0 && model?.mcpToolsets !== true) {
    return { ok: false, code: 'mcp_toolset_model_unsupported', message: `Model ${profile.model} does not support MCP toolsets` };
  }
  if (effectiveToolsets.length > 0 || input.toolsetsRevision !== undefined) {
    const refusal = deps.checkToolsets(effectiveToolsets, input.toolsetsRevision);
    if (refusal) return refusal;
  }
  const selectedSkillList = input.skills ?? (defaults?.skills.length ? defaults.skills : undefined);
  const effectiveSkills = selectedSkillList ?? prior?.skills ?? [];
  if (effectiveSkills.length > 0 && model?.skills !== true) {
    return { ok: false, code: 'skill_model_unsupported', message: `Model ${profile.model} does not support skills` };
  }
  if (effectiveSkills.length > 0 || input.skillsRevision !== undefined) {
    const refusal = deps.checkSkills(effectiveSkills, input.skillsRevision);
    if (refusal) return refusal;
  }
  if (prior && model?.resources !== true && deps.hasResources(profile.id)) {
    return { ok: false, code: 'resource_model_unsupported', message: `Model ${profile.model} cannot use this Bot's folders and files` };
  }
  // A Bot whose model is gone keeps it until the owner chooses another one. No Bot gets such a model anew.
  if (model === undefined && prior?.model !== profile.model) throw new Error(`Unavailable model: ${profile.model}`);
  await deps.roster.save({
    ...profile,
    ...(selected === undefined ? {} : { toolsets: selected }),
    ...(selectedSkillList === undefined ? {} : { skills: selectedSkillList }),
  });
  if (input.autonomy !== undefined) await deps.roster.setMode(botId(profile.id), input.autonomy);
  deps.changed();
  return null;
}

export interface CreateBotDeps {
  readonly roster: Pick<Roster, 'save' | 'setMode'>;
  readonly store: Pick<HostStore, 'bots'>;
  readonly models: () => readonly ModelChoice[];
  readonly toolsets: Pick<McpToolsetsController, 'exclusive' | 'checkBotToolsets' | 'botToolsetIds'>;
  readonly skills: Pick<SkillsController, 'exclusive' | 'verifiedSkills'>;
  readonly newBotDefaults?: NewBotDefaults;
  /** What the owner reads for a toolset. One without a label shows its id. */
  readonly toolLabels: () => ReadonlyMap<string, string>;
  readonly changed: () => void;
}

/** A Bot proposes another Bot. The id of the new Bot comes from the call, so the call finds its own Bot again. */
export const createBotActions: ActionGroupFactory<CreateBotDeps> = deps => {
  const { store, models, toolsets, skills } = deps;
  const has = (id: BotId) => store.bots().some(bot => bot.id === id);

  /** Nothing else saves a Bot meanwhile, and a call that waits here has not begun. */
  const exclusive = (work: (checkSkills: CheckBotSkills) => Promise<Outcome> | Outcome) => toolsets.exclusive(() => skills.exclusive(work));

  const create = ({ id, input, signal }: Call) => exclusive(async checkSkills => {
    if (signal.aborted) return notDone('cancelled', 'It was stopped before it began');
    const draft = JSON.parse(input) as CreateBotDraft;
    const bot = botId(id);
    try {
      const picked = { toolsets: selectedToolsets(draft.tools), skills: selectedSkills(draft.skills) };
      const refusal = await saveBotRecord({
        roster: deps.roster, store, models, checkSkills, changed: deps.changed,
        checkToolsets: (ids, revision) => toolsets.checkBotToolsets(ids, revision),
        // A new Bot has no folders and files.
        hasResources: () => false,
      }, {
        profile: { id: bot, name: draft.name, role: draft.role, persona: draft.persona, model: draft.model },
        ...(deps.newBotDefaults?.(draft.model, picked) ?? picked),
        autonomy: draft.autonomy,
      });
      return refusal === null ? done(bot) : notDone(refusal.code, refusal.message);
    } catch (error) {
      const { code, words } = createBotFailure(error);
      // When the Bot is saved, something after that failed, and the look that follows finds it.
      return has(bot) ? { kind: 'unknown', why: `${code}: ${words}` } : notDone(code, words);
    }
  });

  return {
    actions: [{
      definition: CREATE_BOT,
      check: input => {
        const { name, role, persona } = JSON.parse(input) as CreateBotDraft;
        return [name, role, persona].some(text => text.trim() === '') ? 'The name, the role and the persona of a Bot must not be blank.' : null;
      },
      run: create,
      find: ({ id }) => exclusive(() => has(botId(id)) ? done(botId(id)) : notDone('create_bot_failed', 'The Bot was not made')),
    }],
    offer: () => {
      const choices = models().map(choice => choice.id);
      // A draft has to choose a model.
      if (choices.length === 0) return { names: [], draftChoices: {} };
      return {
        names: [CREATE_BOT_ACTION],
        draftChoices: createBotDraftChoices({ models: choices, tools: toolsets.botToolsetIds(), skills: skills.verifiedSkills().map(skill => skill.id) }),
      };
    },
    face: card => faceOf(card, {
      models: new Map(models().map(choice => [choice.id, choice.label])),
      tools: deps.toolLabels(),
      skills: new Map(skills.verifiedSkills().map(skill => [skill.id, skill.label])),
    }),
    guidance: CREATE_BOT_GUIDANCE,
  };
};

const done = (bot: BotId): Outcome => ({ kind: 'done', receipt: JSON.stringify({ botId: bot }) });

function faceOf({ proposal }: Card, labels: Readonly<Record<'models' | 'tools' | 'skills', ReadonlyMap<string, string>>>): CardFace | null {
  if (proposal.kind !== 'action' || proposal.action.name !== CREATE_BOT_ACTION) return null;
  const { name, role, persona, model, tools, skills, autonomy } = JSON.parse(proposal.draft) as CreateBotDraft;
  // The model, the tool or the skill of an old card can be gone.
  const labelOf = (from: ReadonlyMap<string, string>) => (id: string): CardLabelledId => ({ id, label: from.get(id) ?? id });
  return {
    subject: {
      kind: 'bot', name, role, persona, autonomy,
      model: labelOf(labels.models)(model), tools: tools.map(labelOf(labels.tools)), skills: skills.map(labelOf(labels.skills)),
    },
    // The owner can archive the Bot.
    undoability: 'undoable',
  };
}

function createBotFailure(error: unknown): { readonly code: CardFailureCode; readonly words: string } {
  if (error instanceof StoreConflictError) return { code: 'store_conflict', words: error.message };
  if (error instanceof UnfitError || (error instanceof BridgeError && error.code === 'invalid_params')) return { code: 'invalid_params', words: error.message };
  return { code: 'create_bot_failed', words: failureText('The Bot could not be made', error) };
}
