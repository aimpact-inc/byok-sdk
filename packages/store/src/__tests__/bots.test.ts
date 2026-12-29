import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
// By its path, because that package depends on this one, and the suite is no part of what it publishes.
import { runBotStoreRules } from '../../../bot-collaboration/src/next/store/__tests__/store-rules.js';
import { createMutableClock } from '../clock.js';
import { migrate } from '../migrate';
import { PostgresObjectStore } from '../stores/core/objects';
import { PostgresDeviceDirectory } from '../stores/devices';
import { PostgresRunStore } from '../stores/runs';
import { SKIP_DATAPLANE, SKIP_REASON, createDataplaneScope } from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));

if (SKIP_DATAPLANE) {
  describe.skip(`store of the Bots [postgres] — ${SKIP_REASON}`, () => {
    it('needs a Postgres substrate', () => undefined);
  });
} else {
  runBotStoreRules('postgres', async () => {
    const scope = await createDataplaneScope();
    await migrate(scope.pool, DEPLOY_SQL);
    const clock = createMutableClock();
    const second = scope.openRestartPool();
    const open = (pool: typeof scope.pool) => ({
      store: new PostgresRunStore(pool, clock),
      devices: new PostgresDeviceDirectory(pool, clock),
      objects: new PostgresObjectStore(pool, clock, { deleteObject: async () => { throw new Error('not used'); } }),
    });
    return {
      processes: [open(scope.pool), open(second)],
      dispose: async () => {
        await second.end();
        await scope.dispose();
      },
    };
  });
}
