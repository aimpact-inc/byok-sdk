import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../../../clock.js';
import { App, Runs, createHmacTokenSigner, createWebCrypto } from '@byok-sdk/host';
import type { CloudStores } from '../../ports.js';
import {
  runAgentMessageDraftConformance,
  runCloudConformance,
  runCoreConformance,
  runDeviceAssertionReplayConformance,
  runPairingSimulatorConformance,
  type CloudCompositionFactory,
  type CoreCompositionFactory,
  type PairingSimulatorCompositionFactory,
} from '@byok-sdk/conformance';
import { createSqliteEmbeddedStores } from '../index';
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
  // A Host composes its own limiter; the suites need one that admits everything.
  const cloud: CloudStores = { ...composition.cloud, rateLimiter: { consume: async () => ({ allowed: true }) } };
  return {
    composition: { ...composition, cloud },
    clock,
    crypto,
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
    const { composition, now, advanceTime, dispose } = openComposition();
    const stores = composition.cloud;
    return {
      presence: composition.core.presence,
      // The embedded server composes no durable replay ledger; its Host keeps one in the process.
      replay: new ProcessLocalDeviceAssertionReplayAuthority(),
      stores: {
        agentMessageDraft: stores.agentMessageDraft,
        devices: stores.devices,
        pairingCodes: stores.pairingCodes,
        pairing: stores.pairing,
        nonces: stores.nonces,
        receipts: stores.receipts,
        proofReceipts: stores.proofReceipts,
        blobs: stores.blobs,
        rateLimiter: stores.rateLimiter,
      },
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
      dispose,
    };
  },
};

/**
 * The SDK mounts no admin route, so pairing codes, presence and revocation come
 * from the `App` in this process. Presence throttling is off: the
 * suite asserts what the surface accepts, and a 429 would be timing.
 */
const simulatorFactory: PairingSimulatorCompositionFactory = {
  create() {
    const { composition, clock, crypto, dispose } = openComposition();
    const { core, cloud: stores, blobContentProxy, proofReceiptAuthority } = composition;
    const tenant = tenantId('pairing-simulator');
    const app = new App({
      runs: new Runs(composition.runs, { devices: stores.devices, drafts: stores.agentMessageDraft, board: composition.core.board }),
      core,
      stores,
      blobContentProxy,
      proofReceiptRetention: { authority: proofReceiptAuthority },
      clock,
      crypto,
      tokenSigner: createHmacTokenSigner(globalThis.crypto.getRandomValues(new Uint8Array(32)), clock),
      presenceMinimumIntervalMs: 0,
    });
    return {
      baseUrl: 'http://host.test',
      fetch: async (input, init) => app.fetch(new Request(input, init)),
      createPairingCode: async () => (await app.createPairingCode(tenant, { productId: 'conformance-product' })).code,
      host: {
        listPresence: () => app.listPresence(tenant),
        revokeDevice: (deviceId) => app.revokeDevice(tenant, deviceId),
      },
      dispose,
    };
  },
};

if (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') {
  runCoreConformance('server SQLite embedded', coreFactory);
  runCloudConformance('server SQLite embedded', cloudFactory);
  runDeviceAssertionReplayConformance('server process-local', { create: () => ({ replay: new ProcessLocalDeviceAssertionReplayAuthority() }) });
  runPairingSimulatorConformance('server SQLite embedded', simulatorFactory);
  runAgentMessageDraftConformance('server SQLite embedded', {
    create: () => {
      const { composition, clock, advanceTime, dispose } = openComposition();
      const { runs: store, core, cloud, proofReceiptAuthority } = composition;
      return { store: cloud.agentMessageDraft, process: { store, core, cloud, proofReceiptAuthority }, clock, advanceTime, dispose };
    },
  });
}
