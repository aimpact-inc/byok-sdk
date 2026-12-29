/**
 * The Postgres composition running the complete cloud-local conformance suite.
 *
 * This file is the entire integration between the durable implementation and
 * the suite: a factory, and nothing else — the same size as the SQLite
 * sibling in `@byok-sdk/server`. If it ever needs more than that, the port
 * contract is what needs fixing, not this file. Not one assertion in
 * `runCloudConformance` knows which composition it is running against, and any
 * that needed to would be evidence of a port-contract bug to escalate.
 *
 * Each test gets a fresh schema, migrated from empty by the real runner over
 * the real `deploy/sql/` files. That makes "fresh install + migrate-up" (sprint
 * S4A.5) a property of every single test rather than a step someone remembers,
 * and it means the DDL under review is the DDL under test.
 *
 * The composition lives here rather than in the suite package because the
 * dependency direction has to stay one-way: `conformance → core + cloud`, and
 * `cloud-dataplane --devDep--> conformance`. Putting this file in the suite
 * package would make the suite depend on an adapter — the same cycle that
 * moving `CORE_PORT_*` into core's shipped source was meant to break.
 */
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { createMutableClock } from '../clock.js';
import { createWebCrypto } from '@byok-sdk/host';
import { runCloudConformance, type CloudCompositionFactory } from '@byok-sdk/conformance';
import { migrate } from '../migrate';
import { createPostgresCloudStores } from '../stores/index';
import { createPostgresCoreStores } from '../stores/core/index';
import {
  createDataplaneScope,
  createObjectStorageScope,
  SKIP_DATAPLANE,
  SKIP_REASON,
} from './support/dataplane';
import { PostgresDeviceAssertionReplayAuthority } from '../stores/device-assertion-replay';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));

const postgresFactory: CloudCompositionFactory = {
  async create() {
    const scope = await createDataplaneScope();
    await migrate(scope.pool, DEPLOY_SQL);
    // A real bucket on the real SeaweedFS, not a stand-in: the blobs dimension
    // asserts what a grant does, and a grant nobody could redeem would be a
    // pass with nothing behind it.
    const objectStorage = await createObjectStorageScope();

    const clock = createMutableClock();
    const cloud = await createPostgresCloudStores({
      rateLimit: { tokensPerSecond: 1_000, burst: 1_000 },
      pool: scope.pool,
      clock,
      crypto: createWebCrypto(),
      objectStorage: objectStorage.config,
      e2eeMember: true,
    });
    const core = createPostgresCoreStores({ pool: scope.pool, clock, objectStorage: objectStorage.config });

    return {
      presence: core.presence,
      e2eeMember: cloud.e2eeMember!,
      replay: new PostgresDeviceAssertionReplayAuthority(scope.pool),
      stores: {
        agentMessageDraft: cloud.agentMessageDraft,
        devices: cloud.devices,
        pairingCodes: cloud.pairingCodes,
        pairing: cloud.pairing,
        nonces: cloud.nonces,
        receipts: cloud.receipts,
        proofReceipts: cloud.proofReceipts,
        blobs: cloud.blobs,
        rateLimiter: cloud.rateLimiter,
      },
      now: () => clock.now().toISOString(),
      advanceTime: (ms: number) => {
        clock.advance(ms);
      },
      // A device redeems a grant by PUTting straight at the object store, and
      // so does this: nothing in the composition is in the byte path, which is
      // the fact the narrowed port exists to express. The signed headers must
      // be sent verbatim or SeaweedFS refuses the body.
      landBlobBytes: async ({ grant, declaration, bytes }) => {
        const response = await globalThis.fetch(grant.uploadUrl, {
          method: 'PUT',
          body: bytes,
          headers: { 'content-type': declaration.contentType },
        });
        if (!response.ok) {
          throw new Error(`the object store refused the upload: HTTP ${response.status} ${await response.text()}`);
        }
      },
      commitBlob: async (tenant, reservation, observation) => {
        await core.objects.commit(tenant, {
          hash: reservation.contentHash,
          ...observation,
        });
      },
      failPresenceDeletion: async () => {
        await scope.pool.query(`CREATE FUNCTION conformance_fail_presence() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'injected presence failure'; END $$`);
        await scope.pool.query(`CREATE TRIGGER conformance_fail_presence BEFORE DELETE ON device_presence FOR EACH ROW
          EXECUTE FUNCTION conformance_fail_presence()`);
        return async () => {
          await scope.pool.query('DROP TRIGGER conformance_fail_presence ON device_presence');
        };
      },
      dispose: () => scope.dispose(),
    };
  },
};

if (SKIP_DATAPLANE) {
  // `runCloudConformance` opens its own `describe`, so the skip has to be
  // declared here rather than wrapped around it — and it says why.
  describe.skip(`cloud conformance [postgres] — ${SKIP_REASON}`, () => {
    it('needs a dataplane substrate', () => undefined);
  });
} else {
  runCloudConformance('postgres', postgresFactory);
}
