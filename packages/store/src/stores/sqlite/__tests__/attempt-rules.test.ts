import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebCrypto, fullCapabilityDeclaration } from '@byok-sdk/host';
import { runAttemptRulesConformance } from '@byok-sdk/conformance';
import { createMutableClock } from '../../../clock.js';
import { describe } from 'vitest';
import { createSqliteEmbeddedStores } from '../index';
import { isSqliteAvailable } from '../../../sqlite-support';

const describeSqlite = (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') ? describe : describe.skip;

describeSqlite('SQLite', () => {
  runAttemptRulesConformance('server SQLite embedded', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-attempt-rules-'));
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const { core, cloud, blobContentProxy, proofReceiptAuthority, close } = createSqliteEmbeddedStores(
      { path: join(directory, 'stores.sqlite') },
      { clock, crypto },
    );
    return {
      options: {
        core,
        cloud: { ...cloud, rateLimiter: { consume: async () => ({ allowed: true }) } },
        blobContentProxy,
        proofReceiptRetention: { authority: proofReceiptAuthority },
        capabilities: fullCapabilityDeclaration(),
        clock,
        crypto,
      },
      dispose: async () => {
        await close();
        rmSync(directory, { recursive: true, force: true });
      },
    };
  }, console.info);
});
