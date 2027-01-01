-- control_plane_invariants.sql — the tenant-first key discipline, made executable.
--
-- Migrations covered by this file:
--
--   deploy/sql/0001_schema.sql (the whole schema of a new database)
--
-- Every migration must be claimed here. `check-deploy-sql-order` enforces that
-- the moment this file exists, and the friction is the point: a new table has
-- to be looked at by the invariant that would otherwise have quietly accepted
-- it (docs/researches/s4a-dataplane-design.md §9).
--
-- ---------------------------------------------------------------------------
-- What this file is, and what it deliberately is not
-- ---------------------------------------------------------------------------
--
-- It is the machine-readable form of §12.6.2 layer 3: EVERY unique index or
-- constraint on a tenant-owned table starts with `tenant_id`. A naked unique
-- key is what turns "look up by id, then check the tenant" into a reachable
-- code path; when the first column is `tenant_id`, a cross-tenant read
-- addresses a different key space and finds nothing rather than finding a row
-- it then has to be trusted to reject.
--
-- It is NOT an `EXPLAIN` assertion. A plan check varies with statistics, data
-- volume and server version — a test that flakes by construction — and it
-- proves the wrong proposition anyway: "this query did not use that index" is
-- not "no such path exists". A catalog assertion is deterministic, is
-- independent of the planner, and answers the question that was actually asked
-- (design §8).
--
-- It is also not test-only. `psql -f tests/sql/control_plane_invariants.sql`
-- against a production database is the same health check, which is why the
-- assertions live here in SQL and the TypeScript side only runs the file and
-- asserts it did not raise. Restating any of this in TypeScript would create
-- the second source of truth this repository exists without.
--
-- Scope: every ordinary table in `current_schema()` except the migration
-- runner's own ledger, which is infrastructure rather than port state.

-- The tables of the runs lead their primary keys with the tenant, and the content type of an object
-- belongs to its reference, because two references can name one object with two types.
DO $$
DECLARE
  required record;
  actual_columns text[];
BEGIN
  FOR required IN
    SELECT * FROM (VALUES
      ('runs', ARRAY['tenant_id', 'id']::text[]),
      ('requests', ARRAY['tenant_id', 'run']::text[]),
      ('queues', ARRAY['tenant_id', 'installation', 'agent', 'lane']::text[]),
      ('extension_rows', ARRAY['tenant_id', 'area', 'key']::text[]),
      ('extension_places', ARRAY['tenant_id', 'area', 'name', 'grp', 'at', 'key']::text[]),
      ('mailbox', ARRAY['tenant_id', 'installation', 'seq']::text[]),
      ('streams', ARRAY['tenant_id', 'installation']::text[])
    ) AS keys(table_name, expected_columns)
  LOOP
    SELECT array_agg(a.attname::text ORDER BY key_columns.ordinality)
      INTO actual_columns
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS key_columns(attnum, ordinality)
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = key_columns.attnum
     WHERE n.nspname = current_schema()
       AND t.relname = required.table_name
       AND c.contype = 'p';
    IF actual_columns IS DISTINCT FROM required.expected_columns THEN
      RAISE EXCEPTION '0001_schema % primary key must be %, found %',
        required.table_name, required.expected_columns, actual_columns;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'object_manifest' AND column_name = 'content_type'
  ) THEN
    RAISE EXCEPTION 'T42 violated: object_manifest must not store content_type';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'object_reference' AND column_name = 'content_type'
  ) THEN
    RAISE EXCEPTION 'T42 violated: object_reference must store content_type';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0. The schema is actually migrated
-- ---------------------------------------------------------------------------
--
-- Without this block the checks below pass trivially against an empty schema, and
-- a green result would mean "nothing was checked" rather than "nothing is
-- wrong". 34 is the number of tables of 0001. A later migration may only raise it.
DO $$
DECLARE
  port_tables integer;
BEGIN
  SELECT count(*) INTO port_tables
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = current_schema()
     AND t.relkind = 'r'
     AND t.relname <> 'byok_schema_migration';

  IF port_tables < 34 THEN
    RAISE EXCEPTION
      'control-plane invariants ran against an unmigrated schema: %.% has % port table(s), expected at least 34',
      current_database(), current_schema(), port_tables;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0.10 Agent message draft snapshot is tenant-first, ephemeral and keyless
-- ---------------------------------------------------------------------------
--
-- 0026 adds one display-only snapshot row per task. The accepted Agent message
-- stays the only product truth, so this table may carry no second message key:
-- its primary key is the task under its tenant, and the only other index is
-- the non-unique expiry sweep that keeps the row ephemeral.
DO $$
DECLARE
  missing_columns text;
  primary_key_columns text[];
  unique_columns text[];
  expiry_index_unique boolean;
BEGIN
  SELECT string_agg(required.column_name, ', ' ORDER BY required.column_name)
    INTO missing_columns
    FROM (
      VALUES
        ('tenant_id'::text, 'text'::regtype),
        ('task_id'::text, 'text'::regtype),
        ('device_id'::text, 'text'::regtype),
        ('agent_ref'::text, 'jsonb'::regtype),
        ('revision'::text, 'bigint'::regtype),
        ('text'::text, 'text'::regtype),
        ('byte_count'::text, 'integer'::regtype),
        ('state'::text, 'text'::regtype),
        ('updated_at'::text, 'timestamptz'::regtype),
        ('expires_at'::text, 'timestamptz'::regtype)
    ) AS required(column_name, type_oid)
   WHERE NOT EXISTS (
      SELECT 1
        FROM pg_class t
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid
       WHERE n.nspname = current_schema()
         AND t.relname = 'agent_message_draft'
         AND a.attname = required.column_name
         AND a.atttypid = required.type_oid
         AND a.attnotnull
         AND a.attnum > 0
         AND NOT a.attisdropped
    );

  IF missing_columns IS NOT NULL THEN
    RAISE EXCEPTION
      'control-plane invariants ran without complete 0026_agent_message_draft.sql: missing/non-required column(s): %',
      missing_columns;
  END IF;

  SELECT array_agg(a.attname ORDER BY key_columns.ordinality)
    INTO primary_key_columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS key_columns(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = key_columns.attnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'agent_message_draft'
     AND c.contype = 'p';

  IF primary_key_columns IS DISTINCT FROM ARRAY['tenant_id', 'task_id']::text[] THEN
    RAISE EXCEPTION
      'agent_message_draft primary key must be (tenant_id, task_id), found %',
      primary_key_columns;
  END IF;

  SELECT array_agg(a.attname ORDER BY key_columns.ordinality)
    INTO unique_columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS key_columns(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = key_columns.attnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'agent_message_draft'
     AND c.contype = 'u';

  IF unique_columns IS NOT NULL THEN
    RAISE EXCEPTION
      'agent_message_draft must not carry a second message key, found unique constraint on %',
      unique_columns;
  END IF;

  SELECT x.indisunique
    INTO expiry_index_unique
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = current_schema()
     AND t.relname = 'agent_message_draft'
     AND i.relname = 'agent_message_draft_expiry';

  IF expiry_index_unique IS NULL THEN
    RAISE EXCEPTION
      'agent_message_draft needs its non-unique expiry sweep index agent_message_draft_expiry (expires_at)';
  END IF;

  IF expiry_index_unique THEN
    RAISE EXCEPTION
      'agent_message_draft_expiry must stay non-unique: expiry is a sweep order, not an identity';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0.11 E2EE member state is tenant-first and keyed by its first-writer identity
-- ---------------------------------------------------------------------------
--
-- 0027 stores signed values and ciphertext as canonical JSON text. Each table
-- leads its primary key with tenant_id. The chain is first-writer-wins per
-- seq, a member belongs to one device, and a scope epoch fixes one keyId that
-- every package of that epoch must reference.
DO $$
DECLARE
  spec record;
  missing_columns text;
  defaulted_columns text;
  key_columns text[];
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('e2ee_member_chain_entry', ARRAY['tenant_id', 'seq', 'entry'], ARRAY['tenant_id', 'seq']),
      ('e2ee_member_key', ARRAY['tenant_id', 'device_id', 'member_id', 'bundle'], ARRAY['tenant_id', 'device_id']),
      ('e2ee_scope_epoch', ARRAY['tenant_id', 'scope_id', 'epoch', 'key_id'], ARRAY['tenant_id', 'scope_id', 'epoch']),
      ('e2ee_scope_key_package', ARRAY['tenant_id', 'scope_id', 'epoch', 'recipient', 'key_id', 'sender', 'package', 'updated_at'],
        ARRAY['tenant_id', 'scope_id', 'epoch', 'recipient']),
      ('e2ee_pairing_mac', ARRAY['tenant_id', 'device_id', 'kind', 'body', 'expires_at'], ARRAY['tenant_id', 'device_id', 'kind'])
    ) AS t(table_name, required_columns, primary_key)
  LOOP
    SELECT string_agg(required.column_name, ', ' ORDER BY required.column_name)
      INTO missing_columns
      FROM unnest(spec.required_columns) AS required(column_name)
     WHERE NOT EXISTS (
        SELECT 1
          FROM pg_class t
          JOIN pg_namespace n ON n.oid = t.relnamespace
          JOIN pg_attribute a ON a.attrelid = t.oid
         WHERE n.nspname = current_schema()
           AND t.relname = spec.table_name
           AND a.attname = required.column_name
           AND a.attnotnull
           AND a.attnum > 0
           AND NOT a.attisdropped
      );
    IF missing_columns IS NOT NULL THEN
      RAISE EXCEPTION
        'control-plane invariants ran without complete 0027_e2ee_member.sql: %.% missing or nullable',
        spec.table_name, missing_columns;
    END IF;

    SELECT array_agg(a.attname::text ORDER BY k.ordinality)
      INTO key_columns
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ordinality)
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
     WHERE n.nspname = current_schema()
       AND t.relname = spec.table_name
       AND c.contype = 'p';
    IF key_columns IS DISTINCT FROM spec.primary_key THEN
      RAISE EXCEPTION '% primary key must be %, found %', spec.table_name, spec.primary_key, key_columns;
    END IF;
  END LOOP;

  SELECT array_agg(a.attname::text ORDER BY k.ordinality)
    INTO key_columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'e2ee_member_key'
     AND c.contype = 'u';
  IF key_columns IS DISTINCT FROM ARRAY['tenant_id', 'member_id']::text[] THEN
    RAISE EXCEPTION 'e2ee_member_key must keep one device per member: unique (tenant_id, member_id), found %', key_columns;
  END IF;

  SELECT array_agg(a.attname::text ORDER BY k.ordinality)
    INTO key_columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_class r ON r.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'e2ee_scope_key_package'
     AND r.relname = 'e2ee_scope_epoch'
     AND c.contype = 'f';
  IF key_columns IS DISTINCT FROM ARRAY['tenant_id', 'scope_id', 'epoch']::text[] THEN
    RAISE EXCEPTION 'e2ee_scope_key_package must reference its scope epoch on (tenant_id, scope_id, epoch), found %', key_columns;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = current_schema()
       AND t.relname = 'e2ee_scope_key_package'
       AND i.relname = 'e2ee_scope_key_package_recipient'
       AND NOT x.indisunique
  ) THEN
    RAISE EXCEPTION 'e2ee_scope_key_package needs its non-unique (tenant_id, recipient) index for device cleanup';
  END IF;

  -- The store writes every value, instants from the injected clock, so a
  -- default (such as now()) would be a second, silent source.
  SELECT string_agg(t.relname || '.' || a.attname, ', ' ORDER BY t.relname, a.attname)
    INTO defaulted_columns
    FROM pg_attrdef d
    JOIN pg_class t ON t.oid = d.adrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.adnum
   WHERE n.nspname = current_schema()
     AND t.relname IN ('e2ee_member_chain_entry', 'e2ee_member_key', 'e2ee_scope_epoch', 'e2ee_scope_key_package', 'e2ee_pairing_mac');
  IF defaulted_columns IS NOT NULL THEN
    RAISE EXCEPTION 'E2EE member columns must have no default, found %', defaulted_columns;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0.12 The E2EE shred record is tenant-first, one row per scope
-- ---------------------------------------------------------------------------
--
-- 0028 records each scope the member chain shredded, with the seq of its
-- first shred. A second shred of the scope keeps the first row, so the key
-- is exactly (tenant_id, scope_id).
DO $$
DECLARE
  missing_columns text;
  defaulted_columns text;
  key_columns text[];
BEGIN
  SELECT string_agg(required.column_name, ', ' ORDER BY required.column_name)
    INTO missing_columns
    FROM unnest(ARRAY['tenant_id', 'scope_id', 'chain_seq']) AS required(column_name)
   WHERE NOT EXISTS (
      SELECT 1
        FROM pg_class t
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid
       WHERE n.nspname = current_schema()
         AND t.relname = 'e2ee_scope_shred'
         AND a.attname = required.column_name
         AND a.attnotnull
         AND a.attnum > 0
         AND NOT a.attisdropped
    );
  IF missing_columns IS NOT NULL THEN
    RAISE EXCEPTION
      'control-plane invariants ran without complete 0028_e2ee_scope_shred.sql: e2ee_scope_shred.% missing or nullable',
      missing_columns;
  END IF;

  SELECT array_agg(a.attname::text ORDER BY k.ordinality)
    INTO key_columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'e2ee_scope_shred'
     AND c.contype = 'p';
  IF key_columns IS DISTINCT FROM ARRAY['tenant_id', 'scope_id']::text[] THEN
    RAISE EXCEPTION 'e2ee_scope_shred primary key must be (tenant_id, scope_id), found %', key_columns;
  END IF;

  SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
    INTO defaulted_columns
    FROM pg_attrdef d
    JOIN pg_class t ON t.oid = d.adrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.adnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'e2ee_scope_shred';
  IF defaulted_columns IS NOT NULL THEN
    RAISE EXCEPTION 'e2ee_scope_shred columns must have no default, found %', defaulted_columns;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0.13 The E2EE member KEM floor is tenant-first, one row per member
-- ---------------------------------------------------------------------------
--
-- 0029 keeps each member's KEM floor, raised by `rotate` entries, so the key
-- is exactly (tenant_id, member_id). The device's paged read of its own
-- packages needs the (tenant_id, scope_id, recipient, epoch) index.
DO $$
DECLARE
  missing_columns text;
  defaulted_columns text;
  key_columns text[];
  index_columns text[];
BEGIN
  SELECT string_agg(required.column_name, ', ' ORDER BY required.column_name)
    INTO missing_columns
    FROM unnest(ARRAY['tenant_id', 'member_id', 'kem_epoch', 'chain_seq']) AS required(column_name)
   WHERE NOT EXISTS (
      SELECT 1
        FROM pg_class t
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid
       WHERE n.nspname = current_schema()
         AND t.relname = 'e2ee_member_kem_floor'
         AND a.attname = required.column_name
         AND a.attnotnull
         AND a.attnum > 0
         AND NOT a.attisdropped
    );
  IF missing_columns IS NOT NULL THEN
    RAISE EXCEPTION
      'control-plane invariants ran without complete 0029_e2ee_member_kem_floor.sql: e2ee_member_kem_floor.% missing or nullable',
      missing_columns;
  END IF;

  SELECT array_agg(a.attname::text ORDER BY k.ordinality)
    INTO key_columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'e2ee_member_kem_floor'
     AND c.contype = 'p';
  IF key_columns IS DISTINCT FROM ARRAY['tenant_id', 'member_id']::text[] THEN
    RAISE EXCEPTION 'e2ee_member_kem_floor primary key must be (tenant_id, member_id), found %', key_columns;
  END IF;

  SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
    INTO defaulted_columns
    FROM pg_attrdef d
    JOIN pg_class t ON t.oid = d.adrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.adnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'e2ee_member_kem_floor';
  IF defaulted_columns IS NOT NULL THEN
    RAISE EXCEPTION 'e2ee_member_kem_floor columns must have no default, found %', defaulted_columns;
  END IF;

  SELECT array_agg(a.attname::text ORDER BY k.ordinality)
    INTO index_columns
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE n.nspname = current_schema()
     AND t.relname = 'e2ee_scope_key_package'
     AND i.relname = 'e2ee_scope_key_package_own_epoch';
  IF index_columns IS DISTINCT FROM ARRAY['tenant_id', 'scope_id', 'recipient', 'epoch']::text[] THEN
    RAISE EXCEPTION 'e2ee_scope_key_package needs its (tenant_id, scope_id, recipient, epoch) index for the paged own-package read, found %', index_columns;
  END IF;
END $$;

-- What a device said about its capabilities is kept, and it may be absent: a device that said nothing
-- has none of them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'device' AND column_name = 'capabilities' AND data_type = 'jsonb' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'device.capabilities must be a nullable jsonb column';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0.5 Device machine identity is installed, nullable, and uniquely active
-- ---------------------------------------------------------------------------
--
-- 0015 creates no table and changes no tenant-first key shape, so the
-- invariant is an explicit catalog check. Two facts are asserted rather than
-- trusted: the column is NULLABLE (a device that cannot identify its machine
-- must still pair) and the uniqueness is PARTIAL (a plain unique key over a
-- mostly-NULL column would be uniqueness that never fires, and one that also
-- covered revoked rows would make superseding a machine impossible).
DO $$
DECLARE
  column_ok boolean;
  index_predicate text;
BEGIN
  SELECT NOT a.attnotnull INTO column_ok
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid
   WHERE n.nspname = current_schema()
     AND t.relname = 'device'
     AND a.attname = 'machine_id'
     AND a.atttypid = 'text'::regtype
     AND a.attnum > 0
     AND NOT a.attisdropped;

  IF column_ok IS NULL THEN
    RAISE EXCEPTION 'control-plane invariants ran without 0015_device_machine_identity.sql: device.machine_id is missing';
  END IF;
  IF NOT column_ok THEN
    RAISE EXCEPTION 'device.machine_id must stay nullable: a device that cannot identify its machine must still be able to pair';
  END IF;

  SELECT pg_get_expr(x.indpred, x.indrelid) INTO index_predicate
    FROM pg_index x
    JOIN pg_class i     ON i.oid = x.indexrelid
    JOIN pg_class t     ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = current_schema()
     AND t.relname = 'device'
     AND i.relname = 'device_active_machine_key'
     AND x.indisunique;

  IF index_predicate IS NULL THEN
    RAISE EXCEPTION
      'device_active_machine_key must exist as a PARTIAL unique index over the active rows only; found no such index (or a total one)';
  END IF;
  -- Mutation-proof: a predicate of only `machine_id IS NOT NULL` still passes
  -- the NULL check above while making supersession impossible (a revoked row
  -- would keep occupying the key), and a predicate of only `NOT revoked` turns
  -- every unidentified device into one shared machine. Both halves are named.
  IF index_predicate NOT LIKE '%machine_id IS NOT NULL%' THEN
    RAISE EXCEPTION
      'device_active_machine_key must be partial on machine_id IS NOT NULL so NULL machine ids never collide; predicate is: %',
      index_predicate;
  END IF;
  IF index_predicate NOT LIKE '%NOT revoked%' THEN
    RAISE EXCEPTION
      'device_active_machine_key must be partial on NOT revoked so a superseded machine can re-pair; predicate is: %',
      index_predicate;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0.2 Tenant readiness presence projection has the additive fact columns
-- ---------------------------------------------------------------------------
--
-- 0010 changes no key shape and creates no table, so the invariant is an
-- explicit catalog check rather than another table-count increment. These
-- fields are nullable by design: older daemons omit release/runtime/auth facts
-- and the SDK must not synthesize them.
DO $$
DECLARE
  missing_columns text;
BEGIN
  SELECT string_agg(required.name, ', ' ORDER BY required.name) INTO missing_columns
    FROM (
      VALUES
        ('client_version'::text, 'text'::regtype),
        ('protocol_versions'::text, 'jsonb'::regtype),
        ('harnesses'::text, 'jsonb'::regtype)
    ) AS required(name, type_oid)
   WHERE NOT EXISTS (
      SELECT 1
        FROM pg_class t
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid
       WHERE n.nspname = current_schema()
         AND t.relname = 'device_presence'
         AND a.attname = required.name
         AND a.atttypid = required.type_oid
         AND a.attnum > 0
         AND NOT a.attisdropped
    );

  IF missing_columns IS NOT NULL THEN
    RAISE EXCEPTION
      'control-plane invariants ran without 0010_tenant_readiness.sql: device_presence is missing column(s): %',
      missing_columns;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 0.3 Tenant-erasure receipt is installed, tenant-first, and distinct from
--     product data deletion. Completed rows remain operator evidence.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  missing_columns text;
BEGIN
  SELECT string_agg(required.name, ', ' ORDER BY required.name) INTO missing_columns
    FROM (
      VALUES
        ('operation_id'::text, 'text'::regtype),
        ('state'::text, 'text'::regtype),
        ('revision'::text, 'bigint'::regtype),
        ('r2_complete'::text, 'boolean'::regtype),
        ('sql_table_index'::text, 'integer'::regtype),
        ('completed_at'::text, 'timestamp with time zone'::regtype)
    ) AS required(name, type_oid)
   WHERE NOT EXISTS (
      SELECT 1
        FROM pg_class t
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid
       WHERE n.nspname = current_schema()
         AND t.relname = 'tenant_erasure_operation'
         AND a.attname = required.name
         AND a.atttypid = required.type_oid
         AND a.attnum > 0
         AND NOT a.attisdropped
    );

  IF missing_columns IS NOT NULL THEN
    RAISE EXCEPTION
      'control-plane invariants ran without 0011_tenant_erasure.sql: tenant_erasure_operation is missing column(s): %',
      missing_columns;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Every tenant-owned table carries a NOT NULL tenant_id
-- ---------------------------------------------------------------------------
--
-- The column is what every other layer's guarantee is expressed in terms of. A
-- nullable one would let a row exist that belongs to no tenant and therefore
-- matches no tenant-scoped predicate — invisible to its owner and reachable
-- only by a query that forgot the tenant.
DO $$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(t.relname, ', ' ORDER BY t.relname) INTO offenders
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = current_schema()
     AND t.relkind = 'r'
     AND t.relname NOT IN ('byok_schema_migration', 'byok_wire_epoch')
     AND NOT EXISTS (
       SELECT 1
         FROM pg_attribute a
        WHERE a.attrelid = t.oid
          AND a.attname = 'tenant_id'
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND a.attnotnull);

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION
      'control-plane invariant violated (§12.6.2 layer 3): table(s) without a NOT NULL tenant_id column: %',
      offenders;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Every unique index leads with tenant_id, with exactly two exceptions
-- ---------------------------------------------------------------------------
--
-- The whitelist is written into the assertion rather than derived from
-- anything, so adding a third exception means editing this file — and that is
-- its entire value. Both entries are single-step pre-tenant resolutions of a
-- CLOUD-MINTED credential, never a two-step "find by id, then compare tenant":
--
--   device.device_id   — `dev_<uuid>` minted by the cloud
--                        (packages/host/src/auth/plane.ts); global uniqueness
--                        is constructive, and the row it returns CARRIES its
--                        tenant, so every step after it is tenant-first. If a
--                        protocol ever let a device choose its own id, this
--                        becomes a cross-tenant denial of service and has to go.
--   pairing_code.code  — a single-use credential the host's control plane
--                        minted out of band. `PairRequest` has no tenant field
--                        at all, so a device can never name the tenant it lands
--                        in; the code IS the tenant lookup.
--
-- Primary keys are covered without naming them separately: every PRIMARY KEY
-- and UNIQUE constraint has a backing `pg_index` row with `indisunique`.
--
-- An expression index reports attnum 0 and so matches no `pg_attribute` row.
-- Those are reported as offenders rather than skipped: a unique expression
-- index over something other than a tenant-first prefix is exactly the shape
-- this assertion exists to catch, and silently ignoring it would be the one
-- way to slip past a file whose whole job is to have no blind spot.
DO $$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(format('%s.%s (leads with %s)',
                           t.relname, i.relname, COALESCE(a.attname, '<expression>')),
                    ', ' ORDER BY t.relname, i.relname)
    INTO offenders
    FROM pg_index x
    JOIN pg_class i      ON i.oid = x.indexrelid
    JOIN pg_class t      ON t.oid = x.indrelid
    JOIN pg_namespace n  ON n.oid = t.relnamespace
    LEFT JOIN pg_attribute a
           ON a.attrelid = t.oid
          AND a.attnum = x.indkey[0]
   WHERE n.nspname = current_schema()
     AND t.relkind = 'r'
     AND t.relname NOT IN ('byok_schema_migration', 'byok_wire_epoch')
     AND x.indisunique
     AND COALESCE(a.attname, '<expression>') <> 'tenant_id'
     AND NOT (t.relname = 'device'       AND a.attname = 'device_id')
     AND NOT (t.relname = 'pairing_code' AND a.attname = 'code');

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION
      'control-plane invariant violated (§12.6.2 layer 3): unique index/constraint not leading with tenant_id: %. Two exceptions are whitelisted in tests/sql/control_plane_invariants.sql; a third needs an argument, not an edit.',
      offenders;
  END IF;
END $$;

-- The database is for this version of the wire, and a device has one inventory of its harnesses.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'device' AND column_name = 'harnesses' AND data_type = 'jsonb')
    OR (SELECT epoch FROM byok_wire_epoch WHERE singleton) IS DISTINCT FROM 10 THEN
    RAISE EXCEPTION 'the store is not for wire v10';
  END IF;
END $$;

-- 0043 keeps each device's last runtime_unavailable list beside its harness
-- inventory: a nullable jsonb array, checked by its shape constraint.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'device_presence' AND column_name = 'runtime_unavailable' AND data_type = 'jsonb' AND is_nullable = 'YES')
    OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'device_presence'::regclass
      AND conname = 'device_presence_runtime_unavailable_shape' AND contype = 'c') THEN
    RAISE EXCEPTION 'control-plane invariants ran without complete 0043_device_presence_runtime_unavailable.sql: device_presence.runtime_unavailable or its shape check missing';
  END IF;
END $$;
