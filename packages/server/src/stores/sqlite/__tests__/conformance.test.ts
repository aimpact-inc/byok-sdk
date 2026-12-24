import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryDeviceAssertionReplayAuthority, createMutableClock } from '@byok-sdk/core';
import { createWebCrypto } from '@byok-sdk/cloud';
import {
  ackAndCollectMailbox,
  conformanceMailbox,
  runActivityConformance,
  runAgentMessageDraftConformance,
  runApprovalTimelineConformance,
  runCloudConformance,
  runCoreConformance,
  type ActivityCompositionFactory,
  type ApprovalTimelineCompositionFactory,
  type CloudCompositionFactory,
  type CoreCompositionFactory,
} from '@byok-sdk/conformance';
import { createSqliteEmbeddedStores } from '..';
import { isSqliteAvailable } from '../../../sqlite-support';

function temporaryDatabase(): { readonly path: string; remove(): void } {
  const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-conformance-'));
  return {
    path: join(directory, 'stores.sqlite'),
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}

const coreFactory: CoreCompositionFactory = {
  create() {
    const database = temporaryDatabase();
    const clock = createMutableClock();
    const composition = createSqliteEmbeddedStores(
      { path: database.path },
      { clock, crypto: createWebCrypto() },
    );
    return {
      stores: composition.core,
      now: () => clock.now().toISOString(),
      advanceTime: (ms) => clock.advance(ms),
      dispose: async () => {
        await composition.close();
        database.remove();
      },
    };
  },
};

const cloudFactory: CloudCompositionFactory = {
  create() {
    const database = temporaryDatabase();
    const clock = createMutableClock();
    const composition = createSqliteEmbeddedStores(
      { path: database.path },
      { clock, crypto: createWebCrypto() },
    );
    const stores = composition.cloud;
    return {
      presence: composition.core.presence,
      // The embedded server composes no durable replay ledger; a Host pairs it with the reference one.
      replay: new InMemoryDeviceAssertionReplayAuthority(),
      stores: {
        activity: stores.activity,
        approvals: stores.approvals,
        agentMessageDraft: stores.agentMessageDraft,
        devices: stores.devices,
        pairingCodes: stores.pairingCodes,
        pairing: stores.pairing,
        nonces: stores.nonces,
        dedup: stores.dedup,
        tasks: stores.tasks,
        steerRefusals: stores.steerRefusals,
        cancellations: stores.cancellations,
        receipts: stores.receipts,
        egress: stores.egress,
        proofReceipts: stores.proofReceipts,
        blobs: stores.blobs,
        rateLimiter: stores.rateLimiter,
        taskArchive: stores.taskArchive,
      },
      now: () => clock.now().toISOString(),
      advanceTime: (ms) => clock.advance(ms),
      landBlobBytes: async ({ grant, bytes }) => {
        const result = await composition.blobContentProxy.writeContent(grant.blobId, bytes);
        if (!result.ok) throw new Error(`SQLite write refused the bytes: ${result.reason}`);
      },
      commitBlob: async (tenant, reservation, observation) => {
        await composition.core.objects.commit(tenant, {
          hash: reservation.contentHash,
          ...observation,
        });
      },
      retireCancellationDelivery: (tenant, deviceId) =>
        ackAndCollectMailbox(composition.core.mailbox, tenant, deviceId),
      mailbox: conformanceMailbox(composition.core),
      // No failMailboxExpiry: this composition holds its file EXCLUSIVE, and its
      // retirement is one coordinator transaction that any throw rolls back.
      // Every SQLite write is one serialized transaction: nothing interleaves with a retirement.
      holdMailboxExpiry: async () => async () => undefined,
      dispose: async () => {
        await composition.close();
        database.remove();
      },
    };
  },
};

/** A durable store from a fresh embedded composition, one temp file per case. */
function sqliteStore<T>(pick: (stores: ReturnType<typeof createSqliteEmbeddedStores>) => T) {
  const database = temporaryDatabase();
  const clock = createMutableClock();
  const composition = createSqliteEmbeddedStores(
    { path: database.path },
    { clock, crypto: createWebCrypto() },
  );
  return {
    store: pick(composition),
    clock,
    advanceTime: (ms: number) => clock.advance(ms),
    dispose: async () => {
      await composition.close();
      database.remove();
    },
  };
}

const activityFactory: ActivityCompositionFactory = { create: () => sqliteStore((stores) => stores.cloud.activity) };
const approvalFactory: ApprovalTimelineCompositionFactory = { create: () => sqliteStore((stores) => stores.cloud.approvals) };

if (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') {
  runCoreConformance('server SQLite embedded', coreFactory);
  runCloudConformance('server SQLite embedded', cloudFactory);
  runActivityConformance('server SQLite embedded', activityFactory);
  runApprovalTimelineConformance('server SQLite embedded', approvalFactory);
  runAgentMessageDraftConformance('server SQLite embedded', { create: () => sqliteStore((stores) => stores.cloud.agentMessageDraft) });
}
