import { fileURLToPath } from 'node:url';
import { createWebCrypto } from '@byok-sdk/host';
import { runAgentMessageDraftConformance } from '@byok-sdk/conformance';
import { describe, it } from 'vitest';
import { createMutableClock } from '../clock.js';
import { migrate } from '../migrate';
import { createPostgresCoreStores } from '../stores/core/index';
import { createPostgresCloudStores } from '../stores/index';
import { PostgresProofReceiptRetentionAuthority } from '../stores/proof-receipts';
import { PostgresRunStore } from '../stores/runs';
import { createDataplaneScope, createObjectStorageScope, SKIP_DATAPLANE, SKIP_REASON } from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));

if (SKIP_DATAPLANE) {
  describe.skip(`Agent message draft [postgres] — ${SKIP_REASON}`, () => { it('needs a dataplane substrate', () => undefined); });
} else {
  runAgentMessageDraftConformance('postgres', {
    async create() {
      const scope = await createDataplaneScope();
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const { pool } = scope;
      const objectStorage = (await createObjectStorageScope()).config;
      const cloud = await createPostgresCloudStores({ rateLimit: { tokensPerSecond: 1_000, burst: 1_000 }, pool, clock, crypto: createWebCrypto(), objectStorage });
      return {
        store: cloud.agentMessageDraft,
        process: {
          store: new PostgresRunStore(pool, clock),
          core: createPostgresCoreStores({ pool, clock, objectStorage }),
          cloud,
          proofReceiptAuthority: new PostgresProofReceiptRetentionAuthority(pool),
        },
        clock,
        advanceTime: ms => clock.advance(ms),
        dispose: () => scope.dispose(),
      };
    },
  });
}
