import { fileURLToPath } from 'node:url';
import { attemptId, runConclusion, runId, tenantId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it } from 'vitest';
import { pairDevice } from '../../../conformance/src/cloud/host';
import { AGENT, DAY, NO_RETRY, OFFER } from '../../../conformance/src/rules/app-device';
import { createMutableClock } from '../clock.js';
import { migrate } from '../migrate';
import { createDataplaneScope, createObjectStorageScope, SKIP_DATAPLANE, SKIP_REASON } from './support/dataplane';
import { openPostgresHost } from './support/run-host';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const tenant = tenantId('home-busy-terminal');
const other = tenantId('home-busy-terminal-other');

describe.skipIf(SKIP_DATAPLANE)(`Postgres home-busy terminal — ${SKIP_REASON}`, () => {
  it.each(['agent_home_writer_busy', 'agent_home_reader_busy', undefined] as const)(
    'preserves code %s through a fresh Postgres composition', async (code) => {
      const scope = await createDataplaneScope();
      try {
        await migrate(scope.pool, DEPLOY_SQL);
        const clock = createMutableClock();
        const { config: objectStorage } = await createObjectStorageScope();
        const first = await openPostgresHost(scope.pool, clock, objectStorage);
        const device = await pairDevice(first, tenant);
        await device.greet(first);
        const now = BigInt(clock.now().getTime());
        await first.runs.submit(tenant, {
          run: runId('declined'), installation: device.id, offer: OFFER, home: { access: 'writer' }, wait: BigInt(DAY), retry: NO_RETRY,
        }, now);
        const attempt = attemptId('declined.1');
        const payload = { agentRef: AGENT, reason: 'display only', retryable: true, ...(code === undefined ? {} : { code }) };
        const terminal = createEnvelope('task.decline', payload, { taskId: attempt });
        expect(await device.say(first, terminal)).toEqual(['accepted']);
        const beforeRestart = await first.runs.terminal(tenant, attempt);
        expect(beforeRestart).toMatchObject({ envelope: terminal });

        const restarted = scope.openRestartPool();
        try {
          const { runs } = await openPostgresHost(restarted, clock, objectStorage);
          const afterRestart = await runs.terminal(tenant, attempt);
          expect(afterRestart).toEqual(beforeRestart);
          expect(afterRestart?.envelope.payload).toEqual(payload);
          expect(runConclusion((await runs.get(tenant, runId('declined')))!)).toEqual({ kind: 'declined', reason: 'display only' });
          expect(await runs.terminal(other, attempt)).toBeNull();
        } finally {
          await restarted.end();
        }
      } finally {
        await scope.dispose();
      }
    },
  );
});
