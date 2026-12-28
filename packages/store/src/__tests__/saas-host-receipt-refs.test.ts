/**
 * #3325: a SaaS Host terminal receipt and the `object_reference` rows it needs
 * commit together, against REAL Postgres 17 + REAL SeaweedFS S3.
 *
 * Before #3325 `putReceipt` / `settleReceipt` committed
 * `saas_host_execution_receipt` first and pinned `result.artifactRefs`
 * afterwards on other connections, so a fault in between left a settled
 * terminal whose artifacts orphan GC was entitled to delete, and
 * `syncTenantOutcome` returned early on the identical terminal forever after.
 *
 * Faults are injected as a real Postgres trigger on `object_reference`, so the
 * failing statement is the database's own and the rollback is Postgres's.
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type ContentHash,
  type TenantId,
  contentHash,
  isCoreError,
  tenantId,
} from '@byok-sdk/kernel';
import { createMutableClock } from '../clock.js';
import type { TerminalResult } from '../../../host/src/terminal-result.js';
import type { TenantExecutionReceipt } from '../stores/saas-host-port.js';
import type { BlobRef } from '@byok-sdk/wire';
import { migrate } from '../migrate';
import type { ByokPool } from '../pool';
import { createPostgresSaasHostStore, type PostgresSaasHostStore } from '../stores/index';
import { createPostgresCoreStores } from '../stores/core/index';
import {
  createDataplaneScope,
  createObjectStorageScope,
  SKIP_DATAPLANE,
  SKIP_REASON,
  type DataplaneScope,
  type ObjectStorageScope,
} from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const RECORDED_AT = '2026-12-18T00:00:00.000Z';
const ARTIFACT_TYPE = 'text/csv';
/** Bodies above this many bytes offload to S3 and need a `saas_host_receipt` pin. */
const INLINE_LIMIT = 1024;

type Entry = 'putReceipt' | 'settleReceipt';

interface Substrate {
  readonly scope: DataplaneScope;
  readonly objectStorage: ObjectStorageScope;
  readonly core: ReturnType<typeof createPostgresCoreStores>;
  store(pool?: ByokPool, options?: { readonly objectStorage?: false }): PostgresSaasHostStore;
}

const clock = createMutableClock(new Date('2026-12-18T00:00:00.000Z'));

async function openSubstrate(tenants: readonly TenantId[]): Promise<Substrate> {
  const scope = await createDataplaneScope(12);
  await migrate(scope.pool, DEPLOY_SQL);
  const objectStorage = await createObjectStorageScope();
  const core = createPostgresCoreStores({ pool: scope.pool, clock, objectStorage: objectStorage.config });
  for (const tenant of tenants) {
    await core.quota.writeEntitlement(tenant, {
      version: 1n,
      hardLimitBytes: 1_000_000_000n,
      maxObjectBytes: 100_000_000n,
      maxInlineBytes: 1_000_000n,
      mailboxLimitBytes: 100_000_000n,
      retentionPolicyId: 'test',
    });
  }
  return {
    scope,
    objectStorage,
    core,
    store(pool = scope.pool, options = {}) {
      return createPostgresSaasHostStore({
        pool,
        clock,
        ...(options.objectStorage === false ? {} : { objectStorage: objectStorage.config, inlineResultLimitBytes: INLINE_LIMIT }),
      });
    },
  };
}

/** A committed manifest row: the state a device upload leaves behind. */
async function committedArtifact(substrate: Substrate, tenant: TenantId, hash = randomHash()): Promise<BlobRef> {
  await substrate.core.objects.putManifest(tenant, { hash, byteSize: 16n });
  await substrate.core.objects.commit(tenant, { hash, observedByteSize: 16n });
  return { blobId: `blob-${hash.slice(7, 15)}`, contentHash: hash, size: 16, contentType: ARTIFACT_TYPE };
}

function randomHash(): ContentHash {
  return contentHash(`sha256:${randomBytes(32).toString('hex')}`);
}

function receipt(
  tenant: TenantId,
  taskId: string,
  options: { readonly artifacts?: readonly BlobRef[]; readonly note?: string; readonly state?: TerminalResult['state'] } = {},
): TenantExecutionReceipt {
  const state = options.state ?? 'complete';
  const result: TerminalResult = {
    taskId,
    state,
    recordedAt: RECORDED_AT,
    ...(options.note === undefined ? {} : { summary: options.note }),
    ...(options.artifacts === undefined ? {} : { artifactRefs: options.artifacts }),
  };
  return {
    tenantId: tenant,
    taskId,
    declarationId: 'example.renewals',
    deviceId: 'device-1',
    status: state,
    result,
    recordedAt: RECORDED_AT,
  };
}

async function settle(store: PostgresSaasHostStore, entry: Entry, tenant: TenantId, value: TenantExecutionReceipt): Promise<void> {
  if (entry === 'putReceipt') {
    await store.putReceipt(tenant, value);
    return;
  }
  const outcome = await store.settleReceipt(tenant, value);
  expect(outcome.settled).toBe(true);
}

async function referencesOf(pool: ByokPool, tenant: TenantId, taskId: string): Promise<{ hash: string; ref_kind: string }[]> {
  const result = await pool.query<{ hash: string; ref_kind: string }>(
    `SELECT hash, ref_kind FROM object_reference
      WHERE tenant_id = $1 AND ref_id = $2
      ORDER BY ref_kind, hash`,
    [tenant, taskId],
  );
  return result.rows;
}

async function manifestOf(pool: ByokPool, tenant: TenantId, hash: string): Promise<{ state: string; ref_count: number } | undefined> {
  const result = await pool.query<{ state: string; ref_count: number }>(
    'SELECT state, ref_count FROM object_manifest WHERE tenant_id = $1 AND hash = $2',
    [tenant, hash],
  );
  return result.rows[0];
}

async function receiptRow(pool: ByokPool, tenant: TenantId, taskId: string): Promise<{ status: string; result_object_hash: string | null } | undefined> {
  const result = await pool.query<{ status: string; result_object_hash: string | null }>(
    'SELECT status, result_object_hash FROM saas_host_execution_receipt WHERE tenant_id = $1 AND task_id = $2',
    [tenant, taskId],
  );
  return result.rows[0];
}

/** Every reference row agrees with its manifest's `ref_count`. */
async function expectCountsConsistent(pool: ByokPool): Promise<void> {
  const drift = await pool.query(
    `SELECT m.tenant_id, m.hash, m.ref_count, count(r.hash) AS actual
       FROM object_manifest m
       LEFT JOIN object_reference r ON r.tenant_id = m.tenant_id AND r.hash = m.hash
      GROUP BY m.tenant_id, m.hash, m.ref_count
     HAVING m.ref_count <> count(r.hash)`,
  );
  expect(drift.rows).toEqual([]);
}

async function injectReferenceFault(pool: ByokPool, refKind: string): Promise<void> {
  await pool.query(`CREATE OR REPLACE FUNCTION inject_3325_reference_fault() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.ref_kind = '${refKind}' THEN
        RAISE EXCEPTION 'injected #3325 object_reference fault for %', NEW.ref_kind;
      END IF;
      RETURN NEW;
    END $$`);
  await pool.query(`CREATE TRIGGER inject_3325_reference_fault BEFORE INSERT ON object_reference
    FOR EACH ROW EXECUTE FUNCTION inject_3325_reference_fault()`);
}

async function clearReferenceFault(pool: ByokPool): Promise<void> {
  await pool.query('DROP TRIGGER IF EXISTS inject_3325_reference_fault ON object_reference');
}

describe.skipIf(SKIP_DATAPLANE)(`SaaS Host terminal receipt and object references commit together (#3325) — ${SKIP_REASON}`, () => {
  it.each<Entry>(['settleReceipt', 'putReceipt'])(
    '%s: an artifact reference fault leaves no terminal and no partial reference; retry and lost-reply replay keep exactly one',
    async (entry) => {
      const TENANT = tenantId(`r3a-fault-${entry.toLowerCase()}`);
      const substrate = await openSubstrate([TENANT]);
      const { pool } = substrate.scope;
      try {
        const store = substrate.store();
        const first = await committedArtifact(substrate, TENANT);
        const second = await committedArtifact(substrate, TENANT);
        // An offloaded body as well, so the body pin and the artifact pins are both on the line.
        const terminal = receipt(TENANT, 'task-fault', { artifacts: [second, first], note: 'x'.repeat(INLINE_LIMIT * 4) });

        await injectReferenceFault(pool, 'saas_host_artifact');
        await expect(settle(store, entry, TENANT, terminal)).rejects.toThrow(/injected #3325/);

        // Nothing of the terminal is observable: no receipt row, no body pin, no artifact pin.
        expect(await receiptRow(pool, TENANT, 'task-fault')).toBeUndefined();
        expect(await referencesOf(pool, TENANT, 'task-fault')).toEqual([]);
        expect((await manifestOf(pool, TENANT, first.contentHash))?.ref_count).toBe(0);
        expect((await manifestOf(pool, TENANT, second.contentHash))?.ref_count).toBe(0);

        await clearReferenceFault(pool);
        await settle(store, entry, TENANT, terminal);
        const row = await receiptRow(pool, TENANT, 'task-fault');
        expect(row?.status).toBe('complete');
        const expected = [
          { hash: first.contentHash, ref_kind: 'saas_host_artifact' },
          { hash: second.contentHash, ref_kind: 'saas_host_artifact' },
        ].sort((a, b) => a.hash.localeCompare(b.hash));
        expect(await referencesOf(pool, TENANT, 'task-fault')).toEqual([
          ...expected,
          { hash: row!.result_object_hash!, ref_kind: 'saas_host_receipt' },
        ]);

        // The reply to a committed settlement was lost and the worker replays it.
        await store.settleReceipt(TENANT, terminal).then((outcome) => expect(outcome.settled).toBe(true));
        await store.settleReceipt(TENANT, terminal).then((outcome) => expect(outcome.settled).toBe(true));
        expect(await referencesOf(pool, TENANT, 'task-fault')).toHaveLength(3);
        expect((await manifestOf(pool, TENANT, first.contentHash))?.ref_count).toBe(1);
        expect((await manifestOf(pool, TENANT, row!.result_object_hash!))?.ref_count).toBe(1);
        expect(await store.getReceipt(TENANT, 'task-fault')).toEqual(terminal);
        await expectCountsConsistent(pool);
      } finally {
        await clearReferenceFault(pool).catch(() => {});
        await substrate.scope.dispose();
      }
    },
  );

  it('a fault on the offloaded body pin also leaves no terminal row', async () => {
    const TENANT = tenantId('r3a-body-fault');
    const substrate = await openSubstrate([TENANT]);
    const { pool } = substrate.scope;
    try {
      const store = substrate.store();
      const artifact = await committedArtifact(substrate, TENANT);
      const terminal = receipt(TENANT, 'task-body', { artifacts: [artifact], note: 'y'.repeat(INLINE_LIMIT * 4) });
      await injectReferenceFault(pool, 'saas_host_receipt');
      await expect(store.settleReceipt(TENANT, terminal)).rejects.toThrow(/injected #3325/);
      expect(await receiptRow(pool, TENANT, 'task-body')).toBeUndefined();
      expect(await referencesOf(pool, TENANT, 'task-body')).toEqual([]);
      await expectCountsConsistent(pool);
    } finally {
      await clearReferenceFault(pool).catch(() => {});
      await substrate.scope.dispose();
    }
  });

  it('two instances racing different terminals: one winner, the loser adds no pin, counts stay exact', async () => {
    const TENANT = tenantId('r3a-race');
    const substrate = await openSubstrate([TENANT]);
    const { pool } = substrate.scope;
    const otherPool = substrate.scope.openRestartPool(8);
    try {
      const left = substrate.store();
      const right = substrate.store(otherPool);
      for (let round = 0; round < 8; round += 1) {
        const taskId = `task-race-${String(round)}`;
        const shared = await committedArtifact(substrate, TENANT);
        const onlyLeft = await committedArtifact(substrate, TENANT);
        const onlyRight = await committedArtifact(substrate, TENANT);
        const leftTerminal = receipt(TENANT, taskId, { artifacts: [shared, onlyLeft], note: `L${'l'.repeat(INLINE_LIMIT * 2)}` });
        const rightTerminal = receipt(TENANT, taskId, {
          artifacts: [onlyRight, shared],
          note: `R${'r'.repeat(INLINE_LIMIT * 2)}`,
          state: 'failed',
        });
        const [a, b] = await Promise.all([left.settleReceipt(TENANT, leftTerminal), right.settleReceipt(TENANT, rightTerminal)]);
        expect([a.settled, b.settled].filter(Boolean)).toHaveLength(1);
        const winnerLeft = a.settled;
        const winner = winnerLeft ? leftTerminal : rightTerminal;
        const loserOnly = winnerLeft ? onlyRight : onlyLeft;
        const winnerOnly = winnerLeft ? onlyLeft : onlyRight;
        const row = await receiptRow(pool, TENANT, taskId);
        expect(row?.status).toBe(winner.status);
        expect(await referencesOf(pool, TENANT, taskId)).toEqual(
          [
            { hash: shared.contentHash, ref_kind: 'saas_host_artifact' },
            { hash: winnerOnly.contentHash, ref_kind: 'saas_host_artifact' },
            { hash: row!.result_object_hash!, ref_kind: 'saas_host_receipt' },
          ].sort((x, y) => (x.ref_kind === y.ref_kind ? x.hash.localeCompare(y.hash) : x.ref_kind.localeCompare(y.ref_kind))),
        );
        expect((await manifestOf(pool, TENANT, loserOnly.contentHash))?.ref_count).toBe(0);
        expect((await manifestOf(pool, TENANT, shared.contentHash))?.ref_count).toBe(1);
        // The loser's own offloaded body is committed but unpinned: an orphan for GC, never a pin.
        const pinnedBodies = await pool.query<{ hash: string }>(
          `SELECT m.hash FROM object_manifest m
            WHERE m.tenant_id = $1 AND m.ref_count <> 0
              AND NOT EXISTS (SELECT 1 FROM object_reference ref
                               WHERE ref.tenant_id = m.tenant_id AND ref.hash = m.hash AND ref.ref_kind = 'saas_host_artifact')
              AND NOT EXISTS (SELECT 1 FROM saas_host_execution_receipt r
                               WHERE r.tenant_id = m.tenant_id AND r.result_object_hash = m.hash)`,
          [TENANT],
        );
        expect(pinnedBodies.rows).toEqual([]);
      }
      await expectCountsConsistent(pool);
    } finally {
      await otherPool.end();
      await substrate.scope.dispose();
    }
  });

  it('same hash in two tenants, repeated references and several tasks keep per-tenant counts exact', async () => {
    const TENANT_A = tenantId('r3a-tenant-a');
    const TENANT_B = tenantId('r3a-tenant-b');
    const substrate = await openSubstrate([TENANT_A, TENANT_B]);
    const { pool } = substrate.scope;
    try {
      const store = substrate.store();
      const hash = randomHash();
      const inA = await committedArtifact(substrate, TENANT_A, hash);
      const inB = await committedArtifact(substrate, TENANT_B, hash);
      await Promise.all([
        store.settleReceipt(TENANT_A, receipt(TENANT_A, 'task-1', { artifacts: [inA, inA, inA] })),
        store.settleReceipt(TENANT_B, receipt(TENANT_B, 'task-1', { artifacts: [inB] })),
        store.settleReceipt(TENANT_A, receipt(TENANT_A, 'task-2', { artifacts: [inA] })),
      ]);
      expect(await referencesOf(pool, TENANT_A, 'task-1')).toEqual([{ hash, ref_kind: 'saas_host_artifact' }]);
      expect((await manifestOf(pool, TENANT_A, hash))?.ref_count).toBe(2);
      expect((await manifestOf(pool, TENANT_B, hash))?.ref_count).toBe(1);
      await expectCountsConsistent(pool);
    } finally {
      await substrate.scope.dispose();
    }
  });

  it('settlement racing markDeletePending never leaves a tombstone with a live reference', async () => {
    const TENANT = tenantId('r3a-delete-race');
    const substrate = await openSubstrate([TENANT]);
    const { pool } = substrate.scope;
    try {
      const store = substrate.store();
      let pinned = 0;
      let tombstoned = 0;
      for (let round = 0; round < 16; round += 1) {
        const artifact = await committedArtifact(substrate, TENANT);
        const taskId = `task-delete-${String(round)}`;
        const [settled, deleted] = await Promise.allSettled([
          store.settleReceipt(TENANT, receipt(TENANT, taskId, { artifacts: [artifact] })),
          substrate.core.objects.markDeletePending(TENANT, artifact.contentHash as ContentHash),
        ]);
        // The receipt always settles; whether the artifact is protected depends on who locked first.
        expect(settled.status).toBe('fulfilled');
        const manifest = await manifestOf(pool, TENANT, artifact.contentHash);
        const references = await referencesOf(pool, TENANT, taskId);
        if (deleted.status === 'fulfilled') {
          tombstoned += 1;
          expect(manifest).toEqual({ state: 'delete_pending', ref_count: 0 });
          expect(references).toEqual([]);
        } else {
          pinned += 1;
          expect(isCoreError(deleted.reason, 'object_state_invalid')).toBe(true);
          expect(manifest).toEqual({ state: 'committed', ref_count: 1 });
          expect(references).toEqual([{ hash: artifact.contentHash, ref_kind: 'saas_host_artifact' }]);
        }
      }
      expect(pinned + tombstoned).toBe(16);
      await expectCountsConsistent(pool);
    } finally {
      await substrate.scope.dispose();
    }
  });

  it('replaying a settled terminal repairs a missing artifact pin left by the old commit order, and never fabricates one', async () => {
    const TENANT = tenantId('r3a-legacy');
    const substrate = await openSubstrate([TENANT]);
    const { pool } = substrate.scope;
    try {
      const store = substrate.store();
      const live = await committedArtifact(substrate, TENANT);
      const gone = await committedArtifact(substrate, TENANT);
      const missing = randomHash();
      const pending = randomHash();
      await substrate.core.objects.putManifest(TENANT, { hash: pending, byteSize: 16n });
      const missingRef: BlobRef = { ...live, blobId: 'blob-missing', contentHash: missing };
      const pendingRef: BlobRef = { ...live, blobId: 'blob-pending', contentHash: pending };
      const terminal = receipt(TENANT, 'task-legacy', { artifacts: [live, gone, missingRef, pendingRef] });
      expect((await store.settleReceipt(TENANT, terminal)).settled).toBe(true);
      expect(await referencesOf(pool, TENANT, 'task-legacy')).toEqual(
        [live, gone].map((ref) => ({ hash: ref.contentHash, ref_kind: 'saas_host_artifact' })).sort((a, b) => a.hash.localeCompare(b.hash)),
      );

      // Reconstruct the pre-#3325 gap: the terminal committed, the artifact pins did not.
      await pool.query("DELETE FROM object_reference WHERE tenant_id = $1 AND ref_id = 'task-legacy'", [TENANT]);
      await pool.query(
        `UPDATE object_manifest SET ref_count = 0 WHERE tenant_id = $1 AND hash = ANY($2::text[])`,
        [TENANT, [live.contentHash, gone.contentHash]],
      );
      // Meanwhile GC took one of them.
      await substrate.core.objects.markDeletePending(TENANT, gone.contentHash as ContentHash);
      await substrate.core.objects.markDeleted(TENANT, gone.contentHash as ContentHash);

      // Identical replay is the idempotent repair; a conflicting terminal repairs nothing.
      const conflicting = await store.settleReceipt(TENANT, receipt(TENANT, 'task-legacy', { artifacts: [live], state: 'failed' }));
      expect(conflicting.settled).toBe(false);
      expect(await referencesOf(pool, TENANT, 'task-legacy')).toEqual([]);

      expect((await store.settleReceipt(TENANT, terminal)).settled).toBe(true);
      expect((await store.settleReceipt(TENANT, terminal)).settled).toBe(true);
      expect(await referencesOf(pool, TENANT, 'task-legacy')).toEqual([{ hash: live.contentHash, ref_kind: 'saas_host_artifact' }]);
      expect(await manifestOf(pool, TENANT, live.contentHash)).toEqual({ state: 'committed', ref_count: 1 });
      expect(await manifestOf(pool, TENANT, gone.contentHash)).toEqual({ state: 'deleted', ref_count: 0 });
      expect(await manifestOf(pool, TENANT, pending)).toEqual({ state: 'pending', ref_count: 0 });
      expect(await manifestOf(pool, TENANT, missing)).toBeUndefined();
      await expectCountsConsistent(pool);
    } finally {
      await substrate.scope.dispose();
    }
  });

  it('replaying a fully pinned terminal leaves references, counts and manifest rows untouched (#3334)', async () => {
    const TENANT = tenantId('r3a-replay-quiet');
    const substrate = await openSubstrate([TENANT]);
    const { pool } = substrate.scope;
    const start = clock.now();
    const manifests = async () => (await pool.query<{ hash: string; ref_count: number; updated_at: string }>(
      'SELECT hash, ref_count, updated_at FROM object_manifest WHERE tenant_id = $1 ORDER BY hash',
      [TENANT],
    )).rows;
    try {
      const store = substrate.store();
      const artifacts: BlobRef[] = [];
      for (let i = 0; i < 20; i += 1) artifacts.push(await committedArtifact(substrate, TENANT));
      // A body over the inline limit, so the replay also covers the `saas_host_receipt` pin.
      const terminal = receipt(TENANT, 'task-quiet', { artifacts, note: 'x'.repeat(2 * INLINE_LIMIT) });
      expect((await store.settleReceipt(TENANT, terminal)).settled).toBe(true);
      const pinned = await referencesOf(pool, TENANT, 'task-quiet');
      expect(pinned).toHaveLength(21);
      expect(pinned.filter((ref) => ref.ref_kind === 'saas_host_receipt')).toHaveLength(1);

      // A legacy gap on one artifact and a drifted count on another.
      const [gap, drift] = artifacts;
      await pool.query(
        "DELETE FROM object_reference WHERE tenant_id = $1 AND hash = $2 AND ref_id = 'task-quiet'",
        [TENANT, gap!.contentHash],
      );
      await pool.query('UPDATE object_manifest SET ref_count = 0 WHERE tenant_id = $1 AND hash = $2', [TENANT, gap!.contentHash]);
      await pool.query('UPDATE object_manifest SET ref_count = 5 WHERE tenant_id = $1 AND hash = $2', [TENANT, drift!.contentHash]);
      const beforeRepair = await manifests();

      // First replay repairs exactly those two rows.
      clock.advance(60_000);
      expect((await store.settleReceipt(TENANT, terminal)).settled).toBe(true);
      expect(await referencesOf(pool, TENANT, 'task-quiet')).toEqual(pinned);
      await expectCountsConsistent(pool);
      const repaired = await manifests();
      const touched = repaired.filter((row, i) => row.updated_at !== beforeRepair[i]!.updated_at).map((row) => row.hash);
      expect(touched.sort()).toEqual([gap!.contentHash, drift!.contentHash].sort());

      // Second replay: everything is pinned and counted, so nothing is written.
      clock.advance(60_000);
      expect((await store.settleReceipt(TENANT, terminal)).settled).toBe(true);
      expect(await referencesOf(pool, TENANT, 'task-quiet')).toEqual(pinned);
      expect(await manifests()).toEqual(repaired);
    } finally {
      clock.set(start);
      await substrate.scope.dispose();
    }
  });

  it('pins committed artifacts even when the store has no objectStorage configured', async () => {
    const TENANT = tenantId('r3a-no-storage');
    const substrate = await openSubstrate([TENANT]);
    const { pool } = substrate.scope;
    try {
      const store = substrate.store(pool, { objectStorage: false });
      const artifact = await committedArtifact(substrate, TENANT);
      await store.putReceipt(TENANT, receipt(TENANT, 'task-no-storage', { artifacts: [artifact] }));
      expect(await referencesOf(pool, TENANT, 'task-no-storage')).toEqual([
        { hash: artifact.contentHash, ref_kind: 'saas_host_artifact' },
      ]);
      // The guard that pin exists for: the referenced object cannot be tombstoned.
      await expect(substrate.core.objects.markDeletePending(TENANT, artifact.contentHash as ContentHash)).rejects.toSatisfy(
        (error: unknown) => isCoreError(error, 'object_state_invalid'),
      );
    } finally {
      await substrate.scope.dispose();
    }
  });
});
