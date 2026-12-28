import { createInProcessMailboxWake } from '../stores/in-process-wake.js';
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
import { describe, expect, it } from 'vitest';
import { tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../clock.js';
import {
  AGENT_HOME_CONTRACT_CAPABILITY,
  CLOUD_CAPABILITIES,
  createByokCloud,
  createHmacTokenSigner,
  createWebCrypto,
  fullCapabilityDeclaration,
} from '@byok-sdk/host';
import { decodeEnvelope } from '@byok-sdk/wire';
import { ackAndCollectMailbox, conformanceMailbox, runCloudConformance, type CloudCompositionFactory } from '@byok-sdk/conformance';
import { migrate } from '../migrate';
import { createPostgresCloudStores } from '../stores/index';
import { createPostgresCoreStores } from '../stores/core/index';
import {
  createDataplaneScope,
  createObjectStorageScope,
  SKIP_DATAPLANE,
  SKIP_REASON,
} from './support/dataplane';
import { postgresHost } from './support/host';
import { PostgresProofReceiptRetentionAuthority } from '../stores/proof-receipts';
import { PostgresDeviceAssertionReplayAuthority } from '../stores/device-assertion-replay';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const OFFER_TENANT = tenantId('tenant-offer-sequence');
const OFFER_AGENT = { agentRef: { agentId: 'offer-sequence-agent', profileRevision: 'rev-1' }, session: { mode: 'resume' as const, sessionRef: 'offer-sequence-session' }, target: { lane: 'auto' as const } };

const postgresFactory: CloudCompositionFactory = {
  async create() {
    const scope = await createDataplaneScope();
    await migrate(scope.pool, DEPLOY_SQL);
    // A real bucket on the real SeaweedFS, not a stand-in: the blobs dimension
    // asserts what a grant does, and a grant nobody could redeem would be a
    // pass with nothing behind it.
    const objectStorage = await createObjectStorageScope();

    const clock = createMutableClock();
    const { e2eeMember, ...stores } = await createPostgresCloudStores({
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
      e2eeMember: e2eeMember!,
      replay: new PostgresDeviceAssertionReplayAuthority(scope.pool),
      stores,
      host: () => postgresHost(scope.pool, clock),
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
      retireCancellationDelivery: (tenant, deviceId) => ackAndCollectMailbox(core.mailbox, tenant, deviceId),
      mailbox: conformanceMailbox(core),
      // Triggers on this scope's `outbox`: retirement's expiry is SQL inside
      // the directory transaction, not a call through the mailbox port.
      failMailboxExpiry: async () => {
        await scope.pool.query(`CREATE OR REPLACE FUNCTION conformance_fail_expiry() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'injected mailbox expiry failure'; END $$`);
        await scope.pool.query(`CREATE TRIGGER conformance_fail_expiry BEFORE UPDATE ON outbox FOR EACH ROW
          WHEN (OLD.state = 'pending' AND NEW.state = 'expired') EXECUTE FUNCTION conformance_fail_expiry()`);
        return async () => {
          await scope.pool.query('DROP TRIGGER conformance_fail_expiry ON outbox');
        };
      },
      // The retirement transaction waits on a session advisory lock this case holds.
      holdMailboxExpiry: async () => {
        const holder = await scope.pool.connect();
        await holder.query(`SELECT pg_advisory_lock(${HOLD_EXPIRY_LOCK})`);
        await scope.pool.query(`CREATE OR REPLACE FUNCTION conformance_hold_expiry() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN PERFORM pg_advisory_xact_lock(${HOLD_EXPIRY_LOCK}); RETURN NEW; END $$`);
        await scope.pool.query(`CREATE OR REPLACE TRIGGER conformance_hold_expiry BEFORE UPDATE ON outbox FOR EACH ROW
          WHEN (OLD.state = 'pending' AND NEW.state = 'expired') EXECUTE FUNCTION conformance_hold_expiry()`);
        return async () => {
          await holder.query(`SELECT pg_advisory_unlock(${HOLD_EXPIRY_LOCK})`);
          holder.release();
        };
      },
      // An append's stream upsert fires BEFORE INSERT ahead of its conflict
      // check, so it waits here holding no stream lock; a retirement's own
      // upsert carries a cause and passes.
      holdMailboxAppend: async () => {
        const holder = await scope.pool.connect();
        await holder.query(`SELECT pg_advisory_lock(${HOLD_APPEND_LOCK})`);
        await scope.pool.query(`CREATE OR REPLACE FUNCTION conformance_hold_append() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN PERFORM pg_advisory_xact_lock(${HOLD_APPEND_LOCK}); RETURN NEW; END $$`);
        await scope.pool.query(`CREATE OR REPLACE TRIGGER conformance_hold_append BEFORE INSERT ON device_stream FOR EACH ROW
          WHEN (NEW.closed_cause IS NULL) EXECUTE FUNCTION conformance_hold_append()`);
        return async () => {
          await holder.query(`SELECT pg_advisory_unlock(${HOLD_APPEND_LOCK})`);
          holder.release();
        };
      },
      dispose: () => scope.dispose(),
    };
  },
};

/** Advisory lock key the hold above shares with its trigger; one case holds it at a time. */
const HOLD_EXPIRY_LOCK = 1119;
const HOLD_APPEND_LOCK = 1160;

if (SKIP_DATAPLANE) {
  // `runCloudConformance` opens its own `describe`, so the skip has to be
  // declared here rather than wrapped around it — and it says why.
  describe.skip(`cloud conformance [postgres] — ${SKIP_REASON}`, () => {
    it('needs a dataplane substrate', () => undefined);
  });
} else {
  runCloudConformance('postgres', postgresFactory);
}

describe.skipIf(SKIP_DATAPLANE)('Postgres offer delivery composition', () => {
  it('persists the exact sequence encoded into an offer envelope', async () => {
    const scope = await createDataplaneScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const objectStorage = await createObjectStorageScope();
      const clock = createMutableClock();
      const crypto = createWebCrypto();
      const core = createPostgresCoreStores({ pool: scope.pool, clock, objectStorage: objectStorage.config });
      const stores = await createPostgresCloudStores({
        rateLimit: { tokensPerSecond: 1_000, burst: 1_000 },
        pool: scope.pool,
        clock,
        crypto,
        objectStorage: objectStorage.config,
      });
      const full = fullCapabilityDeclaration();
      const cloud = createByokCloud({
        proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(scope.pool) },
        mailboxWake: createInProcessMailboxWake(),
        core,
        cloud: stores,
        crypto,
        tokenSigner: createHmacTokenSigner(new Uint8Array(32).fill(7), clock),
        clock,
        capabilities: {
          ...full,
          capabilities: full.capabilities.filter(
            (capability) => capability !== CLOUD_CAPABILITIES.blobsContentProxy,
          ),
        },
      });

      // Offers require durable registration, independently of presence (#413).
      await stores.devices.register(OFFER_TENANT, {
        deviceId: 'device-offer-sequence',
        productId: 'offer-sequence',
        deviceName: 'offer sequence fixture',
        devicePublicKey: 'fixture-public-key',
        proofKeyId: 'fixture-proof',
        proofKeyEpoch: 1,
        expectedDeviceDigest: null,
      });
      await stores.devices.recordCapabilities(OFFER_TENANT, {
        deviceId: 'device-offer-sequence',
        capabilities: [AGENT_HOME_CONTRACT_CAPABILITY],
      });

      // A limited append is admitted against the tenant entitlement (#411).
      await core.quota.writeEntitlement(OFFER_TENANT, {
        version: 1n,
        hardLimitBytes: 1_000_000_000n,
        maxObjectBytes: 100_000_000n,
        maxInlineBytes: 1_000_000n,
        mailboxLimitBytes: 100_000_000n,
        retentionPolicyId: 'test',
      });
      const first = await cloud.enqueueAgentOffer(OFFER_TENANT, 'device-offer-sequence', {
        payload: { ...OFFER_AGENT, instruction: 'prove the sequence boundary' },
      });
      const second = await cloud.enqueueAgentOffer(OFFER_TENANT, 'device-offer-sequence', {
        payload: { ...OFFER_AGENT, instruction: 'prove the next sequence too' },
      });
      const page = await core.mailbox.readAfter(OFFER_TENANT, {
        deviceId: 'device-offer-sequence',
        afterSeq: 0,
      });

      expect([first.seq, second.seq]).toEqual([1, 2]);
      expect(page.messages.map((message) => message.seq)).toEqual([first.seq, second.seq]);
      expect(page.messages.map((message) => decodeEnvelope(message.body).seq)).toEqual([
        first.seq,
        second.seq,
      ]);
      await expect(cloud.readTaskAttempt(OFFER_TENANT, first.taskId)).resolves.toMatchObject({
        status: 'offered',
      });
      await expect(cloud.readTaskAttempt(OFFER_TENANT, second.taskId)).resolves.toMatchObject({
        status: 'offered',
      });
    } finally {
      await scope.dispose();
    }
  });
});
