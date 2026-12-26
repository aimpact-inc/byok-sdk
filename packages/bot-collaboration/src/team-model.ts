import type { SkillId, ToolsetId } from '@byok-sdk/protocol';
import type { AgentHomeProjectionRequest } from '@byok-sdk/server';
import type { ExecutionTemplate } from '@byok-sdk/server/execution-core';
import type { Autonomy } from './rules/autonomy.js';
import type { ExternalTeam } from './rules/team.js';

export interface BotProfile {
  id: string; name: string; role: string; persona: string; model: string;
  mainBot: boolean; archived: boolean; revision: string; readyRevision: string | null;
  /**
   * Host autonomy policy (#1229). Absent reads as `observe`, the default of a new Bot: autonomous actions (`create_routine`,
   * autonomous `open_thread`) are recorded as would-do until the owner switches this Bot to `auto`. Host state, never wire.
   */
  autonomy?: Autonomy;
  /** #1319: the team authority suspended this Bot. It stays a member and takes no new work. Absent: participating. */
  participation?: 'suspended';
  /** Settled #14 / GK4B2-010: monotonic timestamp when this Bot was last suspended or archived; never cleared on resume. */
  stoppedAt?: number;
  /** Settled #14 / GK4B2-010: monotonic stop generation incremented on suspend/archive so same-ms resume never revives pre-stop work. */
  stopEpoch?: number;
  /** #2549: the Bot opted out of dreaming. Absent: it follows the Host-wide `BotOptions.dreaming`, the only policy authority. */
  dreaming?: false;
  /** #2578: Host-owned logical skill ids merged into this Bot's execution template as `requiredSkills` (omitted when empty). */
  skills?: readonly SkillId[];
  /** Host-owned read-only toolset IDs merged into this Bot's execution as `requiredToolsets`. */
  toolsets?: readonly ToolsetId[];
  execution: ExecutionTemplate;
}
export interface HomeOperation {
  sequence: number; botId: string; request: AgentHomeProjectionRequest;
  retries: AgentHomeProjectionRequest[]; retryAt?: number;
  status: 'pending' | 'applied' | 'failed'; error?: string;
  /** Set in the transaction before the first write is sent (#957), so a crash or a failed send still counts it as sent. */
  sent?: true;
}
export interface TeamState {
  bots: Record<string, BotProfile>;
  notes: Array<{ id: string; text: string }>;
  homeOperations: HomeOperation[];
  /** External team mode (#739 Q4c). Absent: this Host owns its local team. */
  external?: ExternalTeam;
}
export function emptyTeam(): TeamState {
  return { bots: {}, notes: [], homeOperations: [] };
}
