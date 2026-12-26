/**
 * The H store version (#3524 Step 4b row-based Postgres store). A store refuses any scope row
 * whose stored version differs, under the scope lock and before any write (fail closed; no
 * in-place migrator). Collaboration state is stored row-by-row in the canonical Step 4
 * `extension_rows` / `extension_places` tables alongside unified `runs` / `requests` / `queues`.
 */
export const STORE_VERSION = 12;

/**
 * The hosted collaboration tables. The statements are unqualified: the store runs them with
 * `search_path` set to its own schema.
 * Scopes and keys hold `JSON.stringify(value)` (#793 O4) so lone surrogates and NUL bytes stay
 * valid Postgres TEXT and never collide.
 */
export const DDL = `
CREATE TABLE IF NOT EXISTS scope (
  scope          text    PRIMARY KEY,
  state_version  integer NOT NULL CHECK (state_version >= 2),
  -- The earliest time that the K8 rule \`collaborationDue\` gives for this scope's state, or NULL for none. Each store
  -- transaction writes it from the state that it commits.
  due_at         bigint  CHECK (due_at >= 0),
  -- The due scheduler's backoff (#794 H1): no pass syncs the scope before this time. It holds only for the due time it
  -- was set on: the write that moves \`due_at\` clears it.
  retry_at       bigint  CHECK (retry_at >= 0),
  -- The owner switch export of the scope (#975): { digest, exportedAt, devices }, from the export on, also after the
  -- commit away, so the scope keeps the exported state. While it is set, no transaction that locks the scope commits,
  -- except the switch steps. NULL: not exported.
  switch_export  json,
  -- The owner switch import of the scope (#975): { digest, devices }, from the import until commitImport. While it is set,
  -- no transaction that locks the scope commits, except the switch steps, so no work runs on an uncommitted import.
  -- NULL: no import, or a committed one.
  switch_import  json,
  CHECK (switch_export IS NULL OR switch_import IS NULL)
);
CREATE INDEX IF NOT EXISTS scope_due ON scope (due_at, scope) WHERE due_at IS NOT NULL;

-- Canonical Step 4 unified host run & extension row tables (mirrors deploy/sql/0001_schema.sql:775-859,
-- excluding the cloud-dataplane-only task_events_wake trigger).
CREATE TABLE IF NOT EXISTS runs (
  tenant_id    text COLLATE "C" NOT NULL,
  id           text COLLATE "C" NOT NULL,
  installation text COLLATE "C" NOT NULL,
  agent        text COLLATE "C" NOT NULL,
  lane         text COLLATE "C" NOT NULL,
  queued_at    bigint,
  wake         bigint,
  ended        bigint,
  body         text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS queued_runs
  ON runs (tenant_id, installation, agent, lane, queued_at)
  WHERE queued_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS waking_runs
  ON runs (wake, tenant_id, id)
  WHERE wake IS NOT NULL;
CREATE INDEX IF NOT EXISTS ended_runs
  ON runs (ended, tenant_id, id)
  WHERE ended IS NOT NULL;

CREATE TABLE IF NOT EXISTS requests (
  tenant_id text COLLATE "C" NOT NULL,
  run       text COLLATE "C" NOT NULL,
  body      text NOT NULL,
  PRIMARY KEY (tenant_id, run)
);

CREATE TABLE IF NOT EXISTS queues (
  tenant_id    text COLLATE "C" NOT NULL,
  installation text COLLATE "C" NOT NULL,
  agent        text COLLATE "C" NOT NULL,
  lane         text COLLATE "C" NOT NULL,
  revision     bigint NOT NULL,
  last         bigint NOT NULL,
  holder       text COLLATE "C",
  PRIMARY KEY (tenant_id, installation, agent, lane)
);
CREATE INDEX IF NOT EXISTS held_queues
  ON queues (tenant_id, installation)
  WHERE holder IS NOT NULL;

CREATE OR REPLACE FUNCTION extension_row_approval_wake() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.area = 'approvals' THEN
      PERFORM pg_notify('byok_task_events_wake', md5(OLD.tenant_id || E'\\n' || OLD.key));
    END IF;
  ELSE
    IF NEW.area = 'approvals' THEN
      PERFORM pg_notify('byok_task_events_wake', md5(NEW.tenant_id || E'\\n' || NEW.key));
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TABLE IF NOT EXISTS extension_rows (
  tenant_id text COLLATE "C" NOT NULL,
  area      text COLLATE "C" NOT NULL,
  key       text COLLATE "C" NOT NULL,
  revision  bigint NOT NULL,
  wake      bigint,
  body      text NOT NULL,
  PRIMARY KEY (tenant_id, area, key)
);
CREATE INDEX IF NOT EXISTS waking_rows
  ON extension_rows (area, wake, tenant_id, key)
  WHERE wake IS NOT NULL;
DROP TRIGGER IF EXISTS task_events_wake ON extension_rows;
CREATE TRIGGER task_events_wake
  AFTER INSERT OR UPDATE OR DELETE ON extension_rows
  FOR EACH ROW
  EXECUTE FUNCTION extension_row_approval_wake();

CREATE TABLE IF NOT EXISTS extension_places (
  tenant_id text COLLATE "C" NOT NULL,
  area      text COLLATE "C" NOT NULL,
  name      text COLLATE "C" NOT NULL,
  grp       text COLLATE "C" NOT NULL,
  at        bigint NOT NULL,
  key       text COLLATE "C" NOT NULL,
  PRIMARY KEY (tenant_id, area, name, grp, at, key)
);
CREATE INDEX IF NOT EXISTS places_of_rows
  ON extension_places (tenant_id, area, key);

CREATE TABLE IF NOT EXISTS actions (
  tenant_id text COLLATE "C" NOT NULL,
  key       text COLLATE "C" NOT NULL,
  revision  bigint NOT NULL,
  wake      bigint,
  body      text NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
CREATE INDEX IF NOT EXISTS waking_actions
  ON actions (wake, tenant_id, key)
  WHERE wake IS NOT NULL;

CREATE TABLE IF NOT EXISTS command (
  scope     text   NOT NULL REFERENCES scope (scope),
  key       text   NOT NULL,
  ordinal   bigint NOT NULL CHECK (ordinal >= 0),
  evidence  text   NOT NULL,
  result    json   NOT NULL,
  root      text,
  PRIMARY KEY (scope, key),
  UNIQUE (scope, ordinal)
);
CREATE TABLE IF NOT EXISTS outbox (
  scope       text    NOT NULL REFERENCES scope (scope),
  key         text    NOT NULL,
  ordinal     bigint  NOT NULL CHECK (ordinal >= 0),
  kind        text    NOT NULL CHECK (kind IN ('projection', 'delivery', 'card', 'home', 'host_job')),
  -- The projection value. NULL for every other kind: the K8 entity or the occurrence is the content.
  body        json,
  -- The earliest time the sender looks at the row again: 0 when new, a lease while a send or call is in flight, then a
  -- backoff. For a delivery or a home operation it is an index only: the entity decides what to send.
  next_at     bigint  NOT NULL DEFAULT 0 CHECK (next_at >= 0),
  -- Projection send tries, connector call tries and Host job tries. Each try raises it under the scope lock before the
  -- call, and the settle write is fenced by it. Always 0 for a delivery and a home operation: their entity is the fence.
  tries       integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  last_error  text,
  -- Set once: the receiver confirmed the projection, the delivery reached 'accepted' or 'rejected', the card has its
  -- result or error, the home operation is 'applied' or 'failed', or the Host job concluded its occurrence.
  settled_at  bigint  CHECK (settled_at >= 0),
  CHECK ((kind = 'projection') = (body IS NOT NULL)),
  CHECK (kind IN ('projection', 'card', 'host_job') OR (tries = 0 AND last_error IS NULL)),
  PRIMARY KEY (scope, key),
  UNIQUE (scope, ordinal)
);
-- The sender scan: unsettled rows by due time, across scopes.
CREATE INDEX IF NOT EXISTS outbox_due ON outbox (next_at, scope, ordinal) WHERE settled_at IS NULL;
-- One row per Turn intent (#793 D2b) or Host intent (#955). Only operator intent compaction deletes a row (#793 S8), and it
-- writes the permanent intent tombstone (kind 'intent', hash(key)) in retired_identity in the same transaction: a row
-- deleted without it would let the same key freeze again under the same task id.
CREATE TABLE IF NOT EXISTS intent (
  scope          text    NOT NULL REFERENCES scope (scope),
  -- JSON.stringify(turn id), or of the Host intent key: one intent per key.
  key            text    NOT NULL,
  -- K4 taskId(key, generation), the task of the current generation. It is never updated.
  task_id        text    NOT NULL,
  -- K4 Intent.generation. H never retries (#793 D2d), so its own rows are generation 0. An imported row keeps its
  -- source generation (#975 D1), with the earlier ones in intent_execution.
  generation     integer NOT NULL CHECK (generation >= 0),
  -- The FIFO order, the K4 sequence.
  ordinal        bigint  NOT NULL CHECK (ordinal >= 0),
  -- K4 agentKey(scope, execution): one FIFO for each scope, device and Agent.
  agent          text    NOT NULL,
  -- K4 IntentInput.source, part of the intent identity. A promoted routine occurrence is an H intent with source 'routine'.
  source         text    NOT NULL CHECK (source IN ('user', 'bot', 'routine')),
  -- The Host intent handler name (#955). NULL for a Turn intent. Part of the intent identity.
  handler        text,
  -- K4 Intent.retryUntil: a superseded routine version stops its intent early (K4 routines.ts:162, :177, :193).
  retry_until    bigint  CHECK (retry_until >= 0),
  -- The frozen AgentExecutionInput.
  input          json    NOT NULL,
  -- K4 Intent.retry. H never retries (#793 D2d), so its own rows store K4's one-attempt policy: K4 opens a new
  -- generation only while attempts < maxAttempts (K4 core.ts reconcile), and validateRetry accepts maxAttempts 1 with
  -- no delays. An imported row keeps its source policy (#975 D5).
  retry          json    NOT NULL,
  wait_until     bigint  NOT NULL CHECK (wait_until >= 0),
  submission     text    NOT NULL CHECK (submission IN ('reserved', 'uncertain', 'delivered')),
  -- Submit tries. A row with tries = 0 never reached the SDK. Each try raises it, and every write
  -- after the SDK call is fenced with WHERE tries = $mine AND submission <> 'delivered'.
  tries          integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  -- The earliest time of the next submit try: a lease while a submitter is in flight, then a backoff.
  next_at        bigint  NOT NULL DEFAULT 0 CHECK (next_at >= 0),
  -- The last failed submit try, then the last refused terminal of a delivered row: '<code>: <message>' (#955). A
  -- diagnostic only: an owner switch does not move it (#975 D6).
  last_error     text,
  -- K4 Intent.preparationError: the code of the failure before any SDK call, as a sealed row with no sealed lane.
  preparation_error text,
  -- K4 Intent.memoryBlocked: { resume, reason }. H runs no Agent memory, so only an import writes it (#975 D3). NULL:
  -- not blocked.
  memory_blocked json,
  cancel_reason  text    CHECK (cancel_reason IN ('expired', 'cancelled')),
  conclusion     text    CHECK (conclusion IN ('succeeded', 'failed', 'declined', 'cancelled', 'expired', 'superseded')),
  -- K4 Execution.started: the SDK attempt has claimedExecutor or ownerDeviceId.
  started        boolean NOT NULL DEFAULT false,
  -- The last SDK attempt and the device terminal that the reconciliation read.
  attempt        json,
  terminal       json,
  -- The earliest time of the next readback (readDeviceTerminal, readTaskAttempt).
  reconcile_at   bigint  NOT NULL DEFAULT 0 CHECK (reconcile_at >= 0),
  CONSTRAINT intent_input_task CHECK ((input ->> 'taskId') = task_id),
  -- Pins task_id to K4 taskId(key, generation) = sha256(canonical([key, generation])); key is JSON.stringify(key).
  CONSTRAINT intent_stable_task CHECK (task_id = encode(sha256(convert_to('[' || key || ',' || generation || ']', 'UTF8')), 'hex')),
  PRIMARY KEY (scope, key),
  UNIQUE (scope, task_id),
  UNIQUE (scope, ordinal)
);
-- The FIFO head and the reconciliation read only unsettled rows.
CREATE INDEX IF NOT EXISTS intent_unsettled ON intent (scope, agent, ordinal) WHERE conclusion IS NULL;
-- The submit scan: unsettled, not delivered and not cancelled.
CREATE INDEX IF NOT EXISTS intent_due ON intent (next_at) WHERE conclusion IS NULL AND submission <> 'delivered' AND cancel_reason IS NULL;
-- The paged reconciliation scan: every tried row that has no conclusion, across scopes (#793 D2d).
CREATE INDEX IF NOT EXISTS intent_reconcile ON intent (reconcile_at, scope, key) WHERE conclusion IS NULL AND submission <> 'reserved';
-- The K4 execution facts of the earlier generations 0 to generation - 1 of an intent (#975 D1). H opens no generation
-- itself, so only an import writes these rows. The message receipt of each is the K8 accepted reply of its task id, as
-- for the current generation. Intent compaction deletes them with the intent.
CREATE TABLE IF NOT EXISTS intent_execution (
  scope       text    NOT NULL,
  key         text    NOT NULL,
  generation  integer NOT NULL CHECK (generation >= 0),
  -- K4 taskId(key, generation): a message for an earlier task is looked up by it.
  task_id     text    NOT NULL,
  submission  text    NOT NULL CHECK (submission IN ('uncertain', 'delivered')),
  started     boolean NOT NULL,
  attempt     json    NOT NULL,
  terminal    json    NOT NULL,
  CONSTRAINT intent_execution_task CHECK (task_id = encode(sha256(convert_to('[' || key || ',' || generation || ']', 'UTF8')), 'hex')),
  PRIMARY KEY (scope, key, generation),
  UNIQUE (scope, task_id),
  FOREIGN KEY (scope, key) REFERENCES intent (scope, key)
);
CREATE TABLE IF NOT EXISTS device_binding (
  scope          text    NOT NULL REFERENCES scope (scope),
  -- JSON.stringify(device id).
  device         text    NOT NULL,
  ordinal        bigint  NOT NULL CHECK (ordinal >= 0),
  -- §4.1 record shape: the mode that owns the device's orchestration. A device with no row is in the default mode L.
  mode           text    NOT NULL CHECK (mode IN ('L', 'H')),
  -- The owner revision. Every write that can create execution checks it, and each switch step raises it (#957).
  mode_revision  bigint  NOT NULL CHECK (mode_revision >= 1),
  -- Set once by revoke, in the same write that raises mode_revision. The row is kept as the tombstone.
  revoked_at     bigint  CHECK (revoked_at >= 0),
  -- The target mode while an owner switch away from H is open (§4.1, #957): H is frozen. NULL when no switch is open. H
  -- becomes the owner only through an import (#975), so no row switches toward H.
  switching      text    CHECK (switching = 'L'),
  CHECK (switching IS NULL OR switching <> mode),
  PRIMARY KEY (scope, device),
  UNIQUE (scope, ordinal)
);
CREATE TABLE IF NOT EXISTS routine (
  scope            text    NOT NULL REFERENCES scope (scope),
  -- JSON.stringify(routine id).
  id               text    NOT NULL,
  -- Insertion order. L passes the routines in this order into the frozen instruction and the schema routine ids.
  ordinal          bigint  NOT NULL CHECK (ordinal >= 0),
  definition       json    NOT NULL,
  -- The staged next version (updateRoutine). It replaces \`definition\` when the switch is due.
  pending          json,
  lifecycle        text    NOT NULL CHECK (lifecycle IN ('active', 'paused', 'completed')),
  -- Computed with the K4 nextWake rule (K4 routines.ts:28-37). It reaches the ContextPack.
  status           text    NOT NULL CHECK (status IN ('ok', 'schedule_retrying', 'no_occurrence_within_horizon', 'calendar_error')),
  -- The next planned slot time. NULL: no slot within the horizon.
  next_at          bigint  CHECK (next_at >= 0),
  calendar_errors  json,
  -- The routine scheduler's backoff after a fenced or failed fire (#794 H1): no pass fires the routine before this time.
  -- It holds only for the slot it was set on: the write that moves \`next_at\` clears it.
  retry_at         bigint  CHECK (retry_at >= 0),
  -- K4 Routine.scheduleRetryAt, scheduleRetryCount and lastError: K4's pacing of a slot past the SDK's furthest wake.
  -- The K4 rules that H runs on the routine slice keep them, and lastError is never cleared (#975 D2).
  schedule_retry_at    bigint  CHECK (schedule_retry_at >= 0),
  schedule_retry_count integer CHECK (schedule_retry_count >= 1),
  last_error       json,
  PRIMARY KEY (scope, id),
  UNIQUE (scope, ordinal)
);
CREATE INDEX IF NOT EXISTS routine_due ON routine (next_at) WHERE lifecycle = 'active' AND next_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS occurrence (
  scope                text    NOT NULL REFERENCES scope (scope),
  -- The JSON text of the K4 occurrence key, a SHA-256 hex digest. Its intent key is always \`occurrence:<key>\` (K4 routines.ts:174, :188).
  key                  text    NOT NULL,
  ordinal              bigint  NOT NULL CHECK (ordinal >= 0),
  routine_id           text    NOT NULL,
  definition_version   integer NOT NULL CHECK (definition_version >= 1),
  trigger_kind         text    NOT NULL CHECK (trigger_kind IN ('scheduled', 'catch_up')),
  planned_at           bigint  NOT NULL CHECK (planned_at >= 0),
  recorded_at          bigint  NOT NULL CHECK (recorded_at >= 0),
  next_at              bigint  CHECK (next_at >= 0),
  -- K4 hook.executionSuperseded.
  execution_superseded boolean NOT NULL DEFAULT false,
  -- K4 occurrence.job without its attempts (outbox.tries counts them): {} while pending, { summary } once done.
  -- NULL for a Bot routine occurrence.
  job                  json,
  -- Only for an occurrence that the Host concludes with no intent. A promoted occurrence reads its intent's conclusion.
  conclusion           text    CHECK (conclusion IN ('succeeded', 'failed', 'declined', 'cancelled', 'expired', 'superseded')),
  -- K4 Occurrence.slotReplayCount: the redelivered wakes of its slot. H records each slot once, so only an import writes
  -- it (#975 D5). NULL: no replay.
  slot_replay_count    integer CHECK (slot_replay_count >= 1),
  PRIMARY KEY (scope, key),
  UNIQUE (scope, ordinal),
  -- The replay guard of one slot, in place of the K4 \`slots\` map (K4 routines.ts:125, :180).
  UNIQUE (scope, routine_id, definition_version, planned_at),
  FOREIGN KEY (scope, routine_id) REFERENCES routine (scope, id)
);
CREATE INDEX IF NOT EXISTS occurrence_open ON occurrence (scope, routine_id) WHERE conclusion IS NULL;
-- Tombstones in the K4 scheme (K4 host_retired_identity, #975), so an owner switch moves them as they are.
CREATE TABLE IF NOT EXISTS retired_identity (
  scope       text   NOT NULL REFERENCES scope (scope),
  -- 'row': a K8 row that retention retired. 'intent': a compacted intent (#793 S8). 'slot' and 'application': K4's routine
  -- slot and applied outcome tombstones, which H itself never writes.
  kind        text   NOT NULL CHECK (kind IN ('row', 'intent', 'slot', 'application')),
  -- A K4 digest: hash([namespace, id]) for a row, hash(key) (the K4 intent id) for an intent.
  identity    text   NOT NULL,
  -- NULL: permanent. Every tombstone H writes is permanent.
  expires_at  bigint CHECK (expires_at >= 0),
  PRIMARY KEY (scope, kind, identity)
);
CREATE TABLE IF NOT EXISTS archived_row (
  scope       text   NOT NULL REFERENCES scope (scope),
  namespace   text   NOT NULL,
  -- JSON.stringify(row id). Code checks the K4 namespace and id limits (K4 ledger.ts:52-58) on the raw values.
  id          text   NOT NULL,
  body        json   NOT NULL,
  expires_at  bigint CHECK (expires_at >= 0),
  PRIMARY KEY (scope, namespace, id)
);
CREATE INDEX IF NOT EXISTS archived_row_expiry ON archived_row (scope, namespace, expires_at) WHERE expires_at IS NOT NULL;
`;
