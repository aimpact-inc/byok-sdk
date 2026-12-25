import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMutableClock, tenantId } from '@byok-sdk/core';
import { capabilityDeclarationForPorts, createByokCloud, createHmacTokenSigner, createInProcessMailboxWake, createWebCrypto, type CloudStores } from '@byok-sdk/cloud';
import {
  ackAndCollectMailbox,
  conformanceMailbox,
  runActivityConformance,
  runAgentMessageDraftConformance,
  runApprovalTimelineConformance,
  runCloudConformance,
  runCoreConformance,
  runDeviceAssertionReplayConformance,
  runPairingSimulatorConformance,
  type ActivityCompositionFactory,
  type ApprovalTimelineCompositionFactory,
  type CloudCompositionFactory,
  type ConformanceHostOptions,
  type CoreCompositionFactory,
  type PairingSimulatorCompositionFactory,
} from '@byok-sdk/conformance';
import { createSqliteEmbeddedStores } from '..';
import { isSqliteAvailable } from '../../../sqlite-support';
import { ProcessLocalDeviceAssertionReplayAuthority } from '../../process-local/device-assertion-replay';

function temporaryDatabase(): { readonly path: string; remove(): void } {
  const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-conformance-'));
  return {
    path: join(directory, 'stores.sqlite'),
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}

/** A fresh embedded composition over a temp file of its own. */
function openComposition() {
  const database = temporaryDatabase();
  const clock = createMutableClock();
  const crypto = createWebCrypto();
  const composition = createSqliteEmbeddedStores({ path: database.path }, { clock, crypto });
  const { core, blobContentProxy, proofReceiptAuthority } = composition;
  // A Host composes its own limiter; the suites need one that admits everything.
  const cloud: CloudStores = { ...composition.cloud, rateLimiter: { consume: async () => ({ allowed: true }) } };
  return {
    composition: { ...composition, cloud },
    clock,
    host: (): ConformanceHostOptions => ({
      core, cloud, blobContentProxy, clock, crypto,
      proofReceiptRetention: { authority: proofReceiptAuthority },
      capabilities: capabilityDeclarationForPorts({ blobContentProxy }),
    }),
    now: () => clock.now().toISOString(),
    advanceTime: (ms: number) => clock.advance(ms),
    dispose: async () => {
      await composition.close();
      database.remove();
    },
  };
}

const coreFactory: CoreCompositionFactory = {
  create() {
    const { composition, now, advanceTime, dispose } = openComposition();
    return { stores: composition.core, now, advanceTime, dispose };
  },
};

const cloudFactory: CloudCompositionFactory = {
  create() {
    const { composition, host, now, advanceTime, dispose } = openComposition();
    const stores = composition.cloud;
    return {
      presence: composition.core.presence,
      // The embedded server composes no durable replay ledger; its Host keeps one in the process.
      replay: new ProcessLocalDeviceAssertionReplayAuthority(),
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
      host,
      now,
      advanceTime,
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
      dispose,
    };
  },
};

/** A durable store from a fresh embedded composition, one temp file per case. */
function sqliteStore<T>(pick: (stores: ReturnType<typeof openComposition>['composition']) => T) {
  const { composition, clock, host, advanceTime, dispose } = openComposition();
  return { store: pick(composition), clock, host, advanceTime, dispose };
}

const activityFactory: ActivityCompositionFactory = { create: () => sqliteStore((stores) => stores.cloud.activity) };
const approvalFactory: ApprovalTimelineCompositionFactory = { create: () => sqliteStore((stores) => stores.cloud.approvals) };

/**
 * The SDK mounts no admin route, so pairing codes, presence and revocation come
 * from the cloud's in-process control plane. Presence throttling is off: the
 * suite asserts what the surface accepts, and a 429 would be timing.
 */
const simulatorFactory: PairingSimulatorCompositionFactory = {
  create() {
    const { host, clock, dispose } = openComposition();
    const tenant = tenantId('pairing-simulator');
    const cloud = createByokCloud({
      ...host(),
      mailboxWake: createInProcessMailboxWake(),
      tokenSigner: createHmacTokenSigner(globalThis.crypto.getRandomValues(new Uint8Array(32)), clock),
      presenceMinimumIntervalMs: 0,
    });
    return {
      baseUrl: 'http://cloud.test',
      fetch: async (input, init) => cloud.fetch(new Request(input, init)),
      createPairingCode: async () => (await cloud.createPairingCode(tenant, { productId: 'conformance-product' })).code,
      host: {
        listPresence: () => cloud.listPresence(tenant),
        revokeDevice: (deviceId) => cloud.revokeDevice(tenant, deviceId),
      },
      dispose,
    };
  },
};

if (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') {
  runCoreConformance('server SQLite embedded', coreFactory);
  runCloudConformance('server SQLite embedded', cloudFactory);
  runActivityConformance('server SQLite embedded', activityFactory);
  runApprovalTimelineConformance('server SQLite embedded', approvalFactory);
  runDeviceAssertionReplayConformance('server process-local', { create: () => ({ replay: new ProcessLocalDeviceAssertionReplayAuthority() }) });
  runPairingSimulatorConformance('server SQLite embedded', simulatorFactory);
  runAgentMessageDraftConformance('server SQLite embedded', { create: () => sqliteStore((stores) => stores.cloud.agentMessageDraft) });
}
