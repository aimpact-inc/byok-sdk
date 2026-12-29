import { AgentHomeProjectionValueSchema, RequiredSkillsSchema, RequiredToolsetsSchema } from '@byok-sdk/wire';
import { AgentHomeProjectionAgentRefSchema, AgentHomeProjectionProfileRevisionSchema } from '@byok-sdk/wire/internal';
import type { SkillId, ToolsetId } from '@byok-sdk/wire';
/** Team role checks as pure rules (#739 D1). They read only the Bot rows that the caller gives. */
export function activeBot<B extends { readonly archived: boolean }>(team: { readonly bots: Readonly<Record<string, B>> }, id: string): B {
  const bot = team.bots[id];
  if (!bot || bot.archived) throw new Error('Bot is archived or absent');
  return bot;
}
export function archiveBot(
  team: { readonly bots: Readonly<Record<string, { archived: boolean; stoppedAt?: number; stopEpoch?: number }>> },
  botId: string,
  now?: number,
): void {
  const bot = activeBot(team, botId);
  bot.archived = true;
  if (now !== undefined) bot.stoppedAt = Math.max(bot.stoppedAt ?? 0, now);
  bot.stopEpoch = (bot.stopEpoch ?? 0) + 1;
}

/**
 * Settled #14 / GK4B2-010: whether an approval, ask, or turn predates this Bot's latest suspend/archive
 * (even if the Bot has since resumed). Prefers causal `stopEpoch` when present; falls back to `stoppedAt`.
 */
export function botStoppedSince(
  bot: { readonly stoppedAt?: number; readonly stopEpoch?: number } | undefined,
  itemAt: number | undefined,
  itemEpoch?: number,
): boolean {
  if (!bot) return false;
  if (bot.stopEpoch !== undefined) {
    return (itemEpoch ?? 0) < bot.stopEpoch;
  }
  return bot.stoppedAt !== undefined && itemAt !== undefined && itemAt <= bot.stoppedAt;
}

export function requireMain(team: { readonly bots: Readonly<Record<string, { readonly archived: boolean; readonly mainBot: boolean }>> }, actor: string): void {
  if (!activeBot(team, actor).mainBot) throw new Error('Main Bot role required');
}

/**
 * One Bot of an external team snapshot (#739 Q4c, T1). The Host maps `model` to its own execution template.
 * `profileRevision` is the Host's profile revision, a decimal string. It is required when the Host owns the persona
 * projection (#879), and refused otherwise.
 */
export interface TeamSnapshotBot {
  id: string; name: string; role: string; persona: string; model: string; mainBot: boolean; profileRevision?: string;
  /** #1319: the Bot stays in the team but takes no new K8 work. A later snapshot without it restores the Bot. */
  participation?: 'suspended';
  /** #2549: the Bot opted out of dreaming. Absent: it follows the Host-wide `BotOptions.dreaming`, the only policy authority. */
  dreaming?: false;
  /** #2578: Host-owned logical skill ids merged into the Bot's execution template as `requiredSkills` (empty normalizes to omitted). */
  skills?: readonly SkillId[];
  /** Host-owned enabled toolset IDs merged into the Bot's execution as `requiredToolsets` (empty normalizes to omitted). */
  toolsets?: readonly ToolsetId[];
}
/**
 * `revision` is the authority's team revision. It is not the collaboration commit revision.
 */
export interface TeamSnapshot { revision: number; bots: TeamSnapshotBot[] }
/**
 * The team mode marker. Present: an external authority owns the Bots, and `revision` is its last applied team revision.
 * `persona` (#879): the Host projects each Bot's Agent home and reports readiness with `persona_ready`. The ledger keeps it.
 */
export interface ExternalTeam { revision: number; persona?: true }
export const TEAM_BOT_LIMIT = 24;
export type TeamModeCode = 'external_team' | 'stale_team' | 'external_persona' | 'bot_suspended';
export class TeamModeError extends Error {
  constructor(readonly code: TeamModeCode, message: string) { super(message); this.name = 'TeamModeError'; }
}
/**
 * The one check of whether a Bot can take new work (#1319). Absent or archived: `archived`. A suspended Bot is still a team
 * member, so membership and return checks read `archived` instead.
 */
export function inactive(bot: { readonly archived: boolean; readonly participation?: 'suspended' } | undefined): 'archived' | 'suspended' | undefined {
  if (!bot || bot.archived) return 'archived';
  return bot.participation;
}
/** A command that would give a suspended Bot new work refuses, and the commit writes nothing. */
export function refuseSuspended(team: { readonly bots: Readonly<Record<string, { readonly archived: boolean; readonly participation?: 'suspended' }>> },
  botId: string): void {
  if (inactive(team.bots[botId]) === 'suspended') throw new TeamModeError('bot_suspended', `bot_suspended: Bot ${botId} is not participating`);
}
/** T3: the team authority owns the Bots, so local Bot management refuses. */
export function refuseExternalTeam(team: { readonly external?: ExternalTeam }, action: string): void {
  if (team.external) throw new TeamModeError('external_team', `external_team: ${action} is owned by the team authority`);
}
const text = (value: unknown): value is string => typeof value === 'string';
/** A profile revision is the protocol's canonical positive decimal string: the protocol schema owns the rule. */
export function profileRevision(value: unknown): string {
  const parsed = AgentHomeProjectionProfileRevisionSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid profile revision');
  return parsed.data;
}
/** The persona projection value of a Bot profile. `updateBot` and a team snapshot write the same value. */
export function profileProjection(bot: { readonly name: string; readonly role: string; readonly persona: string; readonly model: string }) {
  return { schemaVersion: 'bot-profile.v1', name: bot.name, role: bot.role, persona: bot.persona, model: bot.model };
}
function botSkills(value: unknown): SkillId[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('Invalid team snapshot Bot skills: must be an array');
  if (value.length === 0) return undefined;
  const parsed = RequiredSkillsSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid team snapshot Bot skills: ${parsed.error.issues[0]?.message ?? parsed.error.message}`);
  return parsed.data;
}
/**
 * Merges a model template's `requiredSkills` with a Bot's `skills` as a template-first deduplicated union,
 * omitting `requiredSkills` when empty and refusing a combined list above 16 ids (#2578).
 */
export function withBotSkills<E extends { readonly payload: { readonly requiredSkills?: readonly SkillId[] } }>(
  execution: E,
  skills: readonly SkillId[] | undefined,
): E {
  const merged: SkillId[] = [];
  const seen = new Set<SkillId>();
  for (const id of [...(execution.payload.requiredSkills ?? []), ...(skills ?? [])]) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  const { requiredSkills: _prev, ...rest } = execution.payload;
  if (merged.length === 0) return { ...execution, payload: rest } as E;
  const parsed = RequiredSkillsSchema.safeParse(merged);
  if (!parsed.success) throw new Error(`Bot execution requiredSkills invalid: ${parsed.error.issues[0]?.message ?? parsed.error.message}`);
  return { ...execution, payload: { ...rest, requiredSkills: parsed.data } } as E;
}
function botToolsets(value: unknown): ToolsetId[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('Invalid team snapshot Bot toolsets: must be an array');
  if (value.length === 0) return undefined;
  const parsed = RequiredToolsetsSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid team snapshot Bot toolsets: ${parsed.error.issues[0]?.message ?? parsed.error.message}`);
  return parsed.data;
}
/** Merges the template and Bot toolsets in that order, keeping each ID once. */
export function withBotToolsets<E extends { readonly payload: { readonly requiredToolsets?: readonly ToolsetId[] } }>(
  execution: E,
  toolsets: readonly ToolsetId[] | undefined,
): E {
  const { requiredToolsets, ...rest } = execution.payload;
  const merged = [...new Set([...(requiredToolsets ?? []), ...(toolsets ?? [])])];
  if (merged.length === 0) return { ...execution, payload: rest } as E;
  const parsed = RequiredToolsetsSchema.safeParse(merged);
  if (!parsed.success) throw new Error(`Bot execution requiredToolsets invalid: ${parsed.error.issues[0]?.message ?? parsed.error.message}`);
  return { ...execution, payload: { ...rest, requiredToolsets: parsed.data } } as E;
}
/** A validated copy, with the Bots sorted by id: the Bot order is not content. */
export function teamSnapshot(value: unknown): TeamSnapshot {
  const row = value as Partial<TeamSnapshot> | null;
  if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.revision) || row.revision! < 1 || !Array.isArray(row.bots)) {
    throw new Error('Invalid team snapshot');
  }
  const bots = row.bots.map(bot => {
    if (!bot || typeof bot !== 'object' || !text(bot.id) || !bot.id || !text(bot.name) || !text(bot.role) || !text(bot.persona)
      || !text(bot.model) || typeof bot.mainBot !== 'boolean' || bot.participation !== undefined && bot.participation !== 'suspended'
      || bot.dreaming !== undefined && bot.dreaming !== false) {
      throw new Error('Invalid team snapshot Bot');
    }
    // The id becomes the projection agentRef and a home directory name. Bot rows are plain object keys, so an id
    // such as `__proto__` or `constructor` is refused too.
    if (bot.id in Object.prototype || !AgentHomeProjectionAgentRefSchema.safeParse({ agentId: bot.id, profileRevision: '1' }).success) {
      throw new Error('Invalid team snapshot Bot id');
    }
    const skills = botSkills(bot.skills), toolsets = botToolsets(bot.toolsets);
    const row: TeamSnapshotBot = { id: bot.id, name: bot.name, role: bot.role, persona: bot.persona, model: bot.model, mainBot: bot.mainBot,
      ...(bot.profileRevision === undefined ? {} : { profileRevision: profileRevision(bot.profileRevision) }),
      // Only a row that sets a field carries it, so a snapshot without it keeps its evidence.
      ...(bot.participation ? { participation: bot.participation } : {}),
      ...(bot.dreaming === undefined ? {} : { dreaming: bot.dreaming }),
      ...(skills === undefined ? {} : { skills }), ...(toolsets === undefined ? {} : { toolsets }) };
    // A projection that the server refuses would leave the Bot never ready, so the snapshot is refused first.
    if (!AgentHomeProjectionValueSchema.safeParse(profileProjection(row)).success) throw new Error('Team snapshot Bot projection is too large');
    return row;
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (new Set(bots.map(bot => bot.id)).size !== bots.length) throw new Error('Duplicate team snapshot Bot');
  if (bots.length > TEAM_BOT_LIMIT) throw new Error(`Team Bot limit is ${TEAM_BOT_LIMIT}`);
  return { revision: row.revision!, bots };
}
