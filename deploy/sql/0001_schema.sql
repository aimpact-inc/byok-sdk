-- 0001_schema.sql — Fresh empty-DB baseline schema for Stage D (wire v9).
--
-- Fail closed on any pre-existing database: Stage D schema cutover starts on
-- an empty database with zero in-place legacy migrations.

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
-- Trigger functions
-- ---------------------------------------------------------------------------

CREATE FUNCTION outbox_mailbox_wake() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  PERFORM pg_notify('byok_mailbox_wake', md5(NEW.tenant_id || E'\n' || NEW.device_id));
  RETURN NULL;
END;
$$;

CREATE FUNCTION task_events_wake() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_notify('byok_task_events_wake', md5(OLD.tenant_id || E'\n' || OLD.task_id));
  ELSE
    PERFORM pg_notify('byok_task_events_wake', md5(NEW.tenant_id || E'\n' || NEW.task_id));
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION extension_row_approval_wake() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.area = 'approvals' THEN
      PERFORM pg_notify('byok_task_events_wake', md5(OLD.tenant_id || E'\n' || OLD.key));
    END IF;
  ELSE
    IF NEW.area = 'approvals' THEN
      PERFORM pg_notify('byok_task_events_wake', md5(NEW.tenant_id || E'\n' || NEW.key));
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Wire epoch & tenant erasure control
-- ---------------------------------------------------------------------------

CREATE TABLE byok_wire_epoch (
  singleton boolean DEFAULT true NOT NULL PRIMARY KEY,
  epoch integer NOT NULL,
  CONSTRAINT byok_wire_epoch_singleton_check CHECK (singleton)
);

INSERT INTO byok_wire_epoch (singleton, epoch) VALUES (true, 9);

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

CREATE TABLE inbound_dedup (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  envelope_id text NOT NULL,
  recorded_seq bigserial NOT NULL,
  agent_id text DEFAULT ''::text NOT NULL,
  agent_profile_revision text DEFAULT ''::text NOT NULL,
  PRIMARY KEY (tenant_id, device_id, agent_id, agent_profile_revision, envelope_id),
  CONSTRAINT inbound_dedup_agent_scope_shape CHECK (
    ((agent_id = ''::text) AND (agent_profile_revision = ''::text))
    OR (
      (octet_length(agent_id) >= 1) AND (octet_length(agent_id) <= 160)
      AND (octet_length(agent_profile_revision) >= 1) AND (octet_length(agent_profile_revision) <= 160)
      AND (agent_id !~ '[[:cntrl:]]'::text)
      AND (agent_profile_revision !~ '[[:cntrl:]]'::text)
    )
  )
);

CREATE INDEX inbound_dedup_reclaim_idx
  ON inbound_dedup (tenant_id, device_id, agent_id, agent_profile_revision, recorded_seq);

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
-- Mailbox, board & attested truth
-- ---------------------------------------------------------------------------

CREATE TABLE device_stream (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  next_seq bigint DEFAULT 1 NOT NULL,
  acked_seq bigint DEFAULT 0 NOT NULL,
  acked_at text,
  delivered_seq bigint DEFAULT 0 NOT NULL,
  closed_at text,
  closed_cause text,
  PRIMARY KEY (tenant_id, device_id),
  CONSTRAINT device_stream_ack_within_delivery CHECK (acked_seq <= delivered_seq),
  CONSTRAINT device_stream_closed_cause_check CHECK (
    closed_cause = ANY (ARRAY['device_revoked'::text, 'device_superseded'::text])
  ),
  CONSTRAINT device_stream_closed_pair CHECK ((closed_at IS NULL) = (closed_cause IS NULL)),
  CONSTRAINT device_stream_delivery_nonnegative CHECK (delivered_seq >= 0)
);

CREATE TABLE outbox (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  seq bigint NOT NULL,
  message_id text NOT NULL,
  body text NOT NULL,
  body_hash text NOT NULL,
  byte_size bigint NOT NULL,
  state text NOT NULL,
  appended_at text NOT NULL,
  replay_source_seq bigint,
  PRIMARY KEY (tenant_id, device_id, seq),
  CONSTRAINT outbox_tenant_device_message_key UNIQUE (tenant_id, device_id, message_id)
);

CREATE INDEX outbox_retention_idx
  ON outbox (tenant_id, device_id, state, appended_at);

CREATE INDEX outbox_tenant_pending_bytes_idx
  ON outbox (tenant_id) INCLUDE (byte_size) WHERE (state = 'pending'::text);

CREATE TRIGGER outbox_mailbox_wake
  AFTER INSERT ON outbox
  FOR EACH ROW
  WHEN (NEW.state = 'pending'::text)
  EXECUTE FUNCTION outbox_mailbox_wake();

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
-- Tasks, admissions, drafts, steer refusals, egress & SaaS Host
-- ---------------------------------------------------------------------------

CREATE TABLE task (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  device_id text NOT NULL,
  owner_device_id text,
  status text NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  cancel_requested_at timestamp with time zone,
  cancel_reason text,
  cancel_message_id text,
  agent_id text NOT NULL,
  agent_profile_revision text NOT NULL,
  terminal_cause text,
  settlement_kind text,
  claimed_runtime_capabilities jsonb,
  claimed_harness_id text,
  offered_at timestamp with time zone,
  claimed_at timestamp with time zone,
  first_output_at timestamp with time zone,
  terminal_at timestamp with time zone,
  archive_after timestamp with time zone,
  archived_at timestamp with time zone,
  archive_settled_at timestamp with time zone,
  PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT task_settlement_kind_check CHECK (
    settlement_kind IS NULL OR settlement_kind = ANY (ARRAY['installation'::text, 'host'::text, 'retired'::text])
  ),
  CONSTRAINT task_agent_ref_bounded CHECK (
    (octet_length(agent_id) >= 1) AND (octet_length(agent_id) <= 160)
    AND (octet_length(agent_profile_revision) >= 1) AND (octet_length(agent_profile_revision) <= 160)
    AND (POSITION('/'::text IN agent_id) = 0)
    AND (POSITION('\'::text IN agent_id) = 0)
    AND (POSITION(':'::text IN agent_id) = 0)
    AND (agent_id !~ '[<>"|?*]'::text)
    AND (agent_id <> ALL (ARRAY['.'::text, '..'::text]))
    AND (agent_id !~ '[. ]$'::text)
    AND (lower(split_part(agent_id, '.'::text, 1)) !~ '^(con|prn|aux|nul|com[1-9]|lpt[1-9])$'::text)
    AND (agent_id !~ '[[:cntrl:]]'::text)
    AND (agent_profile_revision !~ '[[:cntrl:]]'::text)
  ),
  CONSTRAINT task_agent_ref_pair CHECK ((agent_id IS NULL) = (agent_profile_revision IS NULL)),
  CONSTRAINT task_claimed_executor_present CHECK ((owner_device_id IS NULL) = (claimed_harness_id IS NULL))
);

CREATE INDEX task_archive_eligible_idx
  ON task (tenant_id, archive_after, task_id)
  WHERE ((archived_at IS NULL) AND (archive_after IS NOT NULL));

CREATE INDEX task_archive_unsettled_idx
  ON task (tenant_id, task_id)
  WHERE ((archived_at IS NOT NULL) AND (archive_settled_at IS NULL));

CREATE TRIGGER task_events_wake
  AFTER INSERT OR UPDATE OR DELETE ON task
  FOR EACH ROW
  EXECUTE FUNCTION task_events_wake();

CREATE TABLE agent_message_admission (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  task_id text NOT NULL,
  message_id text NOT NULL,
  payload_body text NOT NULL,
  terminal_body text,
  PRIMARY KEY (tenant_id, device_id, task_id),
  CONSTRAINT agent_message_admission_tenant_id_task_id_fkey
    FOREIGN KEY (tenant_id, task_id) REFERENCES task (tenant_id, task_id) ON DELETE CASCADE
);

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

CREATE TABLE task_steer_refusal (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  steer_message_id text NOT NULL,
  reason text NOT NULL,
  device_id text NOT NULL,
  recorded_at timestamp with time zone NOT NULL,
  revision integer NOT NULL,
  PRIMARY KEY (tenant_id, task_id, steer_message_id),
  CONSTRAINT task_steer_refusal_revision_key UNIQUE (tenant_id, task_id, revision),
  CONSTRAINT task_steer_refusal_revision_check CHECK (revision > 0)
);

CREATE TRIGGER task_events_wake
  AFTER INSERT OR UPDATE OR DELETE ON task_steer_refusal
  FOR EACH ROW
  EXECUTE FUNCTION task_events_wake();

CREATE TABLE agent_egress_event (
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  event_id uuid NOT NULL,
  agent_id text NOT NULL,
  agent_profile_revision text NOT NULL,
  session_ref text NOT NULL,
  policy_revision text NOT NULL,
  cursor bigint NOT NULL,
  payload_json jsonb NOT NULL,
  content_hash text NOT NULL,
  byte_count integer NOT NULL,
  receipt_id uuid NOT NULL,
  recorded_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, device_id, agent_id, agent_profile_revision, event_id),
  CONSTRAINT agent_egress_event_agent_ref_bounded CHECK (
    (octet_length(agent_id) >= 1) AND (octet_length(agent_id) <= 160)
    AND (octet_length(agent_profile_revision) >= 1) AND (octet_length(agent_profile_revision) <= 160)
    AND (agent_id !~ '[[:cntrl:]]'::text)
    AND (agent_profile_revision !~ '[[:cntrl:]]'::text)
  ),
  CONSTRAINT agent_egress_event_byte_count CHECK ((byte_count >= 0) AND (byte_count <= 262144)),
  CONSTRAINT agent_egress_event_cursor_positive CHECK ((cursor > 0) AND (cursor <= 2147483647)),
  CONSTRAINT agent_egress_event_hash_shape CHECK (content_hash ~ '^sha256:[a-f0-9]{64}$'::text),
  CONSTRAINT agent_egress_event_policy_bounded CHECK (
    (octet_length(policy_revision) >= 1) AND (octet_length(policy_revision) <= 160)
    AND (policy_revision !~ '[[:cntrl:]]'::text)
  ),
  CONSTRAINT agent_egress_event_session_bounded CHECK (
    (octet_length(session_ref) >= 1) AND (octet_length(session_ref) <= 512)
    AND (session_ref !~ '[[:cntrl:]]'::text)
  )
);

CREATE INDEX agent_egress_event_cursor_idx
  ON agent_egress_event (tenant_id, device_id, agent_id, agent_profile_revision, session_ref, cursor);

CREATE TABLE saas_host_capability_grant (
  tenant_id text NOT NULL,
  declaration_id text NOT NULL,
  enabled boolean NOT NULL,
  allowed_actors jsonb NOT NULL,
  granted_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, declaration_id),
  CONSTRAINT saas_host_capability_grant_actors_shape CHECK (
    (jsonb_typeof(allowed_actors) = 'array'::text) AND (jsonb_array_length(allowed_actors) > 0)
  )
);

CREATE TABLE saas_host_execution_receipt (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  declaration_id text NOT NULL,
  device_id text NOT NULL,
  account_id text,
  account_label text,
  status text NOT NULL,
  result_body_kind text NOT NULL,
  result_json jsonb,
  result_object_hash text,
  result_byte_size bigint,
  recorded_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT saas_host_execution_receipt_result_form CHECK (
    ((result_body_kind = 'none'::text) AND (result_json IS NULL) AND (result_object_hash IS NULL) AND (result_byte_size IS NULL))
    OR (
      (status = ANY (ARRAY['complete'::text, 'failed'::text, 'cancelled'::text]))
      AND (
        ((result_body_kind = 'inline'::text) AND (result_json IS NOT NULL) AND (result_object_hash IS NULL) AND (result_byte_size IS NOT NULL) AND (result_byte_size >= 0))
        OR ((result_body_kind = 'object'::text) AND (result_json IS NULL) AND (result_object_hash ~ '^sha256:[0-9a-f]{64}$'::text) AND (result_byte_size IS NOT NULL) AND (result_byte_size >= 0))
      )
    )
  ),
  CONSTRAINT saas_host_execution_receipt_status_check CHECK (
    status = ANY (ARRAY['offered'::text, 'complete'::text, 'failed'::text, 'cancelled'::text])
  )
);

CREATE INDEX saas_host_execution_receipt_tenant_decl_status_idx
  ON saas_host_execution_receipt (tenant_id, declaration_id, status);

CREATE TABLE saas_host_task_ownership (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  declaration_id text,
  device_id text,
  account_id text,
  account_label text,
  claimed_at timestamp with time zone NOT NULL,
  cancel_requested_at timestamp with time zone,
  cancel_reason text,
  PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT saas_host_task_ownership_cancel_pair CHECK ((cancel_reason IS NULL) OR (cancel_requested_at IS NOT NULL)),
  CONSTRAINT saas_host_task_ownership_intent_pair CHECK (
    ((declaration_id IS NULL) AND (device_id IS NULL) AND (account_id IS NULL) AND (account_label IS NULL))
    OR ((declaration_id IS NOT NULL) AND (device_id IS NOT NULL))
  )
);

CREATE INDEX saas_host_task_ownership_task_id_idx
  ON saas_host_task_ownership (task_id);

CREATE INDEX saas_host_task_ownership_tenant_decl_idx
  ON saas_host_task_ownership (tenant_id, declaration_id) WHERE (declaration_id IS NOT NULL);

-- ---------------------------------------------------------------------------
-- Objects, quota, retention & cleanup (T42: content_type on object_reference)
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
  mailbox_limit_bytes bigint NOT NULL,
  retention_policy_id text NOT NULL,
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

CREATE TABLE cleanup_job (
  tenant_id text NOT NULL,
  job_id text NOT NULL,
  kind text NOT NULL,
  state text NOT NULL,
  started_at text NOT NULL,
  finished_at text,
  mailbox_deleted_count bigint DEFAULT 0 NOT NULL,
  mailbox_expired_count bigint DEFAULT 0 NOT NULL,
  mailbox_released_bytes bigint DEFAULT 0 NOT NULL,
  reservations_expired bigint DEFAULT 0 NOT NULL,
  ttl_rows_deleted bigint DEFAULT 0 NOT NULL,
  objects_tombstoned bigint DEFAULT 0 NOT NULL,
  objects_deleted bigint DEFAULT 0 NOT NULL,
  object_released_bytes bigint DEFAULT 0 NOT NULL,
  orphan_witnesses_created bigint DEFAULT 0 NOT NULL,
  missing_objects bigint DEFAULT 0 NOT NULL,
  shape_drift bigint DEFAULT 0 NOT NULL,
  invalid_object_keys bigint DEFAULT 0 NOT NULL,
  operation_errors bigint DEFAULT 0 NOT NULL,
  error_message text,
  PRIMARY KEY (tenant_id, job_id)
);

CREATE INDEX cleanup_job_state_idx
  ON cleanup_job (tenant_id, state, started_at);

CREATE TABLE tenant_retention_policy (
  tenant_id text NOT NULL,
  policy_id text NOT NULL,
  mailbox_acked_retention_ms bigint NOT NULL,
  mailbox_unacked_retention_ms bigint NOT NULL,
  request_receipt_retention_ms bigint NOT NULL,
  object_orphan_grace_ms bigint NOT NULL,
  updated_at text NOT NULL,
  mailbox_dead_letter_retention_ms bigint DEFAULT '2592000000'::bigint NOT NULL,
  terminal_task_archive_ms bigint NOT NULL,
  PRIMARY KEY (tenant_id, policy_id),
  CONSTRAINT tenant_retention_policy_nonnegative CHECK (
    (mailbox_acked_retention_ms >= 0)
    AND (mailbox_unacked_retention_ms >= 0)
    AND (mailbox_dead_letter_retention_ms >= 0)
    AND (request_receipt_retention_ms >= 0)
    AND (object_orphan_grace_ms >= 0)
    AND (terminal_task_archive_ms >= 0)
  )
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
-- Co-frozen Step 4 execution & extension row tables (byok-rust schema parity,
-- tenant-scoped via tenant_id for unified tenant erasure)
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
  tenant_id    text COLLATE "C" NOT NULL,
  installation text COLLATE "C" NOT NULL,
  last_seq     bigint NOT NULL,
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

CREATE TRIGGER task_events_wake
  AFTER INSERT OR UPDATE OR DELETE ON extension_rows
  FOR EACH ROW
  EXECUTE FUNCTION extension_row_approval_wake();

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

CREATE TABLE actions (
  tenant_id text COLLATE "C" NOT NULL,
  key       text COLLATE "C" NOT NULL,
  revision  bigint NOT NULL,
  wake      bigint,
  body      text NOT NULL,
  PRIMARY KEY (tenant_id, key)
);

CREATE INDEX waking_actions
  ON actions (wake, tenant_id, key) WHERE (wake IS NOT NULL);
