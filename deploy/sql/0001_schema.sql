-- 0001_schema.sql: the schema of a new Host database.
--
-- It refuses a database that has other tables: nothing of an older release is
-- carried over, and nothing in it is touched.

DO $$
DECLARE
  existing_rel text;
BEGIN
  SELECT c.relname
    INTO existing_rel
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = current_schema()
     AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
     AND c.relname <> 'byok_schema_migration'
   ORDER BY c.relname
   LIMIT 1;
  IF existing_rel IS NOT NULL THEN
    RAISE EXCEPTION '0001_schema: fresh empty database required; existing relation % found in schema %',
      existing_rel, current_schema();
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Wire epoch & tenant erasure control
-- ---------------------------------------------------------------------------

-- `generation` counts the schemas of one epoch that start on a new database.
-- The schemas up to 0.57 have no such column.
CREATE TABLE byok_wire_epoch (
  singleton boolean DEFAULT true NOT NULL PRIMARY KEY,
  epoch integer NOT NULL,
  generation integer NOT NULL,
  CONSTRAINT byok_wire_epoch_singleton_check CHECK (singleton)
);

INSERT INTO byok_wire_epoch (singleton, epoch, generation) VALUES (true, 10, 1);

CREATE TABLE tenant_erasure_operation (
  tenant_id text NOT NULL,
  operation_id text NOT NULL,
  state text NOT NULL,
  revision bigint DEFAULT 0 NOT NULL,
  lease_token text,
  lease_expires_at timestamp with time zone,
  r2_cursor text,
  r2_complete boolean DEFAULT false NOT NULL,
  sql_table_index integer DEFAULT 0 NOT NULL,
  r2_objects_deleted bigint DEFAULT 0 NOT NULL,
  sql_rows_deleted bigint DEFAULT 0 NOT NULL,
  started_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  completed_at timestamp with time zone,
  last_error_code text,
  PRIMARY KEY (tenant_id, operation_id),
  CONSTRAINT tenant_erasure_operation_completed_receipt CHECK (
    ((state = 'running'::text) AND (completed_at IS NULL))
    OR ((state = 'completed'::text) AND (completed_at IS NOT NULL) AND r2_complete)
  ),
  CONSTRAINT tenant_erasure_operation_counters_nonnegative CHECK (
    (r2_objects_deleted >= 0) AND (sql_rows_deleted >= 0)
  ),
  CONSTRAINT tenant_erasure_operation_revision_nonnegative CHECK (revision >= 0),
  CONSTRAINT tenant_erasure_operation_sql_table_index_nonnegative CHECK (sql_table_index >= 0),
  CONSTRAINT tenant_erasure_operation_state CHECK (state = ANY (ARRAY['running'::text, 'completed'::text]))
);

CREATE UNIQUE INDEX tenant_erasure_operation_one_running
  ON tenant_erasure_operation (tenant_id) WHERE (state = 'running'::text);

CREATE INDEX tenant_erasure_operation_readback
  ON tenant_erasure_operation (tenant_id, state, updated_at);

-- ---------------------------------------------------------------------------
-- Auth, device enrollment, presence & receipts
-- ---------------------------------------------------------------------------

CREATE TABLE device (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  product_id text NOT NULL,
  device_name text NOT NULL,
  device_public_key text NOT NULL,
  revoked boolean DEFAULT false NOT NULL,
  proof_key_id text NOT NULL,
  proof_key_epoch integer NOT NULL,
  capabilities jsonb,
  machine_id text,
  harnesses jsonb,
  revoked_cause text,
  PRIMARY KEY (tenant_id, device_id),
  CONSTRAINT device_device_id_key UNIQUE (device_id),
  CONSTRAINT device_capabilities_shape CHECK ((capabilities IS NULL) OR (jsonb_typeof(capabilities) = 'array'::text)),
  CONSTRAINT device_machine_id_shape CHECK ((machine_id IS NULL) OR (machine_id ~ '^[0-9a-f]{64}$'::text)),
  CONSTRAINT device_proof_key_epoch_nonnegative CHECK (proof_key_epoch >= 0),
  CONSTRAINT device_revoked_with_cause CHECK (revoked = (revoked_cause IS NOT NULL))
);

CREATE INDEX device_revoked_idx ON device (tenant_id, device_id) WHERE revoked;

CREATE UNIQUE INDEX device_active_machine_key
  ON device (tenant_id, product_id, machine_id) WHERE ((machine_id IS NOT NULL) AND (NOT revoked));

CREATE TABLE pairing_code (
  code text NOT NULL PRIMARY KEY,
  tenant_id text NOT NULL,
  product_id text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  redeemed_at timestamp with time zone
);

CREATE TABLE auth_nonce (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  nonce text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  used boolean DEFAULT false NOT NULL,
  PRIMARY KEY (tenant_id, device_id, nonce)
);

CREATE TABLE access_token (
  tenant_id text NOT NULL,
  hash bytea NOT NULL,
  device_id text NOT NULL,
  expires_at bigint NOT NULL,
  PRIMARY KEY (tenant_id, hash),
  CONSTRAINT access_token_hash_bytes CHECK (octet_length(hash) = 32)
);
CREATE INDEX access_token_hash_idx ON access_token (hash);
CREATE INDEX access_token_device_idx ON access_token (tenant_id, device_id);
CREATE INDEX access_token_expires_idx ON access_token (tenant_id, expires_at);

CREATE TABLE device_assertion_replay (
  tenant_id text NOT NULL,
  issuer text NOT NULL,
  product_id text NOT NULL,
  device_id text NOT NULL,
  audience text NOT NULL,
  jti text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  consumed_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
  schema text NOT NULL,
  PRIMARY KEY (tenant_id, issuer, product_id, device_id, audience, schema, jti),
  CONSTRAINT device_assertion_replay_schema_shape CHECK (
    schema = ANY (ARRAY['byok-device-assertion-v1'::text, 'byok-task-assertion-v1'::text])
  )
);

CREATE INDEX device_assertion_replay_expiry_idx
  ON device_assertion_replay (expires_at);

CREATE TABLE device_presence (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  level text NOT NULL,
  detail text,
  observed_at text NOT NULL,
  expires_at text NOT NULL,
  configured_toolsets jsonb,
  client_version text,
  protocol_versions jsonb,
  harnesses jsonb,
  runtime_unavailable jsonb,
  PRIMARY KEY (tenant_id, device_id),
  CONSTRAINT device_presence_configured_toolsets_shape CHECK (
    (configured_toolsets IS NULL)
    OR ((jsonb_typeof(configured_toolsets) = 'array'::text) AND (jsonb_array_length(configured_toolsets) <= 64))
  ),
  CONSTRAINT device_presence_harnesses_shape CHECK (
    (harnesses IS NULL) OR (jsonb_typeof(harnesses) = 'array'::text)
  ),
  CONSTRAINT device_presence_protocol_versions_shape CHECK (
    (protocol_versions IS NULL) OR (jsonb_typeof(protocol_versions) = 'array'::text)
  ),
  CONSTRAINT device_presence_runtime_unavailable_shape CHECK (
    (runtime_unavailable IS NULL) OR (jsonb_typeof(runtime_unavailable) = 'array'::text)
  )
);

CREATE TABLE device_request_receipts (
  tenant_id text NOT NULL,
  key text NOT NULL,
  body text NOT NULL,
  recorded_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE proof_request_receipt (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  request_id text NOT NULL,
  operation text NOT NULL,
  resource text NOT NULL,
  body_sha256 text NOT NULL,
  body_size bigint NOT NULL,
  response_status integer NOT NULL,
  response_body text NOT NULL,
  recorded_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, device_id, request_id),
  CONSTRAINT proof_request_receipt_body_size_nonnegative CHECK (body_size >= 0),
  CONSTRAINT proof_request_receipt_status_range CHECK ((response_status >= 100) AND (response_status <= 599))
);

CREATE INDEX proof_request_receipt_recorded_idx
  ON proof_request_receipt (tenant_id, recorded_at);

-- ---------------------------------------------------------------------------
-- Board & attested truth
-- ---------------------------------------------------------------------------

CREATE TABLE tenant_stream (
  tenant_id text NOT NULL PRIMARY KEY,
  board_seq bigint DEFAULT 0 NOT NULL
);

CREATE TABLE board_item (
  tenant_id text NOT NULL,
  item_id text NOT NULL,
  channel text NOT NULL,
  title text NOT NULL,
  status text NOT NULL,
  holder_id text,
  held_since text,
  board_seq bigint NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (tenant_id, item_id)
);

CREATE INDEX board_item_feed_idx
  ON board_item (tenant_id, board_seq);

CREATE TABLE attested_record (
  tenant_id text NOT NULL,
  kind text NOT NULL,
  subject_id text NOT NULL,
  rev integer NOT NULL,
  content_hash text NOT NULL,
  byte_size bigint NOT NULL,
  body_kind text NOT NULL,
  body_inline text,
  body_object_hash text,
  label text,
  request_id text,
  written_at text NOT NULL,
  PRIMARY KEY (tenant_id, kind, subject_id)
);

-- ---------------------------------------------------------------------------
-- Message drafts
-- ---------------------------------------------------------------------------

CREATE TABLE agent_message_draft (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  device_id text NOT NULL,
  agent_ref jsonb NOT NULL,
  revision bigint NOT NULL,
  text text NOT NULL,
  byte_count integer NOT NULL,
  state text NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT agent_message_draft_byte_count_check CHECK (byte_count >= 0),
  CONSTRAINT agent_message_draft_revision_check CHECK (revision >= 1),
  CONSTRAINT agent_message_draft_state_check CHECK (state = ANY (ARRAY['open'::text, 'overflow'::text, 'gap'::text]))
);

CREATE INDEX agent_message_draft_expiry
  ON agent_message_draft (expires_at);

-- ---------------------------------------------------------------------------
-- Objects & quota
-- ---------------------------------------------------------------------------

CREATE TABLE object_manifest (
  tenant_id text NOT NULL,
  hash text NOT NULL,
  byte_size bigint NOT NULL,
  state text NOT NULL,
  ref_count integer DEFAULT 0 NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  delete_pending_at text,
  gc_accounted_bytes bigint,
  gc_accounted_object boolean,
  PRIMARY KEY (tenant_id, hash),
  CONSTRAINT object_manifest_gc_accounted_nonnegative CHECK (
    (gc_accounted_bytes IS NULL) OR (gc_accounted_bytes >= 0)
  )
);

CREATE INDEX object_manifest_gc_candidate_idx
  ON object_manifest (tenant_id, state, updated_at, hash) WHERE (ref_count = 0);

CREATE INDEX object_manifest_state_idx
  ON object_manifest (tenant_id, state, delete_pending_at);

CREATE TABLE object_reference (
  tenant_id text NOT NULL,
  hash text NOT NULL,
  ref_kind text NOT NULL,
  ref_id text NOT NULL,
  content_type text,
  created_at text NOT NULL,
  PRIMARY KEY (tenant_id, hash, ref_kind, ref_id)
);

CREATE INDEX object_reference_owner_idx ON object_reference (tenant_id, ref_kind, ref_id);

CREATE TABLE storage_entitlement (
  tenant_id text NOT NULL PRIMARY KEY,
  version bigint NOT NULL,
  hard_limit_bytes bigint NOT NULL,
  max_object_bytes bigint NOT NULL,
  max_inline_bytes bigint NOT NULL,
  downgrade_grace_until text
);

CREATE TABLE storage_reservation (
  tenant_id text NOT NULL,
  reservation_id text NOT NULL,
  state text NOT NULL,
  kind text NOT NULL,
  expected_bytes bigint NOT NULL,
  content_hash text NOT NULL,
  content_type text NOT NULL,
  created_at text NOT NULL,
  expires_at text NOT NULL,
  settled_at text,
  deduplicated boolean DEFAULT false NOT NULL,
  PRIMARY KEY (tenant_id, reservation_id)
);

CREATE INDEX storage_reservation_hash_idx
  ON storage_reservation (tenant_id, content_hash, state);

CREATE INDEX storage_reservation_state_idx
  ON storage_reservation (tenant_id, state, expires_at);

CREATE TABLE storage_usage (
  tenant_id text NOT NULL PRIMARY KEY,
  committed_object_bytes bigint DEFAULT 0 NOT NULL,
  committed_inline_bytes bigint DEFAULT 0 NOT NULL,
  object_count bigint DEFAULT 0 NOT NULL,
  updated_at text NOT NULL
);

CREATE TABLE gc_cursor (
  tenant_id text NOT NULL,
  cursor_kind text NOT NULL,
  cursor_value text,
  updated_at text NOT NULL,
  PRIMARY KEY (tenant_id, cursor_kind)
);

-- ---------------------------------------------------------------------------
-- E2EE member & scope
-- ---------------------------------------------------------------------------

CREATE TABLE e2ee_member_key (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  member_id text NOT NULL,
  bundle text NOT NULL,
  PRIMARY KEY (tenant_id, device_id),
  CONSTRAINT e2ee_member_key_tenant_id_member_id_key UNIQUE (tenant_id, member_id)
);

CREATE TABLE e2ee_member_chain_entry (
  tenant_id text NOT NULL,
  seq bigint NOT NULL,
  entry text NOT NULL,
  PRIMARY KEY (tenant_id, seq),
  CONSTRAINT e2ee_member_chain_entry_seq_check CHECK (seq > 0)
);

CREATE TABLE e2ee_member_kem_floor (
  tenant_id text NOT NULL,
  member_id text NOT NULL,
  kem_epoch bigint NOT NULL,
  chain_seq bigint NOT NULL,
  PRIMARY KEY (tenant_id, member_id),
  CONSTRAINT e2ee_member_kem_floor_chain_seq_check CHECK (chain_seq > 0),
  CONSTRAINT e2ee_member_kem_floor_kem_epoch_check CHECK (kem_epoch > 0)
);

CREATE TABLE e2ee_pairing_mac (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  kind text NOT NULL,
  body text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, device_id, kind),
  CONSTRAINT e2ee_pairing_mac_kind_check CHECK (kind = ANY (ARRAY['device'::text, 'client'::text]))
);

CREATE TABLE e2ee_scope_epoch (
  tenant_id text NOT NULL,
  scope_id text NOT NULL,
  epoch bigint NOT NULL,
  key_id text NOT NULL,
  PRIMARY KEY (tenant_id, scope_id, epoch),
  CONSTRAINT e2ee_scope_epoch_epoch_check CHECK (epoch > 0)
);

CREATE TABLE e2ee_scope_key_package (
  tenant_id text NOT NULL,
  scope_id text NOT NULL,
  epoch bigint NOT NULL,
  recipient text NOT NULL,
  key_id text NOT NULL,
  sender text NOT NULL,
  package text NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, scope_id, epoch, recipient),
  CONSTRAINT e2ee_scope_key_package_epoch_check CHECK (epoch > 0),
  CONSTRAINT e2ee_scope_key_package_tenant_id_scope_id_epoch_fkey
    FOREIGN KEY (tenant_id, scope_id, epoch) REFERENCES e2ee_scope_epoch (tenant_id, scope_id, epoch)
);

CREATE INDEX e2ee_scope_key_package_own_epoch
  ON e2ee_scope_key_package (tenant_id, scope_id, recipient, epoch);

CREATE INDEX e2ee_scope_key_package_recipient
  ON e2ee_scope_key_package (tenant_id, recipient);

CREATE TABLE e2ee_scope_shred (
  tenant_id text NOT NULL,
  scope_id text NOT NULL,
  chain_seq bigint NOT NULL,
  PRIMARY KEY (tenant_id, scope_id),
  CONSTRAINT e2ee_scope_shred_chain_seq_check CHECK (chain_seq > 0)
);

-- ---------------------------------------------------------------------------
-- Runs and the rows of extensions, with the names of byok-rust. Each table has
-- the tenant, so that the erasure of a tenant finds its rows.
-- ---------------------------------------------------------------------------

CREATE TABLE runs (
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

CREATE UNIQUE INDEX queued_runs
  ON runs (tenant_id, installation, agent, lane, queued_at) WHERE (queued_at IS NOT NULL);

CREATE INDEX waking_runs
  ON runs (wake, tenant_id, id) WHERE (wake IS NOT NULL);

CREATE INDEX ended_runs
  ON runs (ended, tenant_id, id) WHERE (ended IS NOT NULL);

CREATE TABLE requests (
  tenant_id text COLLATE "C" NOT NULL,
  run       text COLLATE "C" NOT NULL,
  body      text NOT NULL,
  PRIMARY KEY (tenant_id, run)
);

CREATE TABLE queues (
  tenant_id    text COLLATE "C" NOT NULL,
  installation text COLLATE "C" NOT NULL,
  agent        text COLLATE "C" NOT NULL,
  lane         text COLLATE "C" NOT NULL,
  revision     bigint NOT NULL,
  last         bigint NOT NULL,
  holder       text COLLATE "C",
  PRIMARY KEY (tenant_id, installation, agent, lane)
);

CREATE INDEX held_queues
  ON queues (tenant_id, installation) WHERE (holder IS NOT NULL);

-- What each installation still has to be told, as references, and the last sequence number that it got.
CREATE TABLE mailbox (
  tenant_id    text COLLATE "C" NOT NULL,
  installation text COLLATE "C" NOT NULL,
  seq          bigint NOT NULL,
  attempt      text COLLATE "C",
  body         text NOT NULL,
  PRIMARY KEY (tenant_id, installation, seq)
);

CREATE INDEX messages_of_attempts
  ON mailbox (tenant_id, attempt) WHERE (attempt IS NOT NULL);

CREATE INDEX messages_without_attempt
  ON mailbox (tenant_id, installation, seq) WHERE (attempt IS NULL);

CREATE TABLE streams (
  tenant_id     text COLLATE "C" NOT NULL,
  installation  text COLLATE "C" NOT NULL,
  last_seq      bigint NOT NULL,
  delivered_seq bigint DEFAULT 0 NOT NULL,
  PRIMARY KEY (tenant_id, installation)
);

CREATE TABLE extension_rows (
  tenant_id text COLLATE "C" NOT NULL,
  area      text COLLATE "C" NOT NULL,
  key       text COLLATE "C" NOT NULL,
  revision  bigint NOT NULL,
  wake      bigint,
  body      text NOT NULL,
  PRIMARY KEY (tenant_id, area, key)
);

CREATE INDEX waking_rows
  ON extension_rows (area, wake, tenant_id, key) WHERE (wake IS NOT NULL);

CREATE TABLE extension_places (
  tenant_id text COLLATE "C" NOT NULL,
  area      text COLLATE "C" NOT NULL,
  name      text COLLATE "C" NOT NULL,
  grp       text COLLATE "C" NOT NULL,
  at        bigint NOT NULL,
  key       text COLLATE "C" NOT NULL,
  PRIMARY KEY (tenant_id, area, name, grp, at, key)
);

CREATE INDEX places_of_rows
  ON extension_places (tenant_id, area, key);
