/**
 * `Runs.redact` inside local workerd over Hyperdrive and the `./runtime`
 * stores. Node writes the runs and scans the result, as in
 * `task-redaction.test.ts`.
 *
 * The gate is the live Worker gate of this package: `BYOK_TEST_WORKER_DATAPLANE=1`
 * opts in, and `BYOK_REQUIRE_WORKER_DATAPLANE=1` (set by the CI dataplane job)
 * makes a skip a hard failure. The Worker deletes an object, so the S3 half of
 * the substrate is required as well.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tenantId } from '@byok-sdk/kernel';
import { migrate } from '../migrate';
import {
  COMPOSE_COMMAND,
  POSTGRES_URL_ENV,
  S3_ENDPOINT_ENV,
  SKIP_DATAPLANE,
  createDataplaneScope,
  createObjectStorageScope,
} from './support/dataplane';
import { createCanary, finishRun, openContentHost, pairContentDevice, startRun } from './support/content-flow';
import { readObjects, rowsMarkedBy, scanObjects, scanPostgres, type Hits } from './support/plaintext-scan';
import { PACKAGE_DIR, startWranglerDev } from './support/wrangler';

const OPT_IN_ENV = 'BYOK_TEST_WORKER_DATAPLANE';
const REQUIRE_ENV = 'BYOK_REQUIRE_WORKER_DATAPLANE';
const RUN = process.env[OPT_IN_ENV] === '1' && !SKIP_DATAPLANE;
const SKIP_REASON =
  `${OPT_IN_ENV} is not set (or ${POSTGRES_URL_ENV} / ${S3_ENDPOINT_ENV} is unset), so the redaction Worker test is skipped. To run it:\n` +
  `  export ${OPT_IN_ENV}=1\n  ${COMPOSE_COMMAND}`;

if (process.env[REQUIRE_ENV] === '1' && !RUN) {
  // Thrown at import time, as worker-e2e does: a skipped suite reports a pass.
  throw new Error(`${REQUIRE_ENV}=1 but the redaction Worker gate is unmet.\n${SKIP_REASON}`);
}

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const WORKER_DIR = path.join(PACKAGE_DIR, 'src', '__tests__', 'fixtures', 'redaction-worker');
const TENANT = tenantId('tenant-redaction-worker');

describe.skipIf(!RUN)(`run redaction on workerd — ${SKIP_REASON}`, () => {
  it('redacts through ./runtime and Hyperdrive with zero canary hits and no change to a row of another run', async () => {
    const scope = await createDataplaneScope(2);
    const storage = await createObjectStorageScope();
    await migrate(scope.pool, DEPLOY_SQL);
    const worker = await startWranglerDev(
      WORKER_DIR,
      [
        `BYOK_S3_ENDPOINT:${storage.config.endpoint}`,
        `BYOK_S3_BUCKET:${storage.config.bucket}`,
        `BYOK_S3_ACCESS_KEY_ID:${storage.config.accessKeyId}`,
        `BYOK_S3_SECRET_ACCESS_KEY:${storage.config.secretAccessKey}`,
        `BYOK_S3_REGION:${storage.config.region}`,
      ],
      // The fixture's config has no `localConnectionString`; wrangler dev
      // reads the Hyperdrive string for binding BYOK_PG from this variable.
      { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_BYOK_PG: scope.connectionString },
    );
    try {
      const host = await openContentHost(scope.pool, storage);
      const device = await pairContentDevice(host, TENANT);
      const canaryA = createCanary('wa');
      const canaryB = createCanary('wb');
      await finishRun(host, device, 'run-a', canaryA, await startRun(host, device, 'run-a', canaryA));
      const { messageId, artifact } = await finishRun(host, device, 'run-b', canaryB, await startRun(host, device, 'run-b', canaryB));
      const marksB = [canaryB.core, 'run-b', messageId];
      const rowsB = await rowsMarkedBy(scope.pool, marksB);
      expect((await readObjects(storage)).size).toBe(2);

      const response = await fetch(`${worker.base}/redact`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenant: TENANT, run: 'run-a' }),
      });
      expect(response.status, worker.output()).toBe(200);
      // The clock of the Worker is far ahead of the test's, so the grace of both artifacts is over. The other run
      // still names its own.
      expect(await response.json()).toEqual({ redacted: true, removedObjects: 1 });

      const hits: Hits = new Map();
      await scanPostgres(scope.pool, canaryA.needles, hits);
      await scanObjects(storage, TENANT, canaryA.needles, hits);
      expect(Object.fromEntries(hits)).toEqual({});
      expect(await rowsMarkedBy(scope.pool, marksB)).toEqual(rowsB);
      expect([...(await readObjects(storage)).keys()]).toEqual([`tenants/${TENANT}/objects/sha256/${artifact.contentHash.slice('sha256:'.length)}`]);
    } finally {
      // workerd's connections close with it, before the scope drops its role.
      await worker.stop();
      await scope.dispose();
    }
  }, 240_000);
});
