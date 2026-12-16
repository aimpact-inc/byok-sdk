-- Durable Topology H SaaS Host store tables (#3273).
--
-- Holds only tenant capability grants, atomic task ownership / pre-submit
-- dispatch intent + revocation fence, and durable tenant execution receipts.
-- Account credentials never enter this schema; large terminal receipts offload
-- into the canonical content-addressed object store layout
-- (`tenants/<tenantId>/objects/sha256/<hex>`) via `object_manifest` +
-- `object_reference` so quota accounting, cleanup, and tenant erasure share one
-- authority.
--
-- Tenant-first key discipline (§12.6.2 layer 3): every primary key leads with
-- `tenant_id`. Cross-tenant `task_id` conflict detection uses a non-unique
-- index on `saas_host_task_ownership(task_id)` serialized under a transaction
-- advisory lock, never a naked unique key.
--
-- No column carries a SQL default: every timestamp comes from the injected
-- `Clock` so expiry and replay ordering stay deterministic under test clocks.

CREATE TABLE saas_host_capability_grant (
  tenant_id      text        NOT NULL,
  declaration_id text        NOT NULL,
  enabled        boolean     NOT NULL,
  allowed_actors jsonb       NOT NULL,
  granted_at     timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, declaration_id),
  CONSTRAINT saas_host_capability_grant_actors_shape
    CHECK (jsonb_typeof(allowed_actors) = 'array' AND jsonb_array_length(allowed_actors) > 0)
);

CREATE TABLE saas_host_task_ownership (
  tenant_id           text        NOT NULL,
  task_id             text        NOT NULL,
  declaration_id      text,
  device_id           text,
  account_id          text,
  account_label       text,
  claimed_at          timestamptz NOT NULL,
  cancel_requested_at timestamptz,
  cancel_reason       text,
  PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT saas_host_task_ownership_intent_pair
    CHECK (
      (declaration_id IS NULL AND device_id IS NULL AND account_id IS NULL AND account_label IS NULL)
      OR (declaration_id IS NOT NULL AND device_id IS NOT NULL)
    ),
  CONSTRAINT saas_host_task_ownership_cancel_pair
    CHECK (cancel_reason IS NULL OR cancel_requested_at IS NOT NULL)
);

-- Non-unique lookup index for serialized cross-tenant task_id conflict checks.
CREATE INDEX saas_host_task_ownership_task_id_idx
  ON saas_host_task_ownership (task_id);

-- Non-unique tenant-first index for fencing unsettled tasks on capability revocation.
CREATE INDEX saas_host_task_ownership_tenant_decl_idx
  ON saas_host_task_ownership (tenant_id, declaration_id)
  WHERE declaration_id IS NOT NULL;

CREATE TABLE saas_host_execution_receipt (
  tenant_id          text        NOT NULL,
  task_id            text        NOT NULL,
  declaration_id     text        NOT NULL,
  device_id          text        NOT NULL,
  account_id         text,
  account_label      text,
  status             text        NOT NULL,
  result_body_kind   text        NOT NULL,
  result_json        jsonb,
  result_object_hash text,
  result_byte_size   bigint,
  recorded_at        timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT saas_host_execution_receipt_status_check
    CHECK (status IN ('offered', 'complete', 'failed', 'cancelled')),
  CONSTRAINT saas_host_execution_receipt_result_form
    CHECK (
      (
        result_body_kind = 'none'
        AND result_json IS NULL
        AND result_object_hash IS NULL
        AND result_byte_size IS NULL
      )
      OR (
        status IN ('complete', 'failed', 'cancelled')
        AND (
          (
            result_body_kind = 'inline'
            AND result_json IS NOT NULL
            AND result_object_hash IS NULL
            AND result_byte_size IS NOT NULL
            AND result_byte_size >= 0
          )
          OR (
            result_body_kind = 'object'
            AND result_json IS NULL
            AND result_object_hash ~ '^sha256:[0-9a-f]{64}$'
            AND result_byte_size IS NOT NULL
            AND result_byte_size >= 0
          )
        )
      )
    )
);

-- Non-unique tenant-first index for scanning unsettled receipts per declaration.
CREATE INDEX saas_host_execution_receipt_tenant_decl_status_idx
  ON saas_host_execution_receipt (tenant_id, declaration_id, status);
