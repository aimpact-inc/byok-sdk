import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { CLOUD_CAPABILITIES, createWebCrypto, fullCapabilityDeclaration } from '@byok-sdk/cloud';
import { runAttemptRulesConformance } from '@byok-sdk/conformance';
import { createMutableClock } from '@byok-sdk/core';
import { migrate } from '../migrate';
import { createPostgresCoreStores } from '../stores/core/index';
import { createPostgresCloudStores } from '../stores/index';
import { PostgresProofReceiptRetentionAuthority } from '../stores/proof-receipts';
import {
  createDataplaneScope,
  OBJECT_STORE_ACCESS_KEY_ID,
  OBJECT_STORE_REGION,
  OBJECT_STORE_SECRET_ACCESS_KEY,
  S3_ENDPOINT,
  SKIP_DATAPLANE,
  SKIP_REASON,
} from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));

if (SKIP_DATAPLANE) {
  describe.skip(`attempt rules of byok-rust [postgres] — ${SKIP_REASON}`, () => {
    it('needs a dataplane substrate', () => undefined);
  });
} else {
  runAttemptRulesConformance('postgres', async () => {
    const scope = await createDataplaneScope();
    await migrate(scope.pool, DEPLOY_SQL);
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const pool = scope.pool;
    // The suite moves no blob, so nothing asks for this bucket and none is created.
    const objectStorage = {
      endpoint: S3_ENDPOINT!,
      bucket: 'attempt-rules-unused',
      accessKeyId: OBJECT_STORE_ACCESS_KEY_ID,
      secretAccessKey: OBJECT_STORE_SECRET_ACCESS_KEY,
      region: OBJECT_STORE_REGION,
      signingClock: clock,
    };
    const full = fullCapabilityDeclaration();
    return {
      options: {
        core: createPostgresCoreStores({ pool, clock, objectStorage }),
        // The clock stands still, so the bucket never refills.
        cloud: await createPostgresCloudStores({ rateLimit: { tokensPerSecond: 1, burst: 1_000_000 }, pool, clock, crypto, objectStorage }),
        proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(pool) },
        capabilities: { ...full, capabilities: full.capabilities.filter((capability) => capability !== CLOUD_CAPABILITIES.blobsContentProxy) },
        clock,
        crypto,
      },
      dispose: () => scope.dispose(),
    };
  }, console.info);
}
