/**
 * The hosted plaintext inventory (#654 S0-b).
 *
 * One canary text runs through the hosted wire on the real Postgres and S3
 * substrate: pairing (in the device name), the offer, progress, an Agent message
 * and the result (with a result document and an artifact blob). Then the test reads every column of every row in every
 * tenant table, every object in the bucket and the console output of the run,
 * and records each place that holds the canary.
 *
 * The table list comes from `pg_class` with the query that tenant erasure
 * runs (`PostgresTenantErasure#assertSchemaInventory` in `tenant-erasure.ts`),
 * not from a constant. A new table is scanned as soon as a migration adds it.
 *
 * The hits must equal `EXPECTED_PLAINTEXT`, and the inventory table in
 * `docs/security.md` must list the same set. A new column that stores content
 * fails this test until both lists name it. The run seals nothing. Where a
 * sealed task's ciphertext lands is checked by
 * `examples/hosted-bot-collaboration/src/sealed-zero-hit.test.ts` (#654 E6).
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { attemptId, runConclusion, runId, tenantId } from '@byok-sdk/kernel';
import { about, claim, started } from '../../../conformance/src/rules/app-device';
import { migrate } from '../migrate';
import { MESSAGE_OFFER, createCanary, finishRun, openContentHost, pairContentDevice, progress, startRun, submit } from './support/content-flow';
import { createDataplaneScope, createObjectStorageScope, SKIP_DATAPLANE, SKIP_REASON } from './support/dataplane';
import { record, scanObjects, scanPostgres, type Hits } from './support/plaintext-scan';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const SECURITY_DOC = fileURLToPath(new URL('../../../../docs/security.md', import.meta.url));
const INVENTORY_START = '<!-- hosted-plaintext-inventory:start -->';
const INVENTORY_END = '<!-- hosted-plaintext-inventory:end -->';

/**
 * Where the canary lands today: `table.column` for Postgres, `r2:<key pattern>`
 * for an object. The inventory table in `docs/security.md` lists the same set.
 */
const EXPECTED_PLAINTEXT = [
  'device.device_name',
  'device_request_receipts.body',
  'extension_rows.body',
  'r2:tenants/<tenant>/objects/sha256/<hex>',
  'requests.body',
];

const TENANT = tenantId('tenant-plaintext-inventory');
const CANARY = createCanary('inventory');

/** The first backticked cell of each row between the inventory markers in `docs/security.md`. */
async function documentedPlaintext(): Promise<string[]> {
  const doc = await readFile(SECURITY_DOC, 'utf8');
  const start = doc.indexOf(INVENTORY_START);
  const end = doc.indexOf(INVENTORY_END, start);
  if (start < 0 || end < 0) throw new Error(`docs/security.md has no ${INVENTORY_START} … ${INVENTORY_END} block`);
  return doc
    .slice(start, end)
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.split('`')[1]!);
}

describe.skipIf(SKIP_DATAPLANE)(`hosted plaintext inventory — ${SKIP_REASON}`, () => {
  it('finds the canary in exactly the locations docs/security.md lists', async () => {
    const scope = await createDataplaneScope();
    // What the flow writes to the console is scanned as well.
    const consoleSpies = (['debug', 'info', 'log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const objectStorage = await createObjectStorageScope();
      const host = await openContentHost(scope.pool, objectStorage);
      // A device name has at most 64 characters; the core alone is a needle.
      const device = await pairContentDevice(host, TENANT, `device ${CANARY.core}`);
      await finishRun(host, device, 'run', CANARY, await startRun(host, device, 'run', CANARY));
      expect(host.consumed).toEqual([`message ${CANARY.text}`]);
      expect(runConclusion((await host.runs.get(TENANT, runId('run')))!)).toMatchObject({ kind: 'completed' });

      const { needles } = CANARY;
      const hits: Hits = new Map();
      for (const spy of consoleSpies) {
        for (const args of spy.mock.calls) record(hits, 'log:console', format(...args), needles);
      }
      const tables = await scanPostgres(scope.pool, needles, hits);
      const objects = await scanObjects(objectStorage, TENANT, needles, hits);
      expect(tables).toBeGreaterThan(0);
      expect(objects).toBeGreaterThan(0);

      const found = Object.fromEntries([...hits].map(([location, forms]) => [location, [...forms].sort()]));
      const expected = [...EXPECTED_PLAINTEXT].sort();
      expect(Object.keys(found).sort(), `canary hits and their forms: ${JSON.stringify(found, null, 2)}`)
        .toEqual(expected);
      expect((await documentedPlaintext()).sort(), 'the docs/security.md inventory table').toEqual(expected);
    } finally {
      vi.restoreAllMocks();
      await scope.dispose();
    }
  }, 60_000);

  it('performs zero Postgres mutations on accepted and repeated live task.progress and plaintext task.artifact frames (GK-001, ADR-0018)', async () => {
    const scope = await createDataplaneScope(6);
    const objectStorage = await createObjectStorageScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const recordedSql: string[] = [];
      let recording = false;
      const recordSql = (first: unknown) => {
        if (!recording) return;
        const text = typeof first === 'string'
          ? first
          : typeof first === 'object' && first !== null && 'text' in first && typeof (first as { text?: unknown }).text === 'string'
            ? (first as { text: string }).text
            : '';
        if (text) recordedSql.push(text);
      };
      const instrumentedPool = Object.create(scope.pool) as typeof scope.pool;
      instrumentedPool.query = ((...args: unknown[]) => {
        recordSql(args[0]);
        return (scope.pool.query as (...a: unknown[]) => unknown)(...args);
      }) as typeof scope.pool.query;
      instrumentedPool.connect = (async () => {
        const client = await scope.pool.connect();
        const origQuery = client.query.bind(client);
        const wrapped = Object.create(client) as typeof client;
        wrapped.query = ((...args: unknown[]) => {
          recordSql(args[0]);
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        wrapped.release = (...args: Parameters<typeof client.release>) => client.release(...args);
        return wrapped;
      }) as typeof scope.pool.connect;

      const observedTypes: string[] = [];
      const host = await openContentHost(instrumentedPool, objectStorage, {
        observer: { onInboundCommitted: ({ envelope }) => { observedTypes.push(`${envelope.type}:${envelope.id}`); } },
      });
      const device = await pairContentDevice(host, TENANT);
      const attempt = attemptId('run.1');
      await submit(host, device, 'run', MESSAGE_OFFER);
      expect(await device.say(host, claim(device, attempt), started(attempt))).toEqual(['accepted', 'accepted']);

      const progressEnv = progress(attempt, 1, 'step 1');
      const artifactEnv = about('task.artifact', attempt, { name: 'note.txt', contentType: 'text/plain', inline: 'hello' });

      observedTypes.length = 0;
      recording = true;
      const outcomes = [];
      for (const envelope of [progressEnv, progressEnv, artifactEnv, artifactEnv]) outcomes.push(...await device.say(host, envelope));
      recording = false;

      expect(outcomes).toEqual(['accepted', 'duplicate', 'accepted', 'duplicate']);
      expect(observedTypes).toEqual([
        `task.progress:${progressEnv.id}`,
        `task.artifact:${artifactEnv.id}`,
      ]);
      const mutations = recordedSql.filter((sql) => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql));
      expect(mutations).toEqual([]);
    } finally {
      await scope.dispose();
    }
  });
});

describe('canary needles', () => {
  it('find the canary hex-, base64- and base64url-encoded at each byte offset', () => {
    const { needles } = CANARY;
    for (const offset of [0, 1, 2]) {
      // The core starts `offset` bytes after a 3-byte boundary of the encoded stream.
      const stream = Buffer.concat([randomBytes(3 + offset), Buffer.from(CANARY.text, 'utf8'), randomBytes(2)]);
      for (const [form, encoded] of [
        ['hex', stream.toString('hex')],
        [`base64+${offset}`, stream.toString('base64')],
        [`base64url+${offset}`, stream.toString('base64url')],
      ] as const) {
        const hits: Hits = new Map();
        record(hits, 'probe', encoded, needles);
        expect([...(hits.get('probe') ?? [])], `${form} at offset ${offset}`).toContain(form);
      }
    }
  });
});
