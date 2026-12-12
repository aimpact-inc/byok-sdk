import type { CliConnectionState } from './cli-connectors.ts';
/**
 * The bot bridge domain (#2711, ADR-057): a Bot's profile, archive, memory and Library. Methods are named `bot.<verb>`; the
 * Host handlers live in `src/host/k8/domain.ts`.
 */
import type { BotAutonomyView } from '../../host/autonomy/view.ts';
import type { BotMemory } from '../../host/conversation/types.ts';
import type { BotLibrary } from '../../host/conversation/view.ts';
import type { SkillRefusal, SkillsSelectionRefusal } from '../../host/settings/types.ts';
import type { BotConnector, BotProfile, BotResource } from '../../host/store/types.ts';
import type { BridgeDomain } from '../domain.ts';

/**
 * Params for `bot.save`: omitted optional fields (`preset`, `toolsets`, `skills`, `dreaming`, `autonomy`) leave the
 * Bot's stored values unchanged on edit. Creating a new Bot requires `autonomy` (`'auto'` or `'observe'`), applied in
 * the same command with no implicit default.
 */
export interface SaveBotParams extends Omit<BotProfile, 'dreaming'> {
  /** Absent leaves the saved value, `false` opts the Bot out of dreaming and `true` clears the opt-out. */
  readonly dreaming?: boolean;
  /** Required when creating a new Bot; omitted on edit leaves the Bot's stored autonomy unchanged. */
  readonly autonomy?: 'observe' | 'auto';
  /** Required when submitting a toolset selection, including an explicit empty selection. */
  readonly toolsetsRevision?: string;
  /** Required when submitting a skill selection, including an explicit empty selection. */
  readonly skillsRevision?: string;
}

export type BotToolsetRefusal = {
  readonly ok: false;
  readonly code: 'mcp_toolset_server_name_collision' | 'mcp_toolset_revision_conflict' | 'mcp_toolset_model_unsupported';
  readonly message: string;
};

export type BotSkillRefusal = SkillsSelectionRefusal | SkillRefusal<'skill_model_unsupported'>;

/** A Bot that has resources keeps a model that can take them (#2713). */
export type BotResourceModelRefusal = { readonly ok: false; readonly code: 'resource_model_unsupported'; readonly message: string };

/** #2713: at most this many linked folders and uploaded files per Bot, and this many bytes per uploaded file. */
export const BOT_FOLDERS_MAX = 16;
export const BOT_FILES_MAX = 64;
export const BOT_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** One resource as Profile › Workspace shows it: `available` is false when the folder or the copy is gone or replaced. */
export interface BotResourceView extends BotResource {
  readonly available: boolean;
}

/**
 * A Bot's resources (#2713, ADR-043 revised). `supported` is whether the Bot's model runtime accepts reader resource
 * folders, so on another model the list is shown but the Bot cannot use it and nothing can be added.
 */
export interface BotResourcesView {
  readonly supported: boolean;
  readonly resources: readonly BotResourceView[];
}

/**
 * One device-wide connection as the Bot sheet shows it (ADR-059 D14). The owner connects it once in Settings ›
 * Connectors; `enabled` is this Bot's switch. A Bot that is off gets no guidance or action for it.
 */
export interface BotConnectorView {
  readonly id: BotConnector;
  /** The device-wide connection: only `connected` and `upgrade_needed` let a switch turn on. */
  readonly connection: CliConnectionState | 'interrupted' | 'upgrade_needed';
  readonly enabled: boolean;
  /** This Bot's watches that are not removed; they keep reporting when the switch is off. */
  readonly watches: number;
}

/** The connectors this build ships, each with the Bot's switch. */
export interface BotConnectorsView {
  readonly connectors: readonly BotConnectorView[];
}

export type BotResourceRefusal = {
  readonly ok: false;
  readonly code: 'resource_model_unsupported' | 'resource_path_refused' | 'resource_limit' | 'resource_exists';
  readonly message: string;
};

/** Reference to one stored web page artifact version (ADR-0070 D5). */
export interface PageRef {
  readonly botId: string;
  readonly pageId: number;
  readonly version?: number;
}

export interface BotMethods {
  /** Creates (under a renderer-made id, reused on retry) or edits a Bot. */
  'bot.save': { params: SaveBotParams; result: null | BotToolsetRefusal | BotSkillRefusal | BotResourceModelRefusal };
  /** Archives a Bot for good. */
  'bot.archive': { params: { id: string }; result: null };
  /** One Bot's memory: `MEMORY.md` against its limit, its notes and its last dream. Read-only; an unknown Bot is refused. */
  /** The Bot's memory files; with `note` (a name `notes.files` lists) also that note's text, for the memory tab. */
  'bot.memory': { params: { botId: string; note?: string }; result: BotMemory };
  /**
   * Shell only (#2704): the absolute path of the Bot's `MEMORY.md`, for `shell.openMemory`. Refused for an unknown Bot
   * and when `MEMORY.md` is not a regular file.
   */
  'bot.memoryFile': { params: { botId: string }; result: { path: string } };
  /**
   * Shell only (ADR-0070 D5): the absolute path of one stored page version's shell HTML file and its suggested `.html`
   * filename, for `shell.openPage` and `shell.savePage`.
   */
  'bot.pageFile': { params: PageRef; result: { path: string; name: string } };
  /**
   * #2733: the Bot's Library (Profile › Library): its widgets and reports by thread, newest first, reports with their
   * L1 envelopes. Read-only; an unknown Bot is refused, an archived one answers.
   */
  'bot.library': { params: { botId: string }; result: BotLibrary };
  /**
   * #1229, #2713: the Bot's autonomy and what it would have done while observing (Profile › Activity › Suggested). An
   * unknown Bot is refused.
   */
  'bot.autonomy': { params: { botId: string }; result: BotAutonomyView };
  /**
   * Lets the Bot act on its own (`auto`) or only suggest (`observe`): its routines and autonomous
   * new threads. It applies to the Bot's next outcomes; a suggestion already recorded is not applied.
   */
  'bot.setAutonomy': { params: { botId: string; autonomy: 'observe' | 'auto' }; result: null };
  /** #2713: the Bot's linked folders and uploaded files (Profile › Workspace). An unknown or archived Bot is refused. */
  'bot.resources': { params: { botId: string }; result: BotResourcesView };
  /**
   * Links a folder the owner picked, read-only or editable, under a renderer-made id (reused on retry). The Host links
   * its canonical path; a symbolic link, a folder that is not a directory, or one that holds or lies in this app's own
   * data is refused. The Bot's file tools reach it from its next Turn.
   */
  'bot.linkFolder': { params: { botId: string; resourceId: string; path: string; access: 'read' | 'write' }; result: null | BotResourceRefusal };
  /**
   * Copies a file the owner picked into the Bot's files, read-only, under a renderer-made id (reused on retry). A symbolic
   * link, a file over {@link BOT_FILE_MAX_BYTES} or a name the Bot already has is refused.
   */
  'bot.addFile': { params: { botId: string; resourceId: string; path: string }; result: null | BotResourceRefusal };
  /** Removes a resource; an uploaded file's copy is deleted. Running Turns keep the scope they started with. */
  'bot.removeResource': { params: { botId: string; resourceId: string }; result: null };
  /** Lets the Bot edit a linked folder (`write`) or only read it. */
  'bot.setFolderAccess': { params: { botId: string; resourceId: string; access: 'read' | 'write' }; result: null };
  /**
   * ADR-059 D14: the connectors and this Bot's switches (the Bot sheet's Tools tab). A Bot not created yet has every
   * switch off; an archived Bot is refused.
   */
  'bot.connectors': { params: { botId: string }; result: BotConnectorsView };
  /**
   * Turns one connector on or off for the Bot from its next Turn. Turning one on needs the device-wide connection
   * (`connector_not_connected`); turning one off is always allowed and leaves the Bot's watches as they are.
   */
  'bot.setConnector': { params: { botId: string; connector: BotConnector; enabled: boolean }; result: BotConnectorsView };
}

export const BOT_DOMAIN = {
  renderer: [
    'bot.save', 'bot.archive', 'bot.memory', 'bot.library', 'bot.autonomy', 'bot.setAutonomy',
    'bot.resources', 'bot.linkFolder', 'bot.addFile', 'bot.removeResource', 'bot.setFolderAccess',
    'bot.connectors', 'bot.setConnector',
  ],
  main: [],
  shellToHost: ['bot.memoryFile', 'bot.pageFile'],
} as const satisfies BridgeDomain<BotMethods>;
