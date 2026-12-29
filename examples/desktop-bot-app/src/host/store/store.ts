import { randomBytes } from 'node:crypto';
import { statSync, type Stats } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StoreCompatibilityVerdict } from '@byok-sdk/store';
import type { JsonValue } from '@byok-sdk/wire';
import { NOTION_ARTIFACT_KINDS, type NotionArtifactRef, type NotionLocale, type NotionSaved } from '../../bridge/domains/notion.ts';
import { BOT_CONNECTORS } from './types.ts';
import {
  SQLITE_USER_OBJECT,
  SqliteSnapshotError,
  readSqliteSnapshot,
  sqliteOpenPath,
} from '@byok-sdk/store/sqlite';
import { RequiredSkillsSchema, RequiredToolsetsSchema } from '@byok-sdk/wire';
import type { HostItemRecord } from '@aimpact-inc/gen-ui-host';
import { reportLayoutSpec } from '../../reports/layout/report-layout.ts';
import { PAGE_LIMITS } from '../../pages/limits.ts';
import { refusePage, type PageFailure, type PageOutcome, type PageVersionSummary, type PageWriteResult } from '../../pages/types.ts';
import { DRIVE_SAVE_KINDS, type DrivePending, type DriveSaved, type DriveView } from '../../bridge/domains/drive.ts';
import { ONEDRIVE_SAVE_KINDS, type OneDrivePending, type OneDriveSaved } from '../../bridge/domains/onedrive.ts';
import type { AccountStore, OAuthAccount } from '../oauth/connection.ts';
import { checkWidgetAction } from '../../widgets/actions.ts';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import { isPlainObject, type SnapshotRef, type WidgetItemId } from '../../widgets/spec.ts';
import type { RenderWidgetResult, ReportToolOutcome, ToolFailure, WidgetOutcome } from '../../widgets/types.ts';
import type { WidgetActionTable } from '../../widgets/translate.ts';
import { CLI_ARTIFACT_FORMATS, CLI_CONNECTORS, type CliConnectorId, type CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import type { SavedRemote } from '../cli-connectors/vendors.ts';
import type { Caller } from '../bots/contract.ts';
import type {
  AdmittedReport, AdmittedWidget, BotConnector, BotProfile, BotResource, BotRow, ChannelProfile, ChannelRow, EffectShot, EffectShotOwner,
  PageRecord, ReportItemId, ReportRecord, ReportWriteResult, RoutineGrantRecord, RoutineGrantStatus, StandingRule, TopicBotRow, TopicDecision,
  TopicDecisionBy, TopicDecisionKind, TopicDecisionRecord, TopicFileRow, TopicPostKind, TopicPostRecord, TopicRow, TurnLogRow,
  WidgetActionSubmission, WidgetPress, WidgetRecord, WidgetSource,
} from './types.ts';

import { INBOUND_MCP_CALL_METHODS, INBOUND_MCP_CALL_OUTCOMES, INBOUND_MCP_TRANSPORTS,
  type InboundMcpCallLogEntry, type InboundMcpKeyView, type McpCallLogParams } from '../connect/types.ts';
import { assertPhoneCommitAuthorized } from '../connect/commit-fence.ts';

type OAuthProvider = 'google' | 'microsoft';
interface ArtifactReceipts {
  drive: DriveSaved;
  onedrive: OneDriveSaved;
}

export interface StoredInboundMcpKey extends InboundMcpKeyView {
  readonly salt: string;
  readonly digest: string;
}

export interface StoredRemotePhone {
  readonly phoneId: string;
  readonly signPubHex: string;
  readonly label: string;
  readonly trustMode: 'qr-pinned';
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

/** A report whose newest rev is not yet saved to an auto-save connector. */
export interface PendingReport {
  readonly botId: string;
  readonly key: string;
  readonly rev: number;
}

export interface StoredCliArtifactSave extends SavedRemote {
  readonly rev: number;
}

export interface WechatAccount {
  readonly contextToken: string | null;
  readonly cursor: string | null;
  readonly helloAt: number | null;
  readonly expired: boolean;
}

const sqlEnum = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');

/**
 * A store of another version is refused as it is. `Start fresh` moves an older one aside, and the step for the update
 * from 0.57 fills a new file from schema 20.
 */
export const HOST_STORE_SCHEMA_VERSION = 21;
const SCHEMA_VERSION = HOST_STORE_SCHEMA_VERSION;
const CONFLICT_TOPIC_PREFIX = 'conflict_check_topic:';
/**
 * What the Host has not: the settings of the Bots, and everything that is not a chat. Messages, answers, questions,
 * cards and threads are rows of the Host in `host.sqlite`, and the ids of its turns and threads stand here without a check.
 *
 * - `turn_log` is a copy of what the app wants to know of a turn that ended. It can be filled again.
 * - A widget, a report and a page stand in the chat at their `turn_id`. `at` is when they were made: a later clear of the
 *   thread folds them.
 * - `widget_actions` holds a press before the Host has its message, with `turn_id` once it has.
 * - `topic_posts` call Bots into a topic. A Bot works on a topic in one thread, whose id names both.
 * - `topic_decisions` and `topic_files` keep what the owner decided in a topic and which files its Bots touched, for the
 *   topic and for the check for conflicts between topics.
 * - `bot_connectors` has a row for each connection that is switched on for a Bot.
 */
const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, persona TEXT NOT NULL, model TEXT NOT NULL,
  preset TEXT CHECK (preset IS NULL OR preset <> ''),
  archived INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
  toolsets TEXT NOT NULL DEFAULT '[]', skills TEXT NOT NULL DEFAULT '[]') STRICT;
CREATE TABLE turn_log (turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bot_id TEXT NOT NULL, root_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1), attempt_id TEXT CHECK (attempt_id <> ''),
  asked_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
  todo_done INTEGER CHECK (todo_done >= 0), todo_total INTEGER CHECK (todo_total >= todo_done),
  UNIQUE (thread_id, ordinal), CHECK ((todo_done IS NULL) = (todo_total IS NULL))) STRICT;
CREATE INDEX turn_log_attempt ON turn_log (attempt_id);
INSERT INTO meta (key, value) VALUES ('schema', ${SCHEMA_VERSION}), ('widget_seq', 0), ('report_seq', 0), ('page_seq', 0), ('inbound_mcp_enabled', 0), ('mobile_remote_enabled', 0), ('conflict_check_at', 0);
CREATE TABLE widgets (id INTEGER PRIMARY KEY, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  at INTEGER NOT NULL CHECK (at >= 0), component TEXT NOT NULL, record TEXT NOT NULL, actions TEXT NOT NULL, request TEXT) STRICT;
CREATE INDEX widgets_bot ON widgets (bot_id, id);
CREATE INDEX widgets_turn ON widgets (turn_id);
CREATE TABLE widget_actions (
  widget_id INTEGER NOT NULL REFERENCES widgets (id), action TEXT NOT NULL,
  action_key TEXT NOT NULL UNIQUE, text TEXT NOT NULL, at INTEGER NOT NULL, turn_id TEXT CHECK (turn_id <> ''),
  PRIMARY KEY (widget_id, action)
) STRICT;
CREATE TABLE reports (id INTEGER PRIMARY KEY, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  at INTEGER NOT NULL CHECK (at >= 0), spec TEXT NOT NULL, record TEXT NOT NULL, requests TEXT NOT NULL DEFAULT '{}') STRICT;
CREATE INDEX reports_bot ON reports (bot_id, id);
CREATE INDEX reports_turn ON reports (turn_id);
CREATE TABLE report_turn_patches (turn_id TEXT PRIMARY KEY, patches INTEGER NOT NULL CHECK (patches >= 1)) STRICT;
CREATE TABLE pages (id INTEGER PRIMARY KEY, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  at INTEGER NOT NULL CHECK (at >= 0), title TEXT NOT NULL,
  current_version INTEGER NOT NULL CHECK (current_version >= 1)) STRICT;
CREATE INDEX pages_bot ON pages (bot_id, id);
CREATE INDEX pages_turn ON pages (turn_id);
CREATE TABLE page_versions (page_id INTEGER NOT NULL REFERENCES pages (id), version INTEGER NOT NULL CHECK (version >= 1),
  turn_id TEXT NOT NULL, bytes INTEGER NOT NULL CHECK (bytes >= 0), note TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, version)) STRICT;
CREATE INDEX page_versions_turn ON page_versions (turn_id);
CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, announcement TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL) STRICT;
CREATE TABLE topics (id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups (id), title TEXT NOT NULL, created INTEGER NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, viewed INTEGER NOT NULL DEFAULT 0,
  budget INTEGER CHECK (budget IS NULL OR budget > 0)) STRICT;
CREATE INDEX topics_group ON topics (group_id, created);
CREATE TABLE topic_posts (seq INTEGER PRIMARY KEY AUTOINCREMENT, topic_id TEXT NOT NULL REFERENCES topics (id), action_id TEXT NOT NULL UNIQUE,
  author TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'post' CHECK (kind IN ('post', 'call', 'synthesis', 'verify')),
  text TEXT NOT NULL, mentions TEXT NOT NULL, targets TEXT NOT NULL, ref_turn TEXT, at INTEGER NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX topic_posts_topic ON topic_posts (topic_id, seq);
CREATE TABLE topic_bots (topic_id TEXT NOT NULL REFERENCES topics (id), bot_id TEXT NOT NULL REFERENCES bots (id),
  called_by TEXT NOT NULL, joined INTEGER NOT NULL,
  PRIMARY KEY (topic_id, bot_id)) STRICT;
CREATE TABLE topic_tags (topic_id TEXT NOT NULL REFERENCES topics (id), tag TEXT NOT NULL, PRIMARY KEY (topic_id, tag)) STRICT;
CREATE INDEX topic_tags_tag ON topic_tags (tag);
CREATE TABLE topic_decisions (id TEXT PRIMARY KEY, topic_id TEXT NOT NULL REFERENCES topics (id),
  bot_id TEXT NOT NULL REFERENCES bots (id), kind TEXT NOT NULL CHECK (kind IN ('choice', 'text', 'approve', 'decline')),
  question TEXT NOT NULL, answer TEXT NOT NULL, by TEXT NOT NULL CHECK (by IN ('owner', 'expiry', 'rule')),
  consequence TEXT, at INTEGER NOT NULL) STRICT;
CREATE INDEX topic_decisions_topic ON topic_decisions (topic_id, at, id);
CREATE TABLE topic_files (topic_id TEXT NOT NULL REFERENCES topics (id), path TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (topic_id, path)) STRICT;
CREATE TABLE bot_resources (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots (id),
  kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')), name TEXT NOT NULL, path TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('read', 'write')), added INTEGER NOT NULL,
  UNIQUE (bot_id, path), CHECK (kind = 'folder' OR access = 'read')) STRICT;
CREATE INDEX bot_resources_bot ON bot_resources (bot_id, added);
CREATE TABLE bot_connectors (bot_id TEXT NOT NULL REFERENCES bots (id), connector TEXT NOT NULL CHECK (connector IN (${sqlEnum(BOT_CONNECTORS)})),
  PRIMARY KEY (bot_id, connector)) STRICT;
CREATE TABLE oauth_accounts (
  provider TEXT PRIMARY KEY CHECK (provider IN ('google', 'microsoft')),
  subject TEXT NOT NULL, email TEXT NOT NULL, scopes TEXT NOT NULL, locale TEXT NOT NULL, expired INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE drive_folders (key TEXT PRIMARY KEY, drive_id TEXT NOT NULL) STRICT;
CREATE TABLE onedrive_root (id INTEGER PRIMARY KEY CHECK (id = 1), url TEXT NOT NULL) STRICT;
CREATE TABLE onedrive_folders (bot_id TEXT PRIMARY KEY REFERENCES bots (id), item_id TEXT NOT NULL) STRICT;
CREATE TABLE artifact_saves (
  service TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots (id), artifact_key TEXT NOT NULL,
  kind TEXT NOT NULL, item_id TEXT NOT NULL, url TEXT NOT NULL, saved_at INTEGER NOT NULL, rev INTEGER NOT NULL CHECK (rev >= 1),
  CHECK ((service = 'drive' AND kind IN (${sqlEnum(DRIVE_SAVE_KINDS)}))
    OR (service = 'onedrive' AND kind IN (${sqlEnum(ONEDRIVE_SAVE_KINDS)}))),
  PRIMARY KEY (service, bot_id, artifact_key, kind)
) STRICT;
CREATE TABLE cli_artifact_saves (connector TEXT NOT NULL CHECK (connector IN (${sqlEnum(CLI_CONNECTORS)})),
  account TEXT NOT NULL, artifact_id TEXT NOT NULL, format TEXT NOT NULL CHECK (format IN (${sqlEnum(CLI_ARTIFACT_FORMATS)})),
  remote_id TEXT NOT NULL, url TEXT, rev INTEGER NOT NULL CHECK (rev >= 1),
  PRIMARY KEY (connector, account, artifact_id, format)) STRICT;
CREATE TABLE notion_account (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), locale TEXT NOT NULL CHECK (locale IN ('en', 'zh'))) STRICT;
CREATE TABLE notion_root (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), page_id TEXT NOT NULL) STRICT;
CREATE TABLE notion_bot_pages (bot_id TEXT PRIMARY KEY REFERENCES bots (id), page_id TEXT NOT NULL) STRICT;
CREATE TABLE notion_saves (
  bot_id TEXT NOT NULL REFERENCES bots (id), artifact_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (${sqlEnum(NOTION_ARTIFACT_KINDS)})),
  page_id TEXT NOT NULL, url TEXT NOT NULL, saved_at INTEGER NOT NULL,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  PRIMARY KEY (bot_id, artifact_key, kind)
) STRICT;
CREATE TABLE wechat_account (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  context_token TEXT CHECK (context_token IS NULL OR context_token <> ''),
  cursor TEXT,
  hello_at INTEGER,
  expired INTEGER NOT NULL DEFAULT 0 CHECK (expired IN (0, 1)),
  CHECK ((context_token IS NULL) = (hello_at IS NULL))
) STRICT;
CREATE TABLE effect_shots (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, turn_id TEXT NOT NULL, card_id TEXT NOT NULL,
  step INTEGER NOT NULL CHECK (step >= 0), png BLOB NOT NULL, width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0), created INTEGER NOT NULL) STRICT;
CREATE INDEX effect_shots_bot ON effect_shots (bot_id);
CREATE TABLE inbound_mcp_keys (
  key_id TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, digest TEXT NOT NULL,
  scopes_json TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
) STRICT;
CREATE TABLE inbound_mcp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, key_id TEXT, key_name TEXT,
  transport TEXT NOT NULL CHECK (transport IN (${sqlEnum(INBOUND_MCP_TRANSPORTS)})),
  method TEXT NOT NULL CHECK (method IN (${sqlEnum(INBOUND_MCP_CALL_METHODS)})),
  tool_name TEXT, scope TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN (${sqlEnum(INBOUND_MCP_CALL_OUTCOMES)})),
  http_status INTEGER, duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  CHECK ((key_id IS NULL) = (key_name IS NULL)),
  CHECK ((tool_name IS NULL) = (scope IS NULL)),
  CHECK (method = 'tools/call' OR tool_name IS NULL)
) STRICT;
CREATE TABLE remote_phones (
  phone_id TEXT PRIMARY KEY,
  sign_pub_hex TEXT NOT NULL,
  label TEXT NOT NULL,
  trust_mode TEXT NOT NULL CHECK (trust_mode IN ('qr-pinned')),
  paired_at INTEGER NOT NULL,
  last_seen_at INTEGER
) STRICT;
CREATE TABLE routine_grants (
  bot_id TEXT NOT NULL REFERENCES bots (id),
  routine_id TEXT NOT NULL CHECK (routine_id <> ''),
  extension_id TEXT NOT NULL CHECK (extension_id <> ''),
  operation_id TEXT NOT NULL CHECK (operation_id <> ''),
  definition_digest TEXT NOT NULL CHECK (definition_digest <> ''),
  binding_digest TEXT NOT NULL CHECK (binding_digest <> ''),
  scope_summary TEXT NOT NULL DEFAULT '',
  effect TEXT NOT NULL CHECK (effect = 'read'),
  status TEXT NOT NULL CHECK (status IN ('granted', 'revoked')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, routine_id, extension_id, operation_id)
) STRICT;
CREATE INDEX routine_grants_routine ON routine_grants (bot_id, routine_id);
`;

interface TableColumn {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly pk: number;
}

/** What {@link assertStructure} compares. The text of the SQL is not in it: another formatting is the same store. */
interface StoreStructure {
  readonly tables: ReadonlyMap<string, readonly TableColumn[]>;
  readonly indexes: ReadonlySet<string>;
  readonly metaKeys: readonly string[];
}

function structureOf(db: DatabaseSync): StoreStructure {
  const names = (type: 'table' | 'index') =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND ${SQLITE_USER_OBJECT}`).all(type) as { name: string }[]).map(row => row.name);
  const columns = db.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?) ORDER BY cid');
  return {
    tables: new Map(names('table').map(table => [table, columns.all(table) as unknown as TableColumn[]])),
    indexes: new Set(names('index')),
    metaKeys: (db.prepare('SELECT key FROM meta').all() as { key: string }[]).map(row => row.key),
  };
}

let ownStructure: StoreStructure | undefined;
/** The structure of a store that this build makes. */
function currentStructure(): StoreStructure {
  if (ownStructure) return ownStructure;
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA);
    ownStructure = structureOf(db);
    return ownStructure;
  } finally {
    db.close();
  }
}

/** The newest screenshots a Bot keeps; an older one is deleted when a newer one is written, so the store stays bounded. */
export const EFFECT_SHOTS_PER_BOT = 240;

/**
 * Desktop's own limit on the MCP toolsets a user selects for one Bot. It is fixed, not derived from the Host-reserved
 * toolsets that the shared protocol schema also counts.
 */
export const USER_BOT_TOOLSETS_MAX = 16;
export const USER_BOT_SKILLS_MAX = 16;
export const UserBotToolsetsSchema = RequiredToolsetsSchema.max(USER_BOT_TOOLSETS_MAX);

export interface BotEntryEligibility {
  readonly supports: (kind: 'toolsets' | 'skills', model: string) => boolean;
  readonly canAddToolset: (current: readonly string[], id: string) => boolean;
}

/** Single rule for whether a Bot on `model` with `current` selections can take one more Skill or toolset `id`. */
export function canBotTakeEntry(
  eligibility: BotEntryEligibility,
  kind: 'toolsets' | 'skills',
  model: string,
  current: readonly string[],
  id: string,
): boolean {
  if (current.includes(id) || !eligibility.supports(kind, model)) return false;
  if (kind === 'skills') return current.length < USER_BOT_SKILLS_MAX;
  return current.length < USER_BOT_TOOLSETS_MAX && eligibility.canAddToolset(current, id);
}

export interface BotSelection {
  readonly toolsets: readonly string[];
  readonly skills: readonly string[];
}

/** `picked` plus the product's default toolsets, then each enabled plugin entry that still fits a Bot on `modelId`. */
export type NewBotDefaults = (modelId: string, picked?: BotSelection) => BotSelection;

export function newBotDefaults(
  eligibility: BotEntryEligibility,
  productToolsets: readonly string[],
  plugins: { readonly toolsetIds: readonly string[]; readonly skillIds: readonly string[] },
  modelId: string,
  picked: BotSelection = { toolsets: [], skills: [] },
): BotSelection {
  const toolsets = [...new Set([...picked.toolsets, ...productToolsets])].slice(0, USER_BOT_TOOLSETS_MAX);
  const skills = [...picked.skills];
  for (const id of plugins.toolsetIds) if (canBotTakeEntry(eligibility, 'toolsets', modelId, toolsets, id)) toolsets.push(id);
  for (const id of plugins.skillIds) if (canBotTakeEntry(eligibility, 'skills', modelId, skills, id)) skills.push(id);
  return { toolsets, skills };
}

/** A keyed command that was already committed with other arguments. Nothing changes. */
export class StoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreConflictError';
  }
}

/** A new widget submission that could not be validated. */
export class WidgetActionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WidgetActionInputError';
  }
}

/** A routine grant update whose expected revision does not match the current persisted revision. */
export class RoutineGrantRevisionConflictError extends Error {
  readonly expectedRevision: number;
  readonly actualRevision: number;
  constructor(expectedRevision: number, actualRevision: number) {
    super(`Routine grant revision conflict: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = 'RoutineGrantRevisionConflictError';
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export type StoreFormatErrorCode = 'host_store_schema_unsupported' | 'host_store_schema_invalid';

/** A file in another format than this Host's store. It is refused before any write and left as it is. */
export class StoreFormatError extends Error {
  readonly code?: StoreFormatErrorCode;
  readonly foundVersion?: number;
  constructor(message: string, details?: { readonly code: StoreFormatErrorCode; readonly foundVersion?: number }) {
    super(message);
    this.name = 'StoreFormatError';
    if (details) {
      this.code = details.code;
      if (details.foundVersion !== undefined) this.foundVersion = details.foundVersion;
    }
  }
}

function requiresFreshStore(version: unknown): boolean {
  return typeof version === 'number' && Number.isInteger(version) && version >= 0 && version < SCHEMA_VERSION;
}

/** @throws {StoreFormatError} for a file that says it is of this version and is not. */
function assertStructure(db: DatabaseSync, file: string): void {
  const refuse = (what: string): never => {
    throw new StoreFormatError(`Host store ${file} claims schema ${SCHEMA_VERSION} ${what}`, { code: 'host_store_schema_invalid' });
  };
  const expected = currentStructure();
  const found = structureOf(db);
  const missing = [...expected.tables.keys()].filter(name => !found.tables.has(name)).sort();
  const unexpected = [...found.tables.keys()].filter(name => !expected.tables.has(name)).sort();
  if (missing.length > 0 || unexpected.length > 0) {
    const details = [
      ...(missing.length > 0 ? [`missing tables: ${missing.join(', ')}`] : []),
      ...(unexpected.length > 0 ? [`unexpected tables: ${unexpected.join(', ')}`] : []),
    ].join('; ');
    refuse(`with incompatible structure (${details})`);
  }
  for (const [table, columns] of expected.tables) {
    if (JSON.stringify(found.tables.get(table)) !== JSON.stringify(columns)) refuse(`with incompatible columns in ${table}`);
  }
  for (const index of expected.indexes) if (!found.indexes.has(index)) refuse(`without ${index} index`);
  for (const key of expected.metaKeys) if (!found.metaKeys.includes(key)) refuse(`without required meta key ${key}`);
}

/** Only an empty file or a store of exactly this version can be opened. */
function assertSupportedStore(db: DatabaseSync, file: string): 'empty' | typeof SCHEMA_VERSION {
  const objects = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE ${SQLITE_USER_OBJECT}`).get() as { n: number };
  if (objects.n === 0) return 'empty';
  const meta = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).get();
  if (meta === undefined) throw new StoreFormatError(`Host store ${file} holds tables but no schema version`, { code: 'host_store_schema_invalid' });
  const version = (db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get() as { value: unknown } | undefined)?.value;
  if (version === SCHEMA_VERSION) {
    assertStructure(db, file);
    return version;
  }
  const action = requiresFreshStore(version)
    ? 'Start fresh creates new stores. Take a snapshot with the previous app first. Your existing data stays in the previous folders after they move aside.'
    : 'Keep the original store and use a matching version of the app.';
  throw new StoreFormatError(
    `Host store ${file} has schema ${String(version)}; this Host reads schema ${SCHEMA_VERSION}. ${action}`,
    { code: 'host_store_schema_unsupported', ...(typeof version === 'number' && Number.isInteger(version) ? { foundVersion: version } : {}) },
  );
}

/** Compatibility precheck result for this Host's own SQLite store (`<hostStorageRoot>/host/store.sqlite`). */
export interface HostStoreCompatibility {
  readonly store: 'host-store';
  readonly path: string;
  readonly verdict: StoreCompatibilityVerdict;
  readonly code?: string;
  readonly reason: string;
}

function statOrUndefined(file: string): Stats | undefined {
  try {
    return statSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The precheck verdict for a store this build refuses, from the error that refused it. */
export function hostStoreRefusal(file: string, error: unknown): HostStoreCompatibility {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof StoreFormatError) {
    const older = error.code === 'host_store_schema_unsupported' && requiresFreshStore(error.foundVersion);
    return {
      store: 'host-store', path: file, verdict: older ? 'new-path-repair' : 'rejected',
      ...(error.code ? { code: error.code } : {}), reason,
    };
  }
  const code = (error as { code?: unknown } | null)?.code;
  return { store: 'host-store', path: file, verdict: 'rejected', ...(typeof code === 'string' ? { code } : {}), reason };
}

/**
 * Read-only compatibility precheck for the Host store. Runs {@link assertSupportedStore} on a private snapshot copy
 * (including any WAL or rollback journal) so the original files are never opened or written by SQLite.
 */
export function inspectHostStore(storePath: string): HostStoreCompatibility {
  const file = path.resolve(storePath);
  const stat = statOrUndefined(file);
  if (stat === undefined) return { store: 'host-store', path: file, verdict: 'absent', reason: 'No store file at this path' };
  if (!stat.isFile()) return { store: 'host-store', path: file, verdict: 'rejected', reason: 'The store path is not a regular file' };
  try {
    return readSqliteSnapshot(file, db => {
      try {
        assertSupportedStore(db, file);
        return { store: 'host-store', path: file, verdict: 'accepted' as const, reason: 'This build opens the store' };
      } catch (error) {
        return hostStoreRefusal(file, error);
      }
    }) ?? { store: 'host-store', path: file, verdict: 'accepted', reason: 'This build opens the store' };
  } catch (error) {
    if ((error instanceof SqliteSnapshotError && error.reason === 'hot-journal')
      || (error as { code?: unknown } | null)?.code === 'ERR_SQLITE_ERROR') {
      return hostStoreRefusal(file, error);
    }
    throw error;
  }
}

type BotRecord = Omit<BotProfile, 'preset' | 'toolsets' | 'skills'> & { preset: string | null; archived: number; toolsets: string; skills: string };

function decodeIds(row: BotRecord, column: 'toolsets' | 'skills'): string[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(row[column]);
  } catch {
    throw new StoreFormatError(`Invalid ${column} JSON for Bot ${row.id}`);
  }
  if (Array.isArray(value) && value.length === 0) return undefined;
  const schema = column === 'toolsets' ? UserBotToolsetsSchema : RequiredSkillsSchema;
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new StoreFormatError(`Invalid ${column} for Bot ${row.id}: ${parsed.error.issues[0]?.message}`);
  return canonicalIds(parsed.data);
}

function canonicalIds(ids: readonly string[] | undefined): string[] | undefined {
  return ids?.length ? [...ids].sort() : undefined;
}

function profileOf(row: BotRecord): BotProfile {
  const { id, name, role, persona, model, preset } = row;
  if (preset === '') throw new StoreFormatError(`Invalid preset for Bot ${row.id}`);
  const toolsets = decodeIds(row, 'toolsets');
  const skills = decodeIds(row, 'skills');
  return { id, name, role, persona, model, ...(preset === null ? {} : { preset }), ...(toolsets ? { toolsets } : {}), ...(skills ? { skills } : {}) };
}

function sameList(left: readonly string[] = [], right: readonly string[] = []): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

interface ResourceRecord { id: string; bot_id: string; kind: BotResource['kind']; name: string; path: string; access: BotResource['access']; added: number }

function resourceOf(row: ResourceRecord): BotResource {
  return { id: row.id, kind: row.kind, name: row.name, path: row.path, access: row.access, added: row.added };
}

interface RoutineGrantRow {
  bot_id: string;
  routine_id: string;
  extension_id: string;
  operation_id: string;
  definition_digest: string;
  binding_digest: string;
  scope_summary: string;
  effect: 'read';
  status: RoutineGrantStatus;
  revision: number;
  updated_at: number;
}

function routineGrantOf(row: RoutineGrantRow): RoutineGrantRecord {
  return {
    botId: row.bot_id,
    routineId: row.routine_id,
    extensionId: row.extension_id,
    operationId: row.operation_id,
    definitionDigest: row.definition_digest,
    bindingDigest: row.binding_digest,
    scopeSummary: row.scope_summary,
    effect: row.effect,
    status: row.status,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

interface ChannelRecord { id: string; name: string; announcement: string; archived: number; created: number }
interface TopicRecord { id: string; group_id: string; title: string; created: number; pinned: number; archived: number; viewed: number; budget: number | null }
interface TopicPostRow {
  seq: number; topic_id: string; action_id: string; author: string; kind: TopicPostKind; text: string; mentions: string; targets: string;
  ref_turn: string | null; at: number; delivered: number;
}
interface TopicBotRecord { topic_id: string; bot_id: string; called_by: string; joined: number }
interface TopicDecisionRow {
  id: string; topic_id: string; bot_id: string; kind: TopicDecisionKind; question: string; answer: string;
  by: TopicDecisionBy; consequence: string | null; at: number;
}

function channelOf(row: ChannelRecord): ChannelRow {
  return { id: row.id, name: row.name, announcement: row.announcement, archived: row.archived === 1, created: row.created };
}

function topicOf(row: TopicRecord): TopicRow {
  return { id: row.id, channelId: row.group_id, title: row.title, created: row.created, pinned: row.pinned === 1, archived: row.archived === 1, viewed: row.viewed, budget: row.budget };
}

function botIds(value: string, what: string): string[] {
  const ids: unknown = JSON.parse(value);
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new StoreFormatError(`Invalid ${what}`);
  return ids as string[];
}

function topicPostOf(row: TopicPostRow): TopicPostRecord {
  return {
    seq: row.seq, topicId: row.topic_id, actionId: row.action_id, author: row.author, kind: row.kind, text: row.text, at: row.at,
    delivered: row.delivered === 1,
    ...(row.ref_turn === null ? {} : { refTurn: row.ref_turn }),
    mentions: botIds(row.mentions, `mentions of topic post ${row.action_id}`), targets: botIds(row.targets, `targets of topic post ${row.action_id}`),
  };
}

function topicBotOf(row: TopicBotRecord): TopicBotRow {
  return { topicId: row.topic_id, botId: row.bot_id, calledBy: row.called_by, joined: row.joined };
}

function topicDecisionOf(row: TopicDecisionRow): TopicDecision {
  return {
    at: row.at,
    botId: row.bot_id,
    kind: row.kind,
    question: row.question,
    answer: row.answer,
    by: row.by,
    ...(row.consequence === null ? {} : { consequence: row.consequence }),
  };
}

interface TurnLogRecord {
  turn_id: string; thread_id: string; bot_id: string; root_id: string; ordinal: number; attempt_id: string | null;
  asked_at: number; ended_at: number; todo_done: number | null; todo_total: number | null;
}

function turnLogOf(row: TurnLogRecord): TurnLogRow {
  return {
    turn: row.turn_id, thread: row.thread_id, bot: row.bot_id, root: row.root_id, ordinal: row.ordinal, attempt: row.attempt_id,
    askedAt: row.asked_at, endedAt: row.ended_at,
    todo: row.todo_done === null || row.todo_total === null ? null : { done: row.todo_done, total: row.todo_total },
  };
}

interface PressRow { action_key: string; bot_id: string; thread_id: string; text: string; turn_id: string | null }
const PRESSES = 'SELECT a.action_key, w.bot_id, w.thread_id, a.text, a.turn_id FROM widget_actions a JOIN widgets w ON w.id = a.widget_id';

function pressOf(row: PressRow): WidgetPress {
  return { key: row.action_key, bot: row.bot_id, thread: row.thread_id, text: row.text, turn: row.turn_id };
}

interface WidgetRow { id: number; bot_id: string; thread_id: string; turn_id: string; at: number; component: string; record: string; actions: string; request: string | null }

function parsed(json: string, what: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    throw new StoreFormatError(`Invalid JSON for ${what}`);
  }
}

/** The envelope of a stored gen-ui record. Its content is gen-ui's: a reader restores it, and that refuses one gen-ui would not admit. */
function itemRecord(json: string, itemId: string, presentation: 'card' | 'report'): HostItemRecord {
  const record = parsed(json, itemId);
  if (!isPlainObject(record) || record.recordVersion !== 1 || record.itemId !== itemId || record.presentation !== presentation
    || !Number.isSafeInteger(record.rev) || (record.rev as number) < 1) {
    throw new StoreFormatError(`Invalid record for ${itemId}`);
  }
  // SAFETY: only `HostSurfaceItem.record()` makes the records that this store writes.
  return record as unknown as HostItemRecord;
}

function widgetOf(row: WidgetRow, acceptedActions: readonly string[] = []): WidgetRecord {
  const id: WidgetItemId = `w${row.id}`;
  const actions = parsed(row.actions, id);
  if (!isPlainObject(actions)) throw new StoreFormatError(`Invalid actions for widget ${row.id}`);
  const request = row.request === null ? null : parsed(row.request, id);
  if (request !== null && !isPlainObject(request)) throw new StoreFormatError(`Invalid request for widget ${row.id}`);
  return {
    id, at: row.at, threadId: row.thread_id, turnId: row.turn_id, component: row.component,
    // SAFETY: only the widget translator makes the action tables that this store writes.
    record: itemRecord(row.record, id, 'card'), actions: actions as WidgetActionTable, acceptedActions,
    // SAFETY: only `render_widget`'s validated `snapshotRef` is written here.
    request: request as SnapshotRef | null,
  };
}

interface ReportRow { id: number; bot_id: string; thread_id: string; turn_id: string; at: number; spec: string; record: string; requests: string }
/** The bot, the thread, and when the owner cleared it the last time. */
const VISIBLE_REPORT = 'bot_id = ? AND thread_id = ? AND at >= ?';
/** For a thread that was never cleared. */
const NEVER = 0;

function reportOf(row: ReportRow): ReportRecord {
  const id: ReportItemId = `r${row.id}`;
  const spec = reportLayoutSpec.safeParse(parsed(row.spec, id));
  if (!spec.success) throw new StoreFormatError(`Invalid spec for report ${row.id}`);
  const requests = parsed(row.requests, id);
  if (!isPlainObject(requests)) throw new StoreFormatError(`Invalid requests for report ${row.id}`);
  return {
    id, botId: row.bot_id, threadId: row.thread_id, turnId: row.turn_id, at: row.at, spec: spec.data,
    // SAFETY: only an admitted report's `requests` is written here.
    record: itemRecord(row.record, id, 'report'), requests: requests as Record<string, JsonValue>,
  };
}

/** The row id of a well-formed `r<n>` key, or undefined. */
function reportRowId(key: string): number | undefined {
  const id = Number(key.slice(1));
  return key.startsWith('r') && Number.isSafeInteger(id) && `r${id}` === key ? id : undefined;
}

interface PageRow { id: number; bot_id: string; thread_id: string; turn_id: string; at: number; title: string; current_version: number }
interface PageVersionRow { page_id: number; version: number; bytes: number; note: string | null; created_at: number }

function pageVersionOf(row: PageVersionRow): PageVersionSummary {
  return {
    version: row.version,
    bytes: row.bytes,
    ...(row.note === null ? {} : { note: row.note }),
    createdAt: row.created_at,
  };
}

function pageOf(row: PageRow, versions: readonly PageVersionSummary[]): PageRecord {
  return {
    id: `g${row.id}`,
    pageId: row.id,
    botId: row.bot_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    at: row.at,
    title: row.title,
    version: row.current_version,
    versions,
  };
}

/** A refusal that only Host state decides, in the shape of the validator's refusals. */
export function refuseCall<E extends string>(error: E, keyword: string, pointer: string, message: string): { ok: false; failure: ToolFailure<E> } {
  return { ok: false, failure: { error, reason: keyword, issues: [{ pointer, keyword, message }], truncated: false } };
}

export const widgetTaskInactive = () => refuseCall('WIDGET_TASK_INACTIVE', 'task-inactive', '', 'This task can no longer use the widget toolset');
export const reportNotFound = () => refuseCall('REPORT_NOT_FOUND', 'report-not-found', '/reportId',
  'No visible report has this id; call read_report without reportId to list visible reports in this thread');

/**
 * The own SQLite file of the app: what it knows beside the rows of the Host. Every write is one transaction. It takes
 * and gives plain strings as ids of Bots, threads and turns.
 *
 * What a tool of a running turn writes needs a {@link Caller}. The store trusts it: ask `TaskCallers` right before.
 */
export class HostStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private constructor(db: DatabaseSync, now: () => number) {
    this.db = db;
    this.now = now;
  }

  /** Opens the store, creating the schema in an empty file. Any incompatible or older store is refused before a writable open. */
  static open(file: string, now: () => number = Date.now): HostStore {
    const dbPath = sqliteOpenPath(file);
    if (file !== ':memory:' && statSync(dbPath, { throwIfNoEntry: false })) {
      // Inspect a private snapshot copy (including any WAL) so refused stores never get `-wal`/`-shm` or mutations.
      readSqliteSnapshot(dbPath, reader => {
        assertSupportedStore(reader, file);
      });
    }
    const db = new DatabaseSync(dbPath);
    const store = new HostStore(db, now);
    try {
      // Recheck in case the existing file changed between the two opens.
      const version = assertSupportedStore(db, file);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      if (version === 'empty') {
        store.transaction(() => db.exec(SCHEMA));
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }
      return store;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  inboundMcpEnabled(): boolean {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'inbound_mcp_enabled'").get();
    return row?.value === 1;
  }

  setInboundMcpEnabled(enabled: boolean): void {
    this.db.prepare("UPDATE meta SET value = ? WHERE key = 'inbound_mcp_enabled'").run(Number(enabled));
  }

  mobileRemoteEnabled(): boolean {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'mobile_remote_enabled'").get();
    return row?.value === 1;
  }

  setMobileRemoteEnabled(enabled: boolean): void {
    this.db.prepare("UPDATE meta SET value = ? WHERE key = 'mobile_remote_enabled'")
      .run(Number(enabled));
  }

  remotePhones(): StoredRemotePhone[] {
    return this.db.prepare(`SELECT phone_id AS phoneId, sign_pub_hex AS signPubHex, label, trust_mode AS trustMode,
      paired_at AS pairedAt, last_seen_at AS lastSeenAt FROM remote_phones ORDER BY paired_at DESC, phone_id`)
      .all() as unknown as StoredRemotePhone[];
  }

  remotePhone(phoneId: string): StoredRemotePhone | undefined {
    return this.db.prepare(`SELECT phone_id AS phoneId, sign_pub_hex AS signPubHex, label, trust_mode AS trustMode,
      paired_at AS pairedAt, last_seen_at AS lastSeenAt FROM remote_phones WHERE phone_id = ?`)
      .get(phoneId) as unknown as StoredRemotePhone | undefined;
  }

  registerRemotePhone(phone: Omit<StoredRemotePhone, 'lastSeenAt'>): StoredRemotePhone {
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO remote_phones (phone_id, sign_pub_hex, label, trust_mode, paired_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, NULL)
        ON CONFLICT (phone_id) DO UPDATE SET sign_pub_hex = excluded.sign_pub_hex, label = excluded.label,
          trust_mode = excluded.trust_mode, paired_at = excluded.paired_at`)
        .run(phone.phoneId, phone.signPubHex, phone.label, phone.trustMode, phone.pairedAt);
      return this.remotePhone(phone.phoneId)!;
    });
  }

  touchRemotePhoneSeen(phoneId: string, seenAt = this.now()): void {
    this.db.prepare(`UPDATE remote_phones SET last_seen_at = max(coalesce(last_seen_at, 0), ?) WHERE phone_id = ?`)
      .run(seenAt, phoneId);
  }

  deleteRemotePhone(phoneId: string): boolean {
    return this.db.prepare(`DELETE FROM remote_phones WHERE phone_id = ?`).run(phoneId).changes !== 0;
  }

  pruneRevokedRemotePhones(phoneIds: readonly string[]): number {
    if (phoneIds.length === 0) return 0;
    return this.transaction(() => {
      const del = this.db.prepare(`DELETE FROM remote_phones WHERE phone_id = ?`);
      let removed = 0;
      for (const phoneId of phoneIds) {
        removed += Number(del.run(phoneId).changes);
      }
      return removed;
    });
  }

  addInboundMcpKey(key: StoredInboundMcpKey): void {
    this.db.prepare(`INSERT INTO inbound_mcp_keys (key_id, name, salt, digest, scopes_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(key.keyId, key.name, key.salt, key.digest, JSON.stringify(key.scopes), key.createdAt);
  }

  inboundMcpKey(keyId: string): StoredInboundMcpKey | undefined {
    const row = this.db.prepare(`SELECT key_id AS keyId, name, salt, digest, scopes_json AS scopesJson, created_at AS createdAt,
      last_used_at AS lastUsedAt, revoked_at AS revokedAt FROM inbound_mcp_keys WHERE key_id = ?`).get(keyId) as
      (Omit<StoredInboundMcpKey, 'scopes'> & { scopesJson: string }) | undefined;
    if (row === undefined) return undefined;
    const { scopesJson, ...key } = row;
    return { ...key, scopes: JSON.parse(scopesJson) };
  }

  inboundMcpKeys(): InboundMcpKeyView[] {
    const rows = this.db.prepare(`SELECT key_id AS keyId, name, scopes_json AS scopesJson, created_at AS createdAt,
      last_used_at AS lastUsedAt, revoked_at AS revokedAt FROM inbound_mcp_keys ORDER BY created_at DESC, key_id`).all() as
      (Omit<InboundMcpKeyView, 'scopes'> & { scopesJson: string })[];
    return rows.map(({ scopesJson, ...key }) => ({ ...key, scopes: JSON.parse(scopesJson) }));
  }

  revokeInboundMcpKey(keyId: string): boolean {
    return this.db.prepare(`UPDATE inbound_mcp_keys SET revoked_at = coalesce(revoked_at, ?) WHERE key_id = ?`)
      .run(this.now(), keyId).changes !== 0;
  }

  recordInboundMcpCall(call: Omit<InboundMcpCallLogEntry, 'id'>): void {
    this.transaction(() => {
      this.db.prepare(`INSERT INTO inbound_mcp_calls
        (at, key_id, key_name, transport, method, tool_name, scope, outcome, http_status, duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(call.at, call.keyId, call.keyName, call.transport, call.method,
          call.toolName, call.scope, call.outcome, call.httpStatus, call.durationMs);
      this.db.prepare(`DELETE FROM inbound_mcp_calls WHERE id <= (
        SELECT id FROM inbound_mcp_calls ORDER BY id DESC LIMIT 1 OFFSET 500)`).run();
      if (call.keyId !== null) {
        this.db.prepare('UPDATE inbound_mcp_keys SET last_used_at = max(coalesce(last_used_at, 0), ?) WHERE key_id = ?')
          .run(call.at, call.keyId);
      }
    });
  }

  inboundMcpCallCount(): number {
    return this.db.prepare('SELECT count(*) AS count FROM inbound_mcp_calls').get()!.count as number;
  }

  inboundMcpCalls({ limit = 50, beforeId, keyId }: McpCallLogParams): InboundMcpCallLogEntry[] {
    return this.db.prepare(`SELECT id, at, key_id AS keyId, key_name AS keyName, transport, method,
      tool_name AS toolName, scope, outcome, http_status AS httpStatus, duration_ms AS durationMs
      FROM inbound_mcp_calls WHERE (? IS NULL OR id < ?) AND (? IS NULL OR key_id = ?)
      ORDER BY id DESC LIMIT ?`).all(beforeId ?? null, beforeId ?? null, keyId ?? null, keyId ?? null, limit) as unknown as InboundMcpCallLogEntry[];
  }

  /** Every Bot, archived ones included, for the UI. */
  bots(): BotRow[] {
    const rows = this.db.prepare(`SELECT * FROM bots ORDER BY created, id`).all() as BotRecord[];
    return rows.map(row => ({ ...profileOf(row), archived: row.archived === 1 }));
  }

  bot(id: string): BotRow | undefined {
    const row = this.db.prepare(`SELECT * FROM bots WHERE id = ?`).get(id) as BotRecord | undefined;
    return row && { ...profileOf(row), archived: row.archived === 1 };
  }

  /**
   * Makes or edits a Bot. It says whether something changed. An omitted preset, tool list or skill list stays as it is,
   * and an empty list clears it. Only `Roster.save` calls this, because the Host has to learn it too.
   *
   * @throws {StoreConflictError} for an archived Bot.
   */
  saveBot(profile: BotProfile): boolean {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM bots WHERE id = ?`).get(profile.id) as BotRecord | undefined;
      if (row?.archived === 1) throw new StoreConflictError(`Bot ${profile.id} is archived`);
      const prior = row && profileOf(row);
      const { id, name, role, persona, model } = profile;
      if (profile.preset === '') throw new Error('Bot preset must be a non-empty string');
      const toolsets = canonicalIds(profile.toolsets ?? prior?.toolsets);
      const skills = canonicalIds(profile.skills ?? prior?.skills);
      const preset = profile.preset ?? prior?.preset;
      if (prior && prior.name === name && prior.role === role && prior.persona === persona && prior.model === model
        && prior.preset === preset && sameList(prior.toolsets, toolsets) && sameList(prior.skills, skills)) return false;
      this.db.prepare(`INSERT INTO bots (id, name, role, persona, model, preset, created, toolsets, skills) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, role = excluded.role, persona = excluded.persona, model = excluded.model,
          preset = excluded.preset, toolsets = excluded.toolsets, skills = excluded.skills`)
        .run(id, name, role, persona, model, preset ?? null, this.now(), JSON.stringify(toolsets ?? []), JSON.stringify(skills ?? []));
      return true;
    });
  }

  /**
   * Gives each Bot a new default toolset once, and takes away one that is gone. The marks in `meta` say what was done:
   * 1 given, 0 gone, 2 the owner can choose it. It returns the Bots that changed, for `Roster.changed`.
   */
  syncDefaultToolsets(defaults: readonly string[], selectable: readonly string[]): string[] {
    return this.transaction(() => {
      const prefix = 'default_toolset:';
      const optIn = 2;
      const markers = this.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?').all(prefix + '*') as { key: string; value: number }[];
      const known = new Map(markers.map(({ key, value }) => [key.slice(prefix.length), value]));
      const added = new Set(defaults.filter(id => !known.has(id) || known.get(id) === optIn));
      const removed = new Set<string>();
      const available = new Set(selectable);
      const mark = this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
      for (const id of added) mark.run(prefix + id, 1);
      for (const id of available) {
        if (!known.has(id) && !added.has(id)) mark.run(prefix + id, optIn);
      }
      for (const [id, state] of known) {
        const enabled = available.has(id);
        if (enabled === (state !== 0)) continue;
        mark.run(prefix + id, enabled ? 1 : 0);
        if (!enabled) removed.add(id);
      }
      if (!added.size && !removed.size) return [];
      const bots = this.db.prepare('SELECT * FROM bots WHERE archived = 0').all() as BotRecord[];
      const update = this.db.prepare('UPDATE bots SET toolsets = ? WHERE id = ?');
      const changed: string[] = [];
      for (const bot of bots) {
        const current = decodeIds(bot, 'toolsets') ?? [];
        const next = current.filter(id => !removed.has(id));
        for (const id of added) {
          if (next.length === USER_BOT_TOOLSETS_MAX) break;
          if (!next.includes(id)) next.push(id);
        }
        if (sameList(current, next)) continue;
        update.run(JSON.stringify(next.sort()), bot.id);
        changed.push(bot.id);
      }
      return changed;
    });
  }

  /** Gives each Bot the entries of a new plugin once. It returns the Bots that changed, for `Roster.changed`. */
  seedPluginDefaults(
    entries: { readonly skillIds: readonly string[]; readonly toolsetIds: readonly string[] },
    canTake: (kind: 'skills' | 'toolsets', bot: BotProfile, id: string, current: readonly string[]) => boolean,
  ): string[] {
    const skills = [...new Set(entries.skillIds)];
    const toolsets = [...new Set(entries.toolsetIds)];
    if (skills.length === 0 && toolsets.length === 0) return [];
    return this.transaction(() => {
      const has = this.db.prepare('SELECT 1 FROM meta WHERE key = ?');
      const mark = this.db.prepare('INSERT INTO meta (key, value) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET value = 1');
      const pick = (kind: 'skills' | 'toolsets', ids: readonly string[]) => ids.filter(id => {
        const key = `plugin_default_${kind}:${id}`;
        if (has.get(key) !== undefined) return false;
        mark.run(key);
        return true;
      });
      const addSkills = pick('skills', skills);
      const addToolsets = pick('toolsets', toolsets);
      if (addSkills.length === 0 && addToolsets.length === 0) return [];
      const update = this.db.prepare('UPDATE bots SET toolsets = ?, skills = ? WHERE id = ?');
      const changed: string[] = [];
      for (const row of this.db.prepare('SELECT * FROM bots WHERE archived = 0 ORDER BY created, id').all() as BotRecord[]) {
        const profile = profileOf(row);
        const curT = decodeIds(row, 'toolsets') ?? [], curS = decodeIds(row, 'skills') ?? [];
        const nextT = [...curT], nextS = [...curS];
        for (const id of addToolsets) if (canTake('toolsets', profile, id, nextT)) nextT.push(id);
        for (const id of addSkills) if (canTake('skills', profile, id, nextS)) nextS.push(id);
        if (sameList(curT, nextT) && sameList(curS, nextS)) continue;
        update.run(JSON.stringify(nextT.sort()), JSON.stringify(nextS.sort()), row.id);
        changed.push(row.id);
      }
      return changed;
    });
  }

  /** Takes the entries of a removed plugin from each Bot. It returns the Bots that changed, for `Roster.changed`. */
  detachBotEntries(skillIds: readonly string[], toolsetIds: readonly string[]): string[] {
    const droppedS = new Set(skillIds), droppedT = new Set(toolsetIds);
    if (droppedS.size === 0 && droppedT.size === 0) return [];
    return this.transaction(() => {
      const del = this.db.prepare('DELETE FROM meta WHERE key = ?');
      for (const id of droppedS) del.run(`plugin_default_skills:${id}`);
      for (const id of droppedT) del.run(`plugin_default_toolsets:${id}`);
      const update = this.db.prepare('UPDATE bots SET toolsets = ?, skills = ? WHERE id = ?');
      const changed: string[] = [];
      for (const bot of this.db.prepare('SELECT * FROM bots WHERE archived = 0').all() as BotRecord[]) {
        const curT = decodeIds(bot, 'toolsets') ?? [], curS = decodeIds(bot, 'skills') ?? [];
        const nextT = curT.filter(id => !droppedT.has(id)), nextS = curS.filter(id => !droppedS.has(id));
        if (sameList(curT, nextT) && sameList(curS, nextS)) continue;
        update.run(JSON.stringify(nextT), JSON.stringify(nextS), bot.id);
        changed.push(bot.id);
      }
      return changed;
    });
  }

  /** Archives a Bot for good. It says whether something changed. Only `Roster.archive` calls this. */
  archiveBot(id: string): boolean {
    const row = this.db.prepare(`SELECT archived FROM bots WHERE id = ?`).get(id) as { archived: number } | undefined;
    if (!row) throw new StoreConflictError(`Unknown Bot ${id}`);
    if (row.archived === 1) return false;
    this.db.prepare(`UPDATE bots SET archived = 1 WHERE id = ?`).run(id);
    return true;
  }

  private requireBot(botId: string): void {
    const row = this.db.prepare(`SELECT archived FROM bots WHERE id = ?`).get(botId) as { archived: number } | undefined;
    if (!row) throw new StoreConflictError(`Unknown Bot ${botId}`);
    if (row.archived === 1) throw new StoreConflictError(`Bot ${botId} is archived`);
  }

  /**
   * Keeps a press on a button of a widget. The caller then sends `text` as a message of the owner to `thread` with the
   * request key `key`, and calls {@link bindWidgetAction}. The same press again gives the first one, with its turn.
   *
   * @throws {WidgetActionInputError} for an unknown widget, and for values that the button does not take.
   * @throws {StoreConflictError} when the button was already pressed with another key.
   */
  recordWidgetAction({ botId, widgetId, action, actionKey, values }: WidgetActionSubmission): WidgetPress {
    const id = Number(widgetId.slice(1));
    if (!Number.isSafeInteger(id) || `w${id}` !== widgetId) throw new WidgetActionInputError('Unknown widget for this Bot');
    return this.transaction(() => {
      // A press without a turn is sent again by the next start, where nobody can ask for the phone any more.
      assertPhoneCommitAuthorized();
      const row = this.db.prepare(`SELECT * FROM widgets WHERE id = ? AND bot_id = ?`).get(id, botId) as WidgetRow | undefined;
      if (!row) throw new WidgetActionInputError('Unknown widget for this Bot');
      // SQLite TEXT replaces lone surrogates, so encode the action ID before binding it.
      const storedAction = JSON.stringify(action);
      const prior = this.db.prepare(`${PRESSES} WHERE a.widget_id = ? AND a.action = ?`).get(id, storedAction) as PressRow | undefined;
      if (prior) {
        if (prior.action_key !== actionKey) throw new StoreConflictError('Widget action was committed with another action key');
        return pressOf(prior);
      }
      const { record, actions } = widgetOf(row);
      const checked = checkWidgetAction(record, actions, action, values);
      if (!checked.ok) throw new WidgetActionInputError(checked.message);
      this.requireBot(botId);
      if (this.db.prepare(`SELECT 1 FROM widget_actions WHERE action_key = ?`).get(actionKey)) {
        throw new StoreConflictError(`Action ${actionKey} was already committed`);
      }
      this.db.prepare(`INSERT INTO widget_actions (widget_id, action, action_key, text, at) VALUES (?, ?, ?, ?, ?)`)
        .run(id, storedAction, actionKey, checked.text, this.now());
      return { key: actionKey, bot: botId, thread: row.thread_id, text: checked.text, turn: null };
    });
  }

  /** The Host took the message of the press, and this turn answers it. */
  bindWidgetAction(key: string, turn: string): void {
    this.db.prepare(`UPDATE widget_actions SET turn_id = ? WHERE action_key = ?`).run(turn, key);
  }

  /** The Host refused the message of the press, for example because the thread is closed. The owner can press the button again. */
  forgetWidgetAction(key: string): void {
    this.db.prepare(`DELETE FROM widget_actions WHERE action_key = ? AND turn_id IS NULL`).run(key);
  }

  /** Presses whose message the Host has perhaps not got, the oldest first. The start sends each again with the same key. */
  pendingWidgetActions(): WidgetPress[] {
    return (this.db.prepare(`${PRESSES} WHERE a.turn_id IS NULL ORDER BY a.at, a.rowid`).all() as unknown as PressRow[]).map(pressOf);
  }

  /** Writes a turn that ended. Writing it again replaces it. */
  recordTurn({ turn, thread, bot, root, ordinal, attempt, askedAt, endedAt, todo }: TurnLogRow): void {
    this.db.prepare(`INSERT INTO turn_log (turn_id, thread_id, bot_id, root_id, ordinal, attempt_id, asked_at, ended_at, todo_done, todo_total)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (turn_id) DO UPDATE SET attempt_id = excluded.attempt_id, asked_at = excluded.asked_at, ended_at = excluded.ended_at,
        todo_done = excluded.todo_done, todo_total = excluded.todo_total`)
      .run(turn, thread, bot, root, ordinal, attempt, askedAt, endedAt, todo?.done ?? null, todo?.total ?? null);
  }

  /** The turns of a thread that ended, after this position and in the order of their positions. 0 gives all. */
  loggedTurns(thread: string, afterOrdinal: number): TurnLogRow[] {
    return (this.db.prepare(`SELECT * FROM turn_log WHERE thread_id = ? AND ordinal > ? ORDER BY ordinal`).all(thread, afterOrdinal) as unknown as TurnLogRecord[])
      .map(turnLogOf);
  }

  /**
   * The first position of a thread that the log does not have. Later ones can be there: the owner can stop a turn that
   * waits, and his own messages go first.
   */
  firstUnlogged(thread: string): number {
    const row = this.db.prepare(`SELECT MIN(place) AS place FROM (SELECT 1 AS place UNION ALL SELECT ordinal + 1 FROM turn_log WHERE thread_id = $thread)
      WHERE place NOT IN (SELECT ordinal FROM turn_log WHERE thread_id = $thread)`).get({ thread }) as { place: number };
    return row.place;
  }

  loggedTurn(turn: string): TurnLogRow | undefined {
    const row = this.db.prepare(`SELECT * FROM turn_log WHERE turn_id = ?`).get(turn) as TurnLogRecord | undefined;
    return row && turnLogOf(row);
  }

  /** The turn that ended with this attempt. For one that still runs, ask `TaskCallers`. */
  ownerOfAttempt(attempt: string): TurnLogRow | undefined {
    const row = this.db.prepare(`SELECT * FROM turn_log WHERE attempt_id = ?`).get(attempt) as TurnLogRecord | undefined;
    return row && turnLogOf(row);
  }

  /** The work to which the ended turns of these threads belong. `TopicSpend` counts it. */
  loggedRoots(threads: readonly string[]): string[] {
    return (this.db.prepare(`SELECT DISTINCT root_id FROM turn_log WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY root_id`)
      .all(JSON.stringify(threads)) as { root_id: string }[]).map(row => row.root_id);
  }

  /**
   * Writes one `render_widget` call: a new widget, or the next rev of the one that `replaces` names. `admit` runs
   * gen-ui's create or edit for the widget's id and current record, inside this transaction; a refusal writes nothing.
   */
  writeWidget(caller: Caller, target: { readonly component: string; readonly replaces?: WidgetItemId | undefined },
    admit: (id: WidgetItemId, current: HostItemRecord | undefined) => WidgetOutcome<AdmittedWidget>): WidgetOutcome<RenderWidgetResult> {
    return this.transaction(() => target.replaces === undefined
      ? this.addWidget(target.component, caller, admit)
      : this.replaceWidget(target.component, caller, Number(target.replaces.slice(1)), admit));
  }

  private addWidget(component: string, { bot, thread, turn }: Caller,
    admit: (id: WidgetItemId, current: undefined) => WidgetOutcome<AdmittedWidget>): WidgetOutcome<RenderWidgetResult> {
    const { n } = this.db.prepare(`SELECT count(*) AS n FROM widgets WHERE turn_id = ?`).get(turn) as { n: number };
    if (n >= WIDGET_LIMITS.widgetsPerTurn) {
      return refuseCall('WIDGET_TURN_LIMIT', 'widgets-per-turn', '', `This turn already has ${WIDGET_LIMITS.widgetsPerTurn} widgets`);
    }
    const { value } = this.db.prepare(`SELECT value FROM meta WHERE key = 'widget_seq'`).get() as { value: number };
    const id = value + 1;
    const admitted = admit(`w${id}`, undefined);
    if (!admitted.ok) return admitted;
    this.db.prepare(`UPDATE meta SET value = ? WHERE key = 'widget_seq'`).run(id);
    const { record, actions, request } = admitted.value;
    this.db.prepare(`INSERT INTO widgets (id, bot_id, thread_id, turn_id, at, component, record, actions, request) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, bot, thread, turn, this.now(), component,
        JSON.stringify(record), JSON.stringify(actions), request === null ? null : JSON.stringify(request));
    return { ok: true, value: { id: `w${id}`, rev: admitted.value.record.rev } };
  }

  /** A turn replaces only a widget of its own thread that no clear has folded. */
  private replaceWidget(component: string, { bot, thread, clearedAt }: Caller, id: number,
    admit: (id: WidgetItemId, current: HostItemRecord) => WidgetOutcome<AdmittedWidget>): WidgetOutcome<RenderWidgetResult> {
    const row = this.db.prepare(`SELECT * FROM widgets WHERE id = ? AND bot_id = ? AND thread_id = ?`).get(id, bot, thread) as WidgetRow | undefined;
    if (!row || row.at < (clearedAt ?? NEVER)) {
      return refuseCall('WIDGET_NOT_FOUND', 'not-found', '/replaces', 'No widget that this Bot can replace has this id');
    }
    const current = widgetOf(row);
    if (current.component !== component) {
      return refuseCall('WIDGET_INVALID', 'component-mismatch', '/component', `The replaced widget is a ${current.component}`);
    }
    const admitted = admit(current.id, current.record);
    if (!admitted.ok) return admitted;
    const { record, actions, request } = admitted.value;
    this.db.prepare(`UPDATE widgets SET record = ?, actions = ?, request = ? WHERE id = ?`)
      .run(JSON.stringify(record), JSON.stringify(actions), request === null ? null : JSON.stringify(request), id);
    return { ok: true, value: { id: current.id, rev: admitted.value.record.rev } };
  }

  /** The Bot's widgets in the order of their numeric ids. */
  widgets(botId: string): WidgetRecord[] {
    const rows = this.db.prepare(`SELECT w.*, (
      SELECT json_group_array(a.action ORDER BY a.at, a.rowid) FROM widget_actions a WHERE a.widget_id = w.id AND a.turn_id IS NOT NULL
    ) AS accepted_actions FROM widgets w WHERE w.bot_id = ? ORDER BY w.id`).all(botId) as unknown as (WidgetRow & { accepted_actions: string })[];
    return rows.map(row => widgetOf(row, (JSON.parse(row.accepted_actions) as string[]).map(action => JSON.parse(action) as string)));
  }

  /**
   * A widget as a block of a report may cite it. `clearedAt` is that of the {@link Caller}, and `null` for a thread that
   * was never cleared. Undefined when the Bot has no widget with this id.
   */
  widgetSource(botId: string, widgetId: string, clearedAt: number | null): WidgetSource | undefined {
    const id = Number(widgetId.slice(1));
    if (!widgetId.startsWith('w') || !Number.isSafeInteger(id) || `w${id}` !== widgetId) return undefined;
    const row = this.db.prepare(`SELECT * FROM widgets WHERE id = ? AND bot_id = ?`).get(id, botId) as WidgetRow | undefined;
    if (!row) return undefined;
    const { turnId, component, record, request } = widgetOf(row);
    return { turnId, folded: row.at < (clearedAt ?? NEVER), component, record, request };
  }

  /**
   * Writes one accepted `compose_report` call: the quota of the turn, the id of the report, then `admit`, gen-ui's create
   * under that id, which may still refuse. A refusal writes nothing and uses no id.
   */
  writeReport({ bot, thread, turn }: Caller, admit: (id: ReportItemId) => ReportToolOutcome<AdmittedReport>): ReportToolOutcome<ReportWriteResult> {
    return this.transaction(() => {
      const { n } = this.db.prepare(`SELECT count(*) AS n FROM reports WHERE turn_id = ?`).get(turn) as { n: number };
      if (n >= WIDGET_LIMITS.reportsPerTurn) {
        return refuseCall('REPORT_TURN_LIMIT', 'reports-per-turn', '', `This turn already has ${WIDGET_LIMITS.reportsPerTurn} report`);
      }
      const { value } = this.db.prepare(`SELECT value FROM meta WHERE key = 'report_seq'`).get() as { value: number };
      const id: ReportItemId = `r${value + 1}`;
      const admitted = admit(id);
      if (!admitted.ok) return admitted;
      const { spec, record, requests } = admitted.value;
      if (record.itemId !== id) throw new Error(`An admitted report must carry its id ${id}`);
      this.db.prepare(`UPDATE meta SET value = ? WHERE key = 'report_seq'`).run(value + 1);
      this.db.prepare(`INSERT INTO reports (id, bot_id, thread_id, turn_id, at, spec, record, requests) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(value + 1, bot, thread, turn, this.now(), JSON.stringify(spec), JSON.stringify(record), JSON.stringify(requests));
      return { ok: true, value: { id, rev: record.rev } };
    });
  }

  /** One report of a Bot, or undefined when the Bot has no report under this key. */
  report(botId: string, key: string): ReportRecord | undefined {
    const id = reportRowId(key);
    if (id === undefined) return undefined;
    const row = this.db.prepare(`SELECT * FROM reports WHERE id = ? AND bot_id = ?`).get(id, botId) as ReportRow | undefined;
    return row && reportOf(row);
  }

  /** A tool reaches only the reports of its own thread that no clear has folded. */
  visibleReport({ bot, thread, clearedAt }: Pick<Caller, 'bot' | 'thread' | 'clearedAt'>, key: string): ReportRecord | undefined {
    const id = reportRowId(key);
    if (id === undefined) return undefined;
    const row = this.db.prepare(`SELECT * FROM reports WHERE ${VISIBLE_REPORT} AND id = ?`)
      .get(bot, thread, clearedAt ?? NEVER, id) as ReportRow | undefined;
    return row && reportOf(row);
  }

  /** As {@link visibleReport}, the newest first. */
  visibleReports({ bot, thread, clearedAt }: Pick<Caller, 'bot' | 'thread' | 'clearedAt'>, limit = 20): { reports: ReportRecord[]; truncated: boolean } {
    const rows = this.db.prepare(`SELECT * FROM reports WHERE ${VISIBLE_REPORT} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(bot, thread, clearedAt ?? NEVER, limit + 1) as unknown as ReportRow[];
    return { reports: rows.slice(0, limit).map(reportOf), truncated: rows.length > limit };
  }

  /** Checks visibility and the per-Turn patch quota, then admits and charges an accepted patch in one transaction. */
  patchReport(caller: Caller, key: string, admit: (stored: ReportRecord) => ReportToolOutcome<AdmittedReport>): ReportToolOutcome<ReportWriteResult> {
    return this.transaction(() => {
      const record = this.visibleReport(caller, key);
      if (!record) return reportNotFound();
      const count = this.db.prepare(`SELECT patches FROM report_turn_patches WHERE turn_id = ?`).get(caller.turn) as { patches: number } | undefined;
      if ((count?.patches ?? 0) >= WIDGET_LIMITS.reportPatchesPerTurn) {
        return refuseCall('REPORT_TURN_LIMIT', 'report-patches-per-turn', '', 'This turn has reached its report patch limit');
      }
      const admitted = admit(record);
      if (!admitted.ok) return admitted;
      const rev = this.replaceReport(record, admitted.value);
      this.db.prepare(`INSERT INTO report_turn_patches (turn_id, patches) VALUES (?, 1)
        ON CONFLICT(turn_id) DO UPDATE SET patches = patches + 1`).run(caller.turn);
      return { ok: true, value: { id: record.id, rev } };
    });
  }

  /** The Bot's reports in the order of their numeric ids. */
  reports(botId: string): ReportRecord[] {
    return (this.db.prepare(`SELECT * FROM reports WHERE bot_id = ? ORDER BY id`).all(botId) as unknown as ReportRow[]).map(reportOf);
  }

  /** The count limits one more page write would break: `page` when it adds a version, none when it creates a page. */
  private pageCountRefusal({ bot, turn }: Pick<Caller, 'bot' | 'turn'>, page?: PageRecord): { readonly ok: false; readonly failure: PageFailure } | undefined {
    const { n: turnWrites } = this.db.prepare(`SELECT count(*) AS n FROM page_versions WHERE turn_id = ?`).get(turn) as { n: number };
    if (turnWrites >= PAGE_LIMITS.writesPerTurn) {
      return refusePage('PAGE_TURN_LIMIT', 'writes-per-turn', '', `This turn already reached the limit of ${PAGE_LIMITS.writesPerTurn} page writes`);
    }
    if (page !== undefined) {
      return page.version < PAGE_LIMITS.versionsPerPage ? undefined
        : refusePage('PAGE_VERSION_LIMIT', 'versions-per-page', '/pageId', `Page ${page.pageId} has reached the limit of ${PAGE_LIMITS.versionsPerPage} versions; create a new page instead`);
    }
    const { n: botPages } = this.db.prepare(`SELECT count(*) AS n FROM pages WHERE bot_id = ?`).get(bot) as { n: number };
    return botPages < PAGE_LIMITS.pagesPerBot ? undefined
      : refusePage('PAGE_COUNT_LIMIT', 'pages-per-bot', '', `This Bot already has the maximum of ${PAGE_LIMITS.pagesPerBot} pages`);
  }

  private pageStorageRefusal(botId: string, bytes: number): { readonly ok: false; readonly failure: PageFailure } | undefined {
    const { total } = this.db.prepare(`SELECT COALESCE(SUM(v.bytes), 0) AS total FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.bot_id = ?`)
      .get(botId) as { total: number };
    return total + bytes <= PAGE_LIMITS.botTotalBytes ? undefined
      : refusePage('PAGE_STORAGE_LIMIT', 'bot-total-bytes', '', `This page would exceed the ${PAGE_LIMITS.botTotalBytes}-byte per-Bot page storage limit`);
  }

  /** Why {@link createPage}, or {@link updatePage} of `page`, would refuse `bytes` now. Writes nothing. */
  pageWriteRefusal(caller: Pick<Caller, 'bot' | 'turn'>, bytes: number, page?: PageRecord) {
    return this.pageCountRefusal(caller, page) ?? this.pageStorageRefusal(caller.bot, bytes);
  }

  /**
   * Creates one web page artifact: checks the limits of the turn and of the Bot in one transaction, allocates `pageId`,
   * writes `v1.html` once, and commits metadata only.
   */
  createPage(
    caller: Caller,
    input: { readonly title: string; readonly bytes: number },
    writeVersion: (botId: string, pageId: number) => () => void,
  ): PageOutcome<PageWriteResult> {
    return this.transaction(() => {
      const refusal = this.pageWriteRefusal(caller, input.bytes);
      if (refusal) return refusal;
      const { value } = this.db.prepare(`SELECT value FROM meta WHERE key = 'page_seq'`).get() as { value: number };
      const pageId = value + 1;
      const rollback = writeVersion(caller.bot, pageId);
      try {
        this.db.prepare(`UPDATE meta SET value = ? WHERE key = 'page_seq'`).run(pageId);
        this.db.prepare(`INSERT INTO pages (id, bot_id, thread_id, turn_id, at, title, current_version) VALUES (?, ?, ?, ?, ?, ?, 1)`)
          .run(pageId, caller.bot, caller.thread, caller.turn, this.now(), input.title);
        this.db.prepare(`INSERT INTO page_versions (page_id, version, turn_id, bytes, note, created_at) VALUES (?, 1, ?, ?, NULL, ?)`)
          .run(pageId, caller.turn, input.bytes, this.now());
        return { ok: true, value: { pageId, version: 1 } };
      } catch (error) {
        rollback();
        throw error;
      }
    });
  }

  /**
   * Appends one immutable version to a page of the calling Bot. Refuses stale `baseVersion`,
   * per-Turn write cap, per-page version cap, and per-Bot storage cap without writing files or rows.
   */
  updatePage(
    caller: Caller,
    input: { readonly pageId: number; readonly baseVersion: number; readonly note?: string },
    prepare: (page: PageRecord) => PageOutcome<{ readonly bytes: number; write(): () => void }>,
  ): PageOutcome<PageWriteResult> {
    return this.transaction(() => {
      const page = this.page(caller.bot, input.pageId);
      if (!page) {
        return refusePage('PAGE_NOT_FOUND', 'page-not-found', '/pageId', 'No page owned by this Bot has this pageId; call read_page without pageId to list pages');
      }
      if (page.version !== input.baseVersion) {
        return refusePage(
          'PAGE_VERSION_CONFLICT',
          'version-conflict',
          '/baseVersion',
          `Page ${page.pageId} is at version ${page.version}, not ${input.baseVersion}; call read_page and retry`,
          { currentVersion: page.version },
        );
      }
      const countRefusal = this.pageCountRefusal(caller, page);
      if (countRefusal) return countRefusal;
      const prepared = prepare(page);
      if (!prepared.ok) return prepared;
      const storageRefusal = this.pageStorageRefusal(caller.bot, prepared.value.bytes);
      if (storageRefusal) return storageRefusal;
      const nextVersion = page.version + 1;
      const rollback = prepared.value.write();
      try {
        this.db.prepare(`UPDATE pages SET current_version = ? WHERE id = ?`).run(nextVersion, page.pageId);
        this.db.prepare(`INSERT INTO page_versions (page_id, version, turn_id, bytes, note, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(page.pageId, nextVersion, caller.turn, prepared.value.bytes, input.note ?? null, this.now());
        return { ok: true, value: { pageId: page.pageId, version: nextVersion } };
      } catch (error) {
        rollback();
        throw error;
      }
    });
  }

  /** One page of a Bot with its version metadata in ascending version order, or undefined. */
  page(botId: string, pageId: number): PageRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM pages WHERE id = ? AND bot_id = ?`).get(pageId, botId) as PageRow | undefined;
    if (!row) return undefined;
    const versions = (this.db.prepare(`SELECT page_id, version, bytes, note, created_at FROM page_versions WHERE page_id = ? ORDER BY version ASC`)
      .all(pageId) as unknown as PageVersionRow[]).map(pageVersionOf);
    return pageOf(row, versions);
  }

  /** All pages of a Bot in ascending `pageId` order, each with its version history. */
  pages(botId: string): PageRecord[] {
    const rows = this.db.prepare(`SELECT * FROM pages WHERE bot_id = ? ORDER BY id ASC`).all(botId) as unknown as PageRow[];
    if (rows.length === 0) return [];
    const versionRows = this.db.prepare(`SELECT v.page_id, v.version, v.bytes, v.note, v.created_at
      FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.bot_id = ? ORDER BY v.page_id ASC, v.version ASC`)
      .all(botId) as unknown as PageVersionRow[];
    const byPage = new Map<number, PageVersionSummary[]>();
    for (const version of versionRows) {
      const list = byPage.get(version.page_id);
      if (list) list.push(pageVersionOf(version));
      else byPage.set(version.page_id, [pageVersionOf(version)]);
    }
    return rows.map(row => pageOf(row, byPage.get(row.id) ?? []));
  }

  /**
   * Replaces a report's record with what `stage` makes of the stored report, in one transaction (ADR-056 D4). `stage`
   * may refuse; then nothing changes. Undefined when the Bot has no such report.
   */
  updateReport<R>(botId: string, key: string, stage: (record: ReportRecord) => { ok: true; value: AdmittedReport } | { ok: false; refusal: R }):
    { ok: true; rev: number } | { ok: false; refusal: R } | undefined {
    return this.transaction(() => {
      const record = this.report(botId, key);
      if (!record) return undefined;
      const staged = stage(record);
      if (!staged.ok) return staged;
      return { ok: true, rev: this.replaceReport(record, staged.value) };
    });
  }

  private replaceReport(stored: ReportRecord, { spec, record, requests }: AdmittedReport): number {
    if (record.itemId !== stored.id || record.rev <= stored.record.rev) throw new Error(`An admitted report must keep its id ${stored.id} and move its rev`);
    this.db.prepare(`UPDATE reports SET spec = ?, record = ?, requests = ? WHERE id = ?`)
      .run(JSON.stringify(spec), JSON.stringify(record), JSON.stringify(requests), reportRowId(stored.id)!);
    return record.rev;
  }

  /**
   * Writes one run's screenshots under opaque random ids, in step order, and returns the ids. The Bot then keeps its
   * EFFECT_SHOTS_PER_BOT newest, so a run that pushes older ones out deletes them in the same transaction.
   */
  recordShots(owner: EffectShotOwner, shots: readonly EffectShot[]): string[] {
    if (!shots.length) return [];
    return this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO effect_shots (id, bot_id, turn_id, card_id, step, png, width, height, created)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const ids = shots.map(shot => {
        const id = `shot-${randomBytes(16).toString('hex')}`;
        insert.run(id, owner.botId, owner.turnId, owner.cardId, shot.step, shot.png, shot.width, shot.height, this.now());
        return id;
      });
      this.db.prepare(`DELETE FROM effect_shots WHERE bot_id = ? AND rowid NOT IN (
        SELECT rowid FROM effect_shots WHERE bot_id = ? ORDER BY rowid DESC LIMIT ?)`).run(owner.botId, owner.botId, EFFECT_SHOTS_PER_BOT);
      return ids;
    });
  }

  /** One screenshot by id, or undefined once it was deleted. */
  shot(id: string): (EffectShotOwner & EffectShot) | undefined {
    const row = this.db.prepare(`SELECT * FROM effect_shots WHERE id = ?`).get(id) as {
      bot_id: string; turn_id: string; card_id: string; step: number; png: Uint8Array; width: number; height: number;
    } | undefined;
    return row && { botId: row.bot_id, turnId: row.turn_id, cardId: row.card_id, step: row.step, png: row.png, width: row.width, height: row.height };
  }

  /** Deletes every screenshot of a Bot, as when it is archived. */
  deleteShots(botId: string): void {
    this.db.prepare(`DELETE FROM effect_shots WHERE bot_id = ?`).run(botId);
  }

  /** Every channel, archived ones included, oldest first. */
  channels(): ChannelRow[] {
    return (this.db.prepare(`SELECT * FROM groups ORDER BY created, id`).all() as unknown as ChannelRecord[]).map(channelOf);
  }

  /** One unarchived channel; an unknown or archived one is refused. */
  channel(id: string): ChannelRow {
    const row = this.db.prepare(`SELECT * FROM groups WHERE id = ?`).get(id) as ChannelRecord | undefined;
    if (!row) throw new StoreConflictError(`Unknown channel ${id}`);
    if (row.archived === 1) throw new StoreConflictError(`Channel ${id} is archived`);
    return channelOf(row);
  }

  /** Creates a channel under the renderer's id (reused on retry) or edits one. An archived channel cannot be edited. */
  saveChannel(channel: ChannelProfile): void {
    this.transaction(() => {
      const row = this.db.prepare(`SELECT archived FROM groups WHERE id = ?`).get(channel.id) as { archived: number } | undefined;
      if (row?.archived === 1) throw new StoreConflictError(`Channel ${channel.id} is archived`);
      this.db.prepare(`INSERT INTO groups (id, name, announcement, created) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, announcement = excluded.announcement`).run(channel.id, channel.name, channel.announcement, this.now());
    });
  }

  /** Archives a channel for good with every topic in it, and returns the topics this archived. */
  archiveChannel(id: string): string[] {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT archived FROM groups WHERE id = ?`).get(id) as { archived: number } | undefined;
      if (!row) throw new StoreConflictError(`Unknown channel ${id}`);
      const topics = (this.db.prepare(`SELECT id FROM topics WHERE group_id = ? AND archived = 0 ORDER BY created, id`).all(id) as Array<{ id: string }>)
        .map(entry => entry.id);
      this.db.prepare(`UPDATE groups SET archived = 1 WHERE id = ?`).run(id);
      this.db.prepare(`UPDATE topics SET archived = 1, pinned = 0 WHERE group_id = ?`).run(id);
      return topics;
    });
  }

  /** A channel's topics, archived ones included, oldest first. */
  topics(channelId: string): TopicRow[] {
    return (this.db.prepare(`SELECT * FROM topics WHERE group_id = ? ORDER BY created, id`).all(channelId) as unknown as TopicRecord[]).map(topicOf);
  }

  /** One topic; an unknown one is refused. */
  topic(id: string): TopicRow {
    const row = this.db.prepare(`SELECT * FROM topics WHERE id = ?`).get(id) as TopicRecord | undefined;
    if (!row) throw new StoreConflictError(`Unknown topic ${id}`);
    return topicOf(row);
  }

  /** Pins or unpins an unarchived topic. */
  pinTopic(id: string, pinned: boolean): void {
    if (this.topic(id).archived) throw new StoreConflictError(`Topic ${id} is archived`);
    this.db.prepare(`UPDATE topics SET pinned = ? WHERE id = ?`).run(pinned ? 1 : 0, id);
  }

  /** Sets or clears (`null`) a topic's token budget. An unknown or archived topic is refused. */
  setTopicBudget(id: string, budget: number | null): void {
    if (budget !== null && (!Number.isSafeInteger(budget) || budget <= 0)) {
      throw new Error('Topic budget must be a positive integer or null');
    }
    if (this.topic(id).archived) throw new StoreConflictError(`Topic ${id} is archived`);
    this.db.prepare(`UPDATE topics SET budget = ? WHERE id = ?`).run(budget, id);
  }

  /** The owner has seen the topic as it was at this time, epoch ms. It never moves back. */
  markTopicViewed(id: string, at: number): void {
    this.db.prepare(`UPDATE topics SET viewed = MAX(viewed, ?) WHERE id = ?`).run(at, id);
  }

  /** Archives a topic for good; false when it already was. */
  archiveTopic(id: string): boolean {
    if (this.topic(id).archived) return false;
    this.db.prepare(`UPDATE topics SET archived = 1, pinned = 0 WHERE id = ?`).run(id);
    return true;
  }

  /**
   * Writes one post under its action id: a new topic in `channelId` with the title `title`, or a follow-up in `topicId`.
   * The same post again gives the first record. The channel and the topic must not be archived. Then send it to the
   * thread of each target, with the action id as the id of the message, and call {@link markTopicPostDelivered}.
   */
  recordTopicPost(post: {
    readonly actionId: string; readonly author: string; readonly kind?: TopicPostKind; readonly text: string;
    readonly mentions: readonly string[]; readonly targets: readonly string[]; readonly tags: readonly string[]; readonly refTurn?: string;
  }
    & ({ readonly channelId: string; readonly title: string } | { readonly topicId: string })): TopicPostRecord {
    const kind: TopicPostKind = post.kind ?? (post.author === 'user' ? 'post' : 'call');
    return this.transaction(() => {
      const prior = this.db.prepare(`SELECT * FROM topic_posts WHERE action_id = ?`).get(post.actionId) as TopicPostRow | undefined;
      if (prior) {
        const record = topicPostOf(prior);
        const topicId = 'topicId' in post ? post.topicId : this.topic(record.topicId).channelId === post.channelId ? record.topicId : undefined;
        if (record.topicId !== topicId || record.author !== post.author || record.kind !== kind || record.text !== post.text
          || record.refTurn !== post.refTurn || !sameList(record.mentions, post.mentions) || !sameList(record.targets, post.targets)) {
          throw new StoreConflictError(`Topic post ${post.actionId} was written with other arguments`);
        }
        return record;
      }
      for (const botId of post.targets) this.requireBot(botId);
      let topicId: string;
      if ('topicId' in post) {
        const topic = this.topic(post.topicId);
        if (topic.archived) throw new StoreConflictError(`Topic ${topic.id} is archived`);
        this.channel(topic.channelId);
        topicId = topic.id;
      } else {
        this.channel(post.channelId);
        topicId = `topic-${post.actionId}`;
        this.db.prepare(`INSERT INTO topics (id, group_id, title, created) VALUES (?, ?, ?, ?)`).run(topicId, post.channelId, post.title, this.now());
      }
      const row = this.db.prepare(`INSERT INTO topic_posts (topic_id, action_id, author, kind, text, mentions, targets, ref_turn, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
        .get(topicId, post.actionId, post.author, kind, post.text, JSON.stringify(post.mentions), JSON.stringify(post.targets), post.refTurn ?? null, this.now()) as unknown as TopicPostRow;
      const tag = this.db.prepare(`INSERT OR IGNORE INTO topic_tags (topic_id, tag) VALUES (?, ?)`);
      for (const name of post.tags) tag.run(topicId, name);
      return topicPostOf(row);
    });
  }

  /** A topic's owner posts in commit order. */
  topicPosts(topicId: string): TopicPostRecord[] {
    return (this.db.prepare(`SELECT * FROM topic_posts WHERE topic_id = ? ORDER BY seq`).all(topicId) as unknown as TopicPostRow[]).map(topicPostOf);
  }

  /** Posts that some target's thread has not taken yet, in commit order: the Host gives them again at start. */
  undeliveredTopicPosts(): TopicPostRecord[] {
    return (this.db.prepare(`SELECT * FROM topic_posts WHERE delivered = 0 ORDER BY seq`).all() as unknown as TopicPostRow[]).map(topicPostOf);
  }

  markTopicPostDelivered(actionId: string): void {
    this.db.prepare(`UPDATE topic_posts SET delivered = 1 WHERE action_id = ?`).run(actionId);
  }

  /** The Bots called into a topic, in the order they were called. */
  topicBots(topicId: string): TopicBotRow[] {
    return (this.db.prepare(`SELECT * FROM topic_bots WHERE topic_id = ? ORDER BY joined, bot_id`).all(topicId) as unknown as TopicBotRecord[]).map(topicBotOf);
  }

  /** Every Bot called into every topic of a channel. */
  channelBots(channelId: string): TopicBotRow[] {
    return (this.db.prepare(`SELECT tb.* FROM topic_bots tb JOIN topics t ON t.id = tb.topic_id WHERE t.group_id = ? ORDER BY tb.joined, tb.bot_id`)
      .all(channelId) as unknown as TopicBotRecord[]).map(topicBotOf);
  }

  /** Records a Bot called into a topic once, by `calledBy` (`user` or a Bot id); calling it again changes nothing. */
  joinTopic(topicId: string, botId: string, calledBy: string): void {
    this.requireBot(botId);
    this.db.prepare(`INSERT OR IGNORE INTO topic_bots (topic_id, bot_id, called_by, joined) VALUES (?, ?, ?, ?)`).run(topicId, botId, calledBy, this.now());
  }

  /** Timestamp (epoch ms) of the last completed cross-topic conflict check, or 0 before the first one. */
  conflictCheckAt(): number {
    return (this.db.prepare(`SELECT value FROM meta WHERE key = 'conflict_check_at'`).get() as { value: number }).value;
  }

  /** Per-topic checkpoints while a bounded conflict check spans multiple sends. */
  conflictCheckProgress(): Map<string, number> {
    const rows = this.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?')
      .all(`${CONFLICT_TOPIC_PREFIX}*`) as Array<{ key: string; value: number }>;
    return new Map(rows.map(row => [row.key.slice(CONFLICT_TOPIC_PREFIX.length), row.value]));
  }

  /** Advance only the submitted topics, or finish the entire pass and clear its partial checkpoints. */
  setConflictCheckAt(at: number, partial?: readonly string[]): void {
    this.transaction(() => {
      if (partial) {
        const mark = this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
        for (const topicId of partial) mark.run(`${CONFLICT_TOPIC_PREFIX}${topicId}`, at);
        return;
      }
      this.db.prepare(`UPDATE meta SET value = ? WHERE key = 'conflict_check_at'`).run(at);
      this.db.prepare('DELETE FROM meta WHERE key GLOB ?').run(`${CONFLICT_TOPIC_PREFIX}*`);
    });
  }

  /** Each topic's hashtags of a channel, sorted. */
  topicTags(channelId: string): Map<string, string[]> {
    const rows = this.db.prepare(`SELECT tt.topic_id, tt.tag FROM topic_tags tt JOIN topics t ON t.id = tt.topic_id WHERE t.group_id = ? ORDER BY tt.tag`)
      .all(channelId) as Array<{ topic_id: string; tag: string }>;
    const tags = new Map<string, string[]>();
    for (const row of rows) tags.set(row.topic_id, [...tags.get(row.topic_id) ?? [], row.tag]);
    return tags;
  }

  /** The unarchived topics, oldest first: the Host reads their Bots' new replies for calls. */
  liveTopics(): TopicRow[] {
    return (this.db.prepare(`SELECT * FROM topics WHERE archived = 0 ORDER BY created, id`).all() as unknown as TopicRecord[]).map(topicOf);
  }

  /** Writes a decision once, and says whether it was new. The end of a question or a card, or `LiveTurns.onDecided`, tells it. */
  recordTopicDecision(decision: TopicDecisionRecord): boolean {
    const { changes } = this.db.prepare(
      `INSERT INTO topic_decisions (id, topic_id, bot_id, kind, question, answer, by, consequence, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO NOTHING`,
    ).run(
      decision.id, decision.topicId, decision.botId, decision.kind, decision.question, decision.answer,
      decision.by, decision.consequence ?? null, decision.at,
    );
    return Number(changes) > 0;
  }

  /** Every recorded decision of a topic, oldest first. */
  topicDecisions(topicId: string): TopicDecision[] {
    return (this.db.prepare(`SELECT * FROM topic_decisions WHERE topic_id = ? ORDER BY at ASC, id ASC`)
      .all(topicId) as unknown as TopicDecisionRow[]).map(topicDecisionOf);
  }

  /** Records file paths touched by tool calls under a topic, keeping the latest touch time per path. */
  recordTopicFiles(topicId: string, paths: readonly string[]): void {
    if (!paths.length) return;
    this.transaction(() => {
      const at = this.now();
      const insert = this.db.prepare(`INSERT INTO topic_files (topic_id, path, at) VALUES (?, ?, ?)
        ON CONFLICT (topic_id, path) DO UPDATE SET at = MAX(at, excluded.at)`);
      for (const file of paths) insert.run(topicId, file, at);
    });
  }

  /** File paths touched under a topic, sorted by path. */
  topicFiles(topicId: string): TopicFileRow[] {
    return (this.db.prepare(`SELECT path, at FROM topic_files WHERE topic_id = ? ORDER BY path ASC`)
      .all(topicId) as Array<{ path: string; at: number }>).map(row => ({ path: row.path, at: row.at }));
  }

  /** One Bot's resources, oldest first. An unknown or archived Bot is refused. */
  resources(botId: string): BotResource[] {
    this.requireBot(botId);
    return this.resourceRows(botId);
  }

  /** The Bots that have resources, each with its resources, for applying every Bot's file scope at Host start. */
  allResources(): Map<string, BotResource[]> {
    const rows = this.db.prepare(`SELECT r.* FROM bot_resources r JOIN bots b ON b.id = r.bot_id WHERE b.archived = 0 ORDER BY r.added, r.id`)
      .all() as unknown as ResourceRecord[];
    const byBot = new Map<string, BotResource[]>();
    for (const row of rows) byBot.set(row.bot_id, [...byBot.get(row.bot_id) ?? [], resourceOf(row)]);
    return byBot;
  }

  /**
   * Adds a resource to an unarchived Bot. A retry with the same id and the same resource changes nothing; a path the Bot
   * already has, or an id in use for another resource, is refused.
   */
  addResource(botId: string, resource: Omit<BotResource, 'added'>): BotResource[] {
    return this.transaction(() => {
      this.requireBot(botId);
      const prior = this.db.prepare(`SELECT * FROM bot_resources WHERE id = ?`).get(resource.id) as ResourceRecord | undefined;
      if (prior) {
        const same = prior.bot_id === botId && prior.kind === resource.kind && prior.path === resource.path && prior.access === resource.access;
        if (!same) throw new StoreConflictError(`Resource ${resource.id} is another resource`);
        return this.resourceRows(botId);
      }
      if (this.db.prepare(`SELECT 1 FROM bot_resources WHERE bot_id = ? AND path = ?`).get(botId, resource.path)) {
        throw new StoreConflictError(`This Bot already has ${resource.kind === 'folder' ? 'the folder' : 'a file at'} ${resource.path}`);
      }
      this.db.prepare(`INSERT INTO bot_resources (id, bot_id, kind, name, path, access, added) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(resource.id, botId, resource.kind, resource.name, resource.path, resource.access, this.now());
      return this.resourceRows(botId);
    });
  }

  /** Removes one resource of the Bot; an id it does not have is refused. Returns the removed resource and the rest. */
  removeResource(botId: string, id: string): { removed: BotResource; resources: BotResource[] } {
    return this.transaction(() => {
      this.requireBot(botId);
      const removed = this.requireResource(botId, id);
      this.db.prepare(`DELETE FROM bot_resources WHERE id = ?`).run(id);
      return { removed, resources: this.resourceRows(botId) };
    });
  }

  /** Sets whether the Bot may edit a linked folder. A file is always read-only. */
  setResourceAccess(botId: string, id: string, access: BotResource['access']): BotResource[] {
    return this.transaction(() => {
      this.requireBot(botId);
      const resource = this.requireResource(botId, id);
      if (resource.kind !== 'folder') throw new StoreConflictError('An uploaded file is always read-only');
      this.db.prepare(`UPDATE bot_resources SET access = ? WHERE id = ?`).run(access, id);
      return this.resourceRows(botId);
    });
  }

  /**
   * The connectors the owner turned on for one Bot. A Bot not created yet has none (the Bot sheet of a new Bot reads it);
   * an archived Bot is refused.
   */
  botConnectors(botId: string): BotConnector[] {
    const row = this.db.prepare(`SELECT archived FROM bots WHERE id = ?`).get(botId) as { archived: number } | undefined;
    if (row?.archived === 1) throw new StoreConflictError(`Bot ${botId} is archived`);
    return this.connectorRows(botId);
  }

  /** The unarchived Bots that may use `connector`, oldest switch first. */
  connectorBots(connector: BotConnector): string[] {
    const rows = this.db.prepare(`SELECT c.bot_id FROM bot_connectors c JOIN bots b ON b.id = c.bot_id WHERE c.connector = ? AND b.archived = 0
      ORDER BY c.rowid`).all(connector) as unknown as { bot_id: string }[];
    return rows.map(row => row.bot_id);
  }

  /** Turns one connector on or off for an unarchived Bot; setting the state it has changes nothing. */
  setBotConnector(botId: string, connector: BotConnector, enabled: boolean): BotConnector[] {
    return this.transaction(() => {
      this.requireBot(botId);
      if (enabled) this.db.prepare(`INSERT OR IGNORE INTO bot_connectors (bot_id, connector) VALUES (?, ?)`).run(botId, connector);
      else this.db.prepare(`DELETE FROM bot_connectors WHERE bot_id = ? AND connector = ?`).run(botId, connector);
      return this.connectorRows(botId);
    });
  }

  googleAccount(): OAuthAccount | undefined {
    return this.oauthAccounts('google').read();
  }

  setGoogleAccount(account: Omit<OAuthAccount, 'expired'>): void {
    this.oauthAccounts('google').set(account);
  }

  oauthAccounts(provider: OAuthProvider): AccountStore {
    const read = () => this.db.prepare(`SELECT subject, email, scopes, locale, expired FROM oauth_accounts WHERE provider = ?`)
      .get(provider) as OAuthAccount | undefined;
    const clearServiceRows = () => {
      if (provider === 'google') {
        this.db.exec(`DELETE FROM artifact_saves WHERE service = 'drive'; DELETE FROM drive_folders;
          DELETE FROM bot_connectors WHERE connector = 'google_drive';`);
      } else {
        this.db.exec(`DELETE FROM artifact_saves WHERE service = 'onedrive'; DELETE FROM onedrive_root; DELETE FROM onedrive_folders;
          DELETE FROM bot_connectors WHERE connector IN ('onedrive', 'outlook');`);
      }
    };
    return {
      read,
      set: account => this.transaction(() => {
        if (read()?.subject !== account.subject) clearServiceRows();
        this.db.prepare(`INSERT OR REPLACE INTO oauth_accounts (provider, subject, email, scopes, locale) VALUES (?, ?, ?, ?, ?)`)
          .run(provider, account.subject, account.email, account.scopes, account.locale);
      }),
      expire: () => { this.db.prepare(`UPDATE oauth_accounts SET expired = 1 WHERE provider = ?`).run(provider); },
      clear: () => this.transaction(() => {
        this.db.prepare(`DELETE FROM oauth_accounts WHERE provider = ?`).run(provider);
        clearServiceRows();
      }),
    };
  }

  driveFolder(key: string): string | undefined {
    return (this.db.prepare(`SELECT drive_id FROM drive_folders WHERE key = ?`).get(key) as { drive_id: string } | undefined)?.drive_id;
  }

  setDriveFolder(key: string, id: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO drive_folders (key, drive_id) VALUES (?, ?)`).run(key, id);
  }

  oneDriveRoot(): string | undefined {
    return (this.db.prepare(`SELECT url FROM onedrive_root WHERE id = 1`).get() as { url: string } | undefined)?.url;
  }

  setOneDriveRoot(url: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO onedrive_root (id, url) VALUES (1, ?)`).run(url);
  }

  oneDriveFolder(botId: string): string | undefined {
    return (this.db.prepare(`SELECT item_id FROM onedrive_folders WHERE bot_id = ?`).get(botId) as { item_id: string } | undefined)?.item_id;
  }

  setOneDriveFolder(botId: string, id: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO onedrive_folders (bot_id, item_id) VALUES (?, ?)`).run(botId, id);
  }

  artifactSummary(service: keyof ArtifactReceipts): Pick<DriveView, 'saved' | 'lastSavedAt'> {
    return this.db.prepare(`SELECT count(*) AS saved, max(saved_at) AS lastSavedAt FROM artifact_saves WHERE service = ?`)
      .get(service) as unknown as Pick<DriveView, 'saved' | 'lastSavedAt'>;
  }

  artifactsSaved<S extends keyof ArtifactReceipts>(service: S, botId: string): ArtifactReceipts[S][] {
    return this.db.prepare(`SELECT artifact_key AS key, kind, rev, url, saved_at AS savedAt FROM artifact_saves
      WHERE service = ? AND bot_id = ? ORDER BY saved_at DESC, artifact_key, kind`).all(service, botId) as unknown as ArtifactReceipts[S][];
  }

  artifactFile<S extends keyof ArtifactReceipts>(service: S, botId: string, key: string, kind: ArtifactReceipts[S]['kind']): string | undefined {
    return (this.db.prepare(`SELECT item_id FROM artifact_saves WHERE service = ? AND bot_id = ? AND artifact_key = ? AND kind = ?`)
      .get(service, botId, key, kind) as { item_id: string } | undefined)?.item_id;
  }

  recordArtifactSave<S extends keyof ArtifactReceipts>(service: S, botId: string, file: ArtifactReceipts[S] & { readonly id: string }): void {
    this.db.prepare(`INSERT OR REPLACE INTO artifact_saves (service, bot_id, artifact_key, kind, item_id, url, saved_at, rev)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(service, botId, file.key, file.kind, file.id, file.url, file.savedAt, file.rev);
  }

  cliArtifactSave(connector: CliConnectorId, account: string, artifact: Pick<CliSaveParams, 'artifactId' | 'format'>): StoredCliArtifactSave | undefined {
    return this.db.prepare(`SELECT remote_id AS id, url, rev FROM cli_artifact_saves WHERE connector = ? AND account = ? AND artifact_id = ? AND format = ?`)
      .get(connector, account, artifact.artifactId, artifact.format) as unknown as StoredCliArtifactSave | undefined;
  }

  putCliArtifactSave(connector: CliConnectorId, account: string, artifact: Pick<CliSaveParams, 'artifactId' | 'format'>, remote: StoredCliArtifactSave): void {
    this.db.prepare(`INSERT INTO cli_artifact_saves (connector, account, artifact_id, format, remote_id, url, rev) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (connector, account, artifact_id, format) DO UPDATE SET remote_id = excluded.remote_id, url = excluded.url, rev = excluded.rev`)
      .run(connector, account, artifact.artifactId, artifact.format, remote.id, remote.url, remote.rev);
  }

  /** The app language at the last Notion sign-in, which names the root page ("<Product> 作品" or "<Product> Artifacts"). */
  notionLocale(): NotionLocale | undefined {
    return (this.db.prepare('SELECT locale FROM notion_account WHERE singleton = 1').get() as { locale: NotionLocale } | undefined)?.locale;
  }

  setNotionLocale(locale: NotionLocale): void {
    this.db.prepare('INSERT INTO notion_account (singleton, locale) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET locale = excluded.locale').run(locale);
  }

  notionRoot(): string | undefined {
    return (this.db.prepare('SELECT page_id FROM notion_root WHERE singleton = 1').get() as { page_id: string } | undefined)?.page_id;
  }

  setNotionRoot(pageId: string): void {
    this.db.prepare('INSERT INTO notion_root (singleton, page_id) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET page_id = excluded.page_id').run(pageId);
  }

  notionBotPage(botId: string): string | undefined {
    return (this.db.prepare('SELECT page_id FROM notion_bot_pages WHERE bot_id = ?').get(botId) as { page_id: string } | undefined)?.page_id;
  }

  setNotionBotPage(botId: string, pageId: string): void {
    this.db.prepare('INSERT INTO notion_bot_pages (bot_id, page_id) VALUES (?, ?) ON CONFLICT (bot_id) DO UPDATE SET page_id = excluded.page_id').run(botId, pageId);
  }

  notionSaved(botId: string): NotionSaved[] {
    return this.db.prepare(`SELECT artifact_key AS artifactKey, kind, page_id AS pageId, url, rev, saved_at AS savedAt
      FROM notion_saves WHERE bot_id = ? ORDER BY saved_at DESC, artifact_key, kind`).all(botId) as unknown as NotionSaved[];
  }

  setNotionSaved(ref: NotionArtifactRef, page: Pick<NotionSaved, 'pageId' | 'url' | 'rev'>): NotionSaved {
    const { botId, artifactKey, kind } = ref;
    const savedAt = this.now();
    this.db.prepare(`INSERT INTO notion_saves (bot_id, artifact_key, kind, page_id, url, rev, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (bot_id, artifact_key, kind) DO UPDATE SET page_id = excluded.page_id, url = excluded.url, rev = excluded.rev, saved_at = excluded.saved_at`)
      .run(botId, artifactKey, kind, page.pageId, page.url, page.rev, savedAt);
    return { artifactKey, kind, ...page, savedAt };
  }

  clearNotion(): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM notion_saves; DELETE FROM notion_bot_pages; DELETE FROM notion_root; DELETE FROM notion_account; DELETE FROM bot_connectors WHERE connector = 'notion'");
    });
  }

  wechatAccount(): WechatAccount | undefined {
    const row = this.db.prepare(
      'SELECT context_token, cursor, hello_at, expired FROM wechat_account WHERE singleton = 1',
    ).get() as { context_token: string | null; cursor: string | null; hello_at: number | null; expired: number } | undefined;
    if (row === undefined) return undefined;
    return {
      contextToken: row.context_token,
      cursor: row.cursor,
      helloAt: row.hello_at,
      expired: row.expired === 1,
    };
  }

  setWechatAccount(): void {
    this.db.prepare(
      'INSERT OR REPLACE INTO wechat_account (singleton, context_token, cursor, hello_at, expired) VALUES (1, NULL, NULL, NULL, 0)',
    ).run();
  }

  updateWechatPoll(
    update: { readonly cursor: string; readonly contextToken?: undefined } | { readonly cursor?: string; readonly contextToken: string },
  ): boolean {
    const result = update.contextToken === undefined
      ? this.db.prepare('UPDATE wechat_account SET cursor = ? WHERE singleton = 1').run(update.cursor)
      : this.db.prepare(
        'UPDATE wechat_account SET context_token = ?, hello_at = ?, cursor = coalesce(?, cursor) WHERE singleton = 1',
      ).run(update.contextToken, this.now(), update.cursor ?? null);
    return Number(result.changes) > 0;
  }

  expireWechatAccount(): void {
    this.db.prepare('UPDATE wechat_account SET expired = 1 WHERE singleton = 1').run();
  }

  clearWechatAccount(): void {
    this.db.prepare('DELETE FROM wechat_account').run();
  }

  private reportPdfPending(service: keyof ArtifactReceipts, connector: BotConnector): DrivePending[] {
    return this.db.prepare(`SELECT r.bot_id AS botId, 'r' || r.id AS key FROM reports r
      JOIN bots b ON b.id = r.bot_id AND b.archived = 0
      JOIN bot_connectors c ON c.bot_id = r.bot_id AND c.connector = ?
      LEFT JOIN artifact_saves d ON d.service = ? AND d.bot_id = r.bot_id AND d.artifact_key = 'r' || r.id AND d.kind = 'report_pdf'
      WHERE d.rev IS NULL OR d.rev < json_extract(r.record, '$.rev') ORDER BY r.id`).all(connector, service) as unknown as DrivePending[];
  }

  /** Reports of unarchived Bots with the Google Drive switch on whose newest rev is not in Drive as a PDF, oldest first. */
  drivePending(): DrivePending[] {
    return this.reportPdfPending('drive', 'google_drive');
  }

  /** Reports of unarchived Bots with the OneDrive switch on whose newest rev is not in OneDrive as a PDF, oldest first. */
  oneDrivePending(): OneDrivePending[] {
    return this.reportPdfPending('onedrive', 'onedrive');
  }

  /** Reports of unarchived Bots with the Notion switch on whose newest rev is not saved to Notion, oldest first. */
  notionPending(): PendingReport[] {
    return this.db.prepare(`SELECT r.bot_id AS botId, 'r' || r.id AS key, json_extract(r.record, '$.rev') AS rev FROM reports r
      JOIN bots b ON b.id = r.bot_id AND b.archived = 0
      JOIN bot_connectors c ON c.bot_id = r.bot_id AND c.connector = 'notion'
      LEFT JOIN notion_saves s ON s.bot_id = r.bot_id AND s.artifact_key = 'r' || r.id AND s.kind = 'report'
      WHERE s.rev IS NULL OR s.rev < json_extract(r.record, '$.rev') ORDER BY r.id`).all() as unknown as PendingReport[];
  }

  /** Whether any unarchived Bot with `connector` switched on has at least one report. */
  hasConnectorReports(connector: BotConnector): boolean {
    return this.db.prepare(`SELECT 1 FROM reports r
      JOIN bots b ON b.id = r.bot_id AND b.archived = 0
      JOIN bot_connectors c ON c.bot_id = r.bot_id AND c.connector = ?
      LIMIT 1`).get(connector) !== undefined;
  }

  /** Reports of unarchived Bots with a CLI connector switch on whose newest rev is not saved to that account, oldest first. */
  cliPending(connector: CliConnectorId, account: string): PendingReport[] {
    return this.db.prepare(`SELECT r.bot_id AS botId, 'r' || r.id AS key, json_extract(r.record, '$.rev') AS rev FROM reports r
      JOIN bots b ON b.id = r.bot_id AND b.archived = 0
      JOIN bot_connectors c ON c.bot_id = r.bot_id AND c.connector = ?
      LEFT JOIN cli_artifact_saves s ON s.connector = ? AND s.account = ? AND s.artifact_id = r.bot_id || '/r' || r.id AND s.format = 'markdown'
      WHERE s.rev IS NULL OR s.rev < json_extract(r.record, '$.rev') ORDER BY r.id`).all(connector, connector, account) as unknown as PendingReport[];
  }

  /** Persisted per-routine read grants for one Bot (optionally filtered to one routine), deterministic order. */
  routineGrants(botId: string, routineId?: string): RoutineGrantRecord[] {
    const rows = (routineId === undefined
      ? this.db.prepare(
        `SELECT bot_id, routine_id, extension_id, operation_id, definition_digest, binding_digest, scope_summary, effect, status, revision, updated_at
          FROM routine_grants WHERE bot_id = ?
          ORDER BY routine_id ASC, extension_id ASC, operation_id ASC`,
      ).all(botId)
      : this.db.prepare(
        `SELECT bot_id, routine_id, extension_id, operation_id, definition_digest, binding_digest, scope_summary, effect, status, revision, updated_at
          FROM routine_grants WHERE bot_id = ? AND routine_id = ?
          ORDER BY extension_id ASC, operation_id ASC`,
      ).all(botId, routineId)) as unknown as RoutineGrantRow[];
    return rows.map(routineGrantOf);
  }

  /** One persisted per-routine read grant, or undefined when never set. */
  routineGrant(botId: string, routineId: string, extensionId: string, operationId: string): RoutineGrantRecord | undefined {
    const row = this.db.prepare(
      `SELECT bot_id, routine_id, extension_id, operation_id, definition_digest, binding_digest, scope_summary, effect, status, revision, updated_at
        FROM routine_grants WHERE bot_id = ? AND routine_id = ? AND extension_id = ? AND operation_id = ?`,
    ).get(botId, routineId, extensionId, operationId) as RoutineGrantRow | undefined;
    return row ? routineGrantOf(row) : undefined;
  }

  /**
   * Atomically creates or updates a per-routine read grant with optimistic revision concurrency.
   * Revocations retain the row and increment `revision` so stale UIs can never overwrite newer decisions.
   */
  setRoutineGrant(input: {
    readonly botId: string;
    readonly routineId: string;
    readonly extensionId: string;
    readonly operationId: string;
    readonly definitionDigest: string;
    readonly bindingDigest: string;
    readonly scopeSummary: string;
    readonly effect: 'read';
    readonly status: RoutineGrantStatus;
    readonly expectedRevision: number;
  }): RoutineGrantRecord {
    return this.transaction(() => {
      assertPhoneCommitAuthorized();
      this.requireBot(input.botId);
      if (input.effect !== 'read') throw new Error('Routine grants permit read operations only');
      if (input.status !== 'granted' && input.status !== 'revoked') throw new Error(`Invalid routine grant status: ${String(input.status)}`);
      if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error('Invalid expected grant revision');
      if (!input.routineId || !input.extensionId || !input.operationId || !input.definitionDigest || !input.bindingDigest) {
        throw new Error('The ids and digests of a routine grant must be non-empty');
      }
      const existing = this.db.prepare(
        `SELECT revision FROM routine_grants WHERE bot_id = ? AND routine_id = ? AND extension_id = ? AND operation_id = ?`,
      ).get(input.botId, input.routineId, input.extensionId, input.operationId) as { revision: number } | undefined;
      const actualRevision = existing?.revision ?? 0;
      if (actualRevision !== input.expectedRevision) {
        throw new RoutineGrantRevisionConflictError(input.expectedRevision, actualRevision);
      }
      const nextRevision = actualRevision + 1;
      const updatedAt = this.now();
      this.db.prepare(
        `INSERT INTO routine_grants (
          bot_id, routine_id, extension_id, operation_id, definition_digest, binding_digest, scope_summary, effect, status, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'read', ?, ?, ?)
        ON CONFLICT (bot_id, routine_id, extension_id, operation_id) DO UPDATE SET
          definition_digest = excluded.definition_digest,
          binding_digest = excluded.binding_digest,
          scope_summary = excluded.scope_summary,
          effect = excluded.effect,
          status = excluded.status,
          revision = excluded.revision,
          updated_at = excluded.updated_at`,
      ).run(
        input.botId,
        input.routineId,
        input.extensionId,
        input.operationId,
        input.definitionDigest,
        input.bindingDigest,
        input.scopeSummary,
        input.status,
        nextRevision,
        updatedAt,
      );
      return {
        botId: input.botId,
        routineId: input.routineId,
        extensionId: input.extensionId,
        operationId: input.operationId,
        definitionDigest: input.definitionDigest,
        bindingDigest: input.bindingDigest,
        scopeSummary: input.scopeSummary,
        effect: 'read',
        status: input.status,
        revision: nextRevision,
        updatedAt,
      };
    });
  }

  private connectorRows(botId: string): BotConnector[] {
    const rows = this.db.prepare(`SELECT connector FROM bot_connectors WHERE bot_id = ? ORDER BY connector`).all(botId) as unknown as { connector: BotConnector }[];
    return rows.map(row => row.connector);
  }

  private resourceRows(botId: string): BotResource[] {
    const rows = this.db.prepare(`SELECT * FROM bot_resources WHERE bot_id = ? ORDER BY added, id`).all(botId) as unknown as ResourceRecord[];
    return rows.map(resourceOf);
  }

  private requireResource(botId: string, id: string): BotResource {
    const row = this.db.prepare(`SELECT * FROM bot_resources WHERE id = ? AND bot_id = ?`).get(id, botId) as ResourceRecord | undefined;
    if (!row) throw new StoreConflictError(`Bot ${botId} has no resource ${id}`);
    return resourceOf(row);
  }
}
