import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAppConformance } from '@byok-sdk/conformance';
import { createWebCrypto } from '@byok-sdk/host';
import { describe, it } from 'vitest';
import { createMutableClock } from '../clock.js';
import { migrate } from '../migrate';
import { isSqliteAvailable, openSqliteDatabase } from '../sqlite-support';
import { createPostgresCoreStores } from '../stores/core/index';
import { createPostgresCloudStores } from '../stores/index';
import { PostgresProofReceiptRetentionAuthority } from '../stores/proof-receipts';
import { TokenBucketRateLimiter } from '../stores/rate-limiter';
import { PostgresRunStore } from '../stores/runs';
import { createSqliteEmbeddedStores } from '../stores/sqlite/index';
import { SKIP_DATAPLANE, SKIP_REASON, createDataplaneScope, createObjectStorageScope } from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const RATE = { tokensPerSecond: 1_000, burst: 1_000 };

if (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') {
  runAppConformance('sqlite', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-app-'));
    const path = join(directory, 'host.sqlite');
    const clock = createMutableClock();
    return {
      clock,
      open: async () => {
        const { runs, core, cloud, proofReceiptAuthority, close } = createSqliteEmbeddedStores({ path }, { clock, crypto: createWebCrypto() });
        return { store: runs, core, proofReceiptAuthority, cloud: { ...cloud, rateLimiter: new TokenBucketRateLimiter(RATE, clock) }, close };
      },
      dump: async () => {
        const db = openSqliteDatabase(path);
        try {
          const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
          return tables.flatMap(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all().map((row) => `${name} ${JSON.stringify(row)}`)).join('\n');
        } finally {
          db.close();
        }
      },
      dispose: async () => rmSync(directory, { recursive: true, force: true }),
    };
  }, { sharesDatabase: false });
}

if (SKIP_DATAPLANE) {
  describe.skip(`Host [postgres] — ${SKIP_REASON}`, () => {
    it('needs a Postgres substrate', () => undefined);
  });
} else {
  runAppConformance('postgres', async () => {
    const scope = await createDataplaneScope();
    await migrate(scope.pool, DEPLOY_SQL);
    const objectStorage = (await createObjectStorageScope()).config;
    const clock = createMutableClock();
    return {
      clock,
      open: async () => {
        const pool = scope.openRestartPool();
        return {
          store: new PostgresRunStore(pool, clock),
          proofReceiptAuthority: new PostgresProofReceiptRetentionAuthority(pool),
          core: createPostgresCoreStores({ pool, clock, objectStorage }),
          cloud: await createPostgresCloudStores({ rateLimit: RATE, pool, clock, crypto: createWebCrypto(), objectStorage }),
          close: () => pool.end(),
        };
      },
      dump: async () => {
        const { rows } = await scope.pool.query<{ name: string }>(
          "SELECT quote_ident(table_name) AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'",
          [scope.schema],
        );
        const texts = await Promise.all(rows.map(async ({ name }) => (
          await scope.pool.query<{ text: string }>(`SELECT t::text AS text FROM ${name} t`)
        ).rows.map(({ text }) => `${name} ${text}`)));
        return texts.flat().join('\n');
      },
      dispose: () => scope.dispose(),
    };
  }, { sharesDatabase: true });
}
