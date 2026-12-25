// The `.` entry: the L Host (BotCollaboration), its ledger options and compaction veto, the daemon side of the persona
// projection and the team snapshot validator. Node only: host.ts and store-compatibility.ts use Node I/O.
export { inspectLedger } from './store-compatibility.js';
export { BotCollaboration } from './host.js';
export { botCompactVeto, botLedgerOptions } from './compaction.js';
export { botCollaborationRowCodec } from './row-codec.js';
export { BOT_AREAS, BotRowRefusalError, BotRowStore } from './row-store/index.js';
export type { BotRowStoreOptions } from './row-store/index.js';
export type { AgentMessageInput, BotOptions, HostIntentCancelResult, HostIntentHandler, HostIntentMessageHandler, MessageServer } from './host.js';
export type { BotRoutine, RoutineSummary } from './routines.js';
export { TeamModeError, teamSnapshot, type TeamModeCode, type TeamSnapshot, type TeamSnapshotBot } from './rules/team.js';
export { createBotPersonaProjection, type BotPersonaProjectionContext, type BotPersonaProjectionOptions } from './persona.js';
export type { BotExecutionTemplate, BotProviderSettings, BotRuntimeAccess, ProviderConfiguration, ProviderSettings, ThreadModelPick } from './providers.js';
