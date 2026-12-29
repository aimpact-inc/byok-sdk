import { SQLITE_USER_OBJECT } from '../../sqlite-node.js';
import type { DatabaseSync } from 'node:sqlite';
import { loadSqliteModule, SqliteSchemaError } from '../../sqlite-support.js';
import { DEVICE_SCHEMA } from './device-directory.js';
import { PROOF_REQUEST_RECEIPT_SCHEMA } from './proof-receipts.js';
import { RECEIPT_SCHEMA } from './request-receipts.js';
import { STEER_REFUSAL_SCHEMA } from './steer-refusals.js';
import { WAKE_SCHEMA } from './wakes.js';

/** The retired-device stream tombstone (#1160). */
const MAILBOX_CURSOR_CLOSED_AT = 'closed_at TEXT';
const MAILBOX_CURSOR_CLOSED_CAUSE = "closed_cause TEXT CHECK ((closed_cause IS NULL AND closed_at IS NULL) OR " +
  "(closed_cause IN ('device_revoked', 'device_superseded') AND closed_at IS NOT NULL))";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS byok_sqlite_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mailbox_cursor (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 1,
  delivered_seq INTEGER NOT NULL DEFAULT 0,
  acked_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  ${MAILBOX_CURSOR_CLOSED_AT},
  ${MAILBOX_CURSOR_CLOSED_CAUSE},
  PRIMARY KEY (tenant_id, device_id)
);
CREATE TABLE IF NOT EXISTS mailbox_message (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  body TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  byte_size TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'acked', 'expired')),
  appended_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, device_id, seq),
  UNIQUE (tenant_id, device_id, message_id)
);
CREATE TABLE IF NOT EXISTS task_attempt (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  agent_ref_json TEXT,
  owner_device_id TEXT,
  claimed_harness_id TEXT,
  claimed_runtime_capabilities_json TEXT,
  status TEXT NOT NULL,
  terminal_cause TEXT,
  settlement_kind TEXT CHECK (settlement_kind IS NULL OR settlement_kind IN ('installation', 'host', 'retired')),
  cancellation_requested_at TEXT,
  cancellation_reason TEXT,
  cancellation_message_id TEXT,
  updated_at TEXT NOT NULL,
  offered_at TEXT,
  claimed_at TEXT,
  first_output_at TEXT,
  terminal_at TEXT,
  archive_after TEXT,
  archived_at TEXT,
  archive_settled_at TEXT,
  PRIMARY KEY (tenant_id, task_id),
  CHECK ((owner_device_id IS NULL) = (claimed_harness_id IS NULL))
);
CREATE TABLE IF NOT EXISTS agent_message_admission (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  payload_body TEXT NOT NULL,
  terminal_body TEXT,
  PRIMARY KEY (tenant_id, task_id)
);
CREATE TABLE IF NOT EXISTS object_manifest (
  tenant_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  byte_size TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'delete_pending', 'deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delete_pending_at TEXT,
  data BLOB,
  PRIMARY KEY (tenant_id, hash)
);
CREATE TABLE IF NOT EXISTS object_reference (
  tenant_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  ref_kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  content_type TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, hash, ref_kind, ref_id),
  FOREIGN KEY (tenant_id, hash) REFERENCES object_manifest(tenant_id, hash) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS object_reference_owner_idx ON object_reference (tenant_id, ref_kind, ref_id);
`;

/**
 * Co-frozen Step 4 extension & execution row tables (byok-rust schema parity,
 * tenant-scoped via `tenant_id` for unified tenant erasure).
 */
export const STEP4_TABLES_SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  installation TEXT NOT NULL,
  agent TEXT NOT NULL,
  lane TEXT NOT NULL,
  queued_at INTEGER,
  wake INTEGER,
  ended INTEGER,
  body TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX queued_runs ON runs (tenant_id, installation, agent, lane, queued_at) WHERE queued_at IS NOT NULL;
CREATE INDEX waking_runs ON runs (wake, tenant_id, id) WHERE wake IS NOT NULL;
CREATE INDEX ended_runs ON runs (ended, tenant_id, id) WHERE ended IS NOT NULL;
CREATE TABLE IF NOT EXISTS requests (
  tenant_id TEXT NOT NULL,
  run TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (tenant_id, run)
);
CREATE TABLE IF NOT EXISTS queues (
  tenant_id TEXT NOT NULL,
  installation TEXT NOT NULL,
  agent TEXT NOT NULL,
  lane TEXT NOT NULL,
  revision INTEGER NOT NULL,
  last INTEGER NOT NULL,
  holder TEXT,
  PRIMARY KEY (tenant_id, installation, agent, lane)
);
CREATE INDEX held_queues ON queues (tenant_id, installation) WHERE holder IS NOT NULL;
CREATE TABLE IF NOT EXISTS extension_rows (
  tenant_id TEXT NOT NULL,
  area TEXT NOT NULL,
  key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  wake INTEGER,
  body TEXT NOT NULL,
  PRIMARY KEY (tenant_id, area, key)
);
CREATE INDEX waking_rows ON extension_rows (area, wake, tenant_id, key) WHERE wake IS NOT NULL;
CREATE TABLE IF NOT EXISTS extension_places (
  tenant_id TEXT NOT NULL,
  area TEXT NOT NULL,
  name TEXT NOT NULL,
  grp TEXT NOT NULL,
  at INTEGER NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (tenant_id, area, name, grp, at, key)
);
CREATE INDEX places_of_rows ON extension_places (tenant_id, area, key);
CREATE TABLE IF NOT EXISTS actions (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  wake INTEGER,
  body TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
CREATE INDEX waking_actions ON actions (wake, tenant_id, key) WHERE wake IS NOT NULL;
`;

/** What each installation still has to be told, as references, and the last sequence number that it got. */
const DELIVERY_TABLES_SCHEMA = `
CREATE TABLE mailbox (
  tenant_id TEXT NOT NULL,
  installation TEXT NOT NULL,
  seq INTEGER NOT NULL,
  attempt TEXT,
  body TEXT NOT NULL,
  PRIMARY KEY (tenant_id, installation, seq)
);
CREATE INDEX messages_of_attempts ON mailbox (tenant_id, attempt) WHERE attempt IS NOT NULL;
CREATE INDEX messages_without_attempt ON mailbox (tenant_id, installation, seq) WHERE attempt IS NULL;
CREATE TABLE streams (
  tenant_id TEXT NOT NULL,
  installation TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, installation)
);
`;

const TASK_ATTEMPT_INDEXES = `
CREATE INDEX task_attempt_status_idx ON task_attempt (tenant_id, status, cancellation_requested_at, task_id);
CREATE INDEX task_attempt_archive_idx ON task_attempt (tenant_id, archive_after, task_id) WHERE archived_at IS NULL;
CREATE INDEX task_attempt_unsettled_idx ON task_attempt (tenant_id, task_id) WHERE archived_at IS NOT NULL AND archive_settled_at IS NULL;
`;

/**
 * Every statement that creates schema 13, in order: the one source for a new
 * store and for the format check. A change to any of them is a new schema
 * version, because the check compares each stored definition with these.
 */
export const SCHEMA_DDL = [
  SCHEMA, STEP4_TABLES_SCHEMA, DELIVERY_TABLES_SCHEMA, RECEIPT_SCHEMA, DEVICE_SCHEMA, WAKE_SCHEMA,
  STEER_REFUSAL_SCHEMA, PROOF_REQUEST_RECEIPT_SCHEMA, TASK_ATTEMPT_INDEXES,
];

/** A file's tables, indexes and triggers, keyed `type name`, each with its table and stored definition. */
function schemaObjects(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE ${SQLITE_USER_OBJECT}`).all();
  return new Map(rows.map((row) => [`${String(row.type)} ${String(row.name)}`, `${String(row.tbl_name)}\n${String(row.sql)}`]));
}

let currentSchema: Map<string, string> | undefined;
/** Schema 13's objects, read once from a private in-memory database built by {@link SCHEMA_DDL}. */
function currentSchemaObjects(): Map<string, string> {
  if (currentSchema !== undefined) return currentSchema;
  const reference = new (loadSqliteModule().DatabaseSync)(':memory:');
  try {
    for (const ddl of SCHEMA_DDL) reference.exec(ddl);
    currentSchema = schemaObjects(reference);
  } finally {
    reference.close();
  }
  return currentSchema;
}

/**
 * The store's format check, reading only: `'empty'` for a file that holds no
 * table yet, `'current'` for a file whose metadata names schema 13 and whose
 * tables, indexes and triggers are exactly schema 13's, by name and
 * definition. Anything else throws `SqliteSchemaError`: an older or newer
 * version, or an object this build does not know, is `SQLITE_SCHEMA_UNSUPPORTED`;
 * a missing or changed object is `SQLITE_SCHEMA_INVALID`. Wire v8 starts on a
 * new store, so no older file is upgraded in place and nothing is recreated.
 * It runs at open only: on the immutable handle before anything writes to the
 * file, and again inside the schema transaction as the authority for a file
 * that changed in between or whose metadata is still in its WAL.
 */
export function assertCurrent(db: DatabaseSync, schemaVersion: string): 'empty' | 'current' {
  const found = schemaObjects(db);
  if (!found.has('table byok_sqlite_meta')) {
    if (found.size === 0) return 'empty';
    throw new SqliteSchemaError('SQLITE_SCHEMA_INVALID', 'Existing SQLite database has no BYOK schema metadata', undefined, schemaVersion);
  }
  const version = (db.prepare("SELECT value FROM byok_sqlite_meta WHERE key = 'schema_version'").get() as { value: string } | undefined)?.value;
  if (version !== schemaVersion) {
    throw new SqliteSchemaError('SQLITE_SCHEMA_UNSUPPORTED', `Unsupported BYOK SQLite schema version ${JSON.stringify(version)}; ` +
      `this build requires ${schemaVersion}. ` +
      'An older file is not adopted: start on a new database. A newer file needs a newer build.', version, schemaVersion);
  }
  const expected = currentSchemaObjects();
  for (const [object, definition] of found) {
    const want = expected.get(object);
    if (want === undefined) {
      throw new SqliteSchemaError('SQLITE_SCHEMA_UNSUPPORTED', `BYOK SQLite ${object} is not part of schema ${schemaVersion}; ` +
        'a newer build needs to open this file.', version, schemaVersion);
    }
    if (want !== definition) {
      throw new SqliteSchemaError('SQLITE_SCHEMA_INVALID', `BYOK SQLite ${object} does not match schema ${schemaVersion}`, version, schemaVersion);
    }
  }
  for (const object of expected.keys()) {
    if (!found.has(object)) {
      throw new SqliteSchemaError('SQLITE_SCHEMA_INVALID', `Missing BYOK SQLite ${object}`, version, schemaVersion);
    }
  }
  return 'current';
}
