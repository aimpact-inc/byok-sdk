/**
 * What `Runs.redact` removes on Postgres and S3.
 *
 * Runs A and B are for one device of tenant 1, and a run with the id of A is in
 * tenant 2. Run D is cancelled before a claim. Each run carries its own canary.
 * After the redaction of A and D no table, object or console line holds a text
 * of theirs, and every row of B and of tenant 2 is byte-equal.
 */
import { format } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { type RunId, attemptId, runConclusion, runId, tenantId } from '@byok-sdk/kernel';
import type { BlobRef } from '@byok-sdk/wire';
import { DAY, PADDED, SEALED_TASK, about, claim, complete, AGENT, EXECUTOR, sealed, sealedOffer, started } from '../../../conformance/src/rules/app-device';
import { migrate } from '../migrate';
import {
  type Canary, MESSAGE_OFFER, createCanary, finishRun, objectKey, openContentHost, pairContentDevice, progress, publish, startRun, submit, uploadObject,
} from './support/content-flow';
import { createDataplaneScope, createObjectStorageScope, SKIP_DATAPLANE, SKIP_REASON } from './support/dataplane';
import { type Hits, readObjects, record, rowsMarkedBy, scanObjects, scanPostgres } from './support/plaintext-scan';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const TENANT_1 = tenantId('tenant-redaction-1');
const TENANT_2 = tenantId('tenant-redaction-2');
const ARTIFACT = 'r2:tenants/<tenant>/objects/sha256/<hex>';

/** Every row, as text, sorted. */
const allRows = (pool: Pool) => rowsMarkedBy(pool, ['']);

async function hitsFor(
  pool: Pool,
  storage: Awaited<ReturnType<typeof createObjectStorageScope>>,
  canary: Canary,
  console: readonly unknown[][],
): Promise<string[]> {
  const hits: Hits = new Map();
  for (const args of console) record(hits, 'log:console', format(...args), canary.needles);
  expect(await scanPostgres(pool, canary.needles, hits)).toBeGreaterThan(0);
  await scanObjects(storage, TENANT_1, canary.needles, hits);
  return [...hits.keys()].sort();
}

describe.skipIf(SKIP_DATAPLANE)(`run redaction on Postgres — ${SKIP_REASON}`, () => {
  it('leaves no text of the redacted runs in a table, and changes no other run', async () => {
    const scope = await createDataplaneScope();
    const consoleSpies = (['debug', 'info', 'log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    const consoleCalls = () => consoleSpies.flatMap((spy) => spy.mock.calls);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const storage = await createObjectStorageScope();
      const host = await openContentHost(scope.pool, storage);
      const device = await pairContentDevice(host, TENANT_1);
      const other = await pairContentDevice(host, TENANT_2);
      const [canaryA, canaryB, canaryD, canaryOther] = ['a', 'b', 'd', 't'].map(createCanary) as [Canary, Canary, Canary, Canary];
      const [runA, runB, runD] = ['run-a', 'run-b', 'run-d'].map(runId) as [RunId, RunId, RunId];
      const redact = (run: RunId) => host.runs.redact(TENANT_1, run);
      const now = () => BigInt(host.clock.now().getTime());

      // A run that did not end keeps its content.
      const messageA = await startRun(host, device, runA, canaryA);
      const running = await allRows(scope.pool);
      await expect(redact(runA)).rejects.toMatchObject({ code: 'coordination_input_invalid' });
      expect(await allRows(scope.pool)).toEqual(running);

      const doneA = await finishRun(host, device, runA, canaryA, messageA);
      const doneB = await finishRun(host, device, runB, canaryB, await startRun(host, device, runB, canaryB));
      await finishRun(host, other, runA, canaryOther, await startRun(host, other, runA, canaryOther));
      await submit(host, device, runD, { ...MESSAGE_OFFER, instruction: `instruction ${canaryD.text}` });
      await host.runs.cancel(TENANT_1, runD, `reason ${canaryD.text}`, now());

      // What a repeated submission answers before the redaction.
      const resubmit = (text: string) => submit(host, device, runA, { ...MESSAGE_OFFER, instruction: text })
        .catch((error: { code?: string; name: string }) => error.code ?? error.name);
      const same = await resubmit(`instruction ${canaryA.text}`);
      const changed = await resubmit('another instruction');
      expect(changed).not.toEqual(same);

      const marksB = [canaryB.core, runB, doneB.messageId, doneB.artifact.contentHash];
      const rowsB = await rowsMarkedBy(scope.pool, marksB);
      const rowsOther = await rowsMarkedBy(scope.pool, [TENANT_2]);
      const objects = await readObjects(storage);
      expect(rowsB.length).toBeGreaterThan(3);
      expect(await hitsFor(scope.pool, storage, canaryA, consoleCalls())).toEqual(['extension_rows.body', ARTIFACT, 'requests.body']);
      expect(await hitsFor(scope.pool, storage, canaryD, consoleCalls())).not.toEqual([]);

      expect(await redact(runA)).toBe(true);
      expect(await redact(runD)).toBe(true);
      // Nothing names the artifact any more. Its bytes go with the next clean-up after a day.
      expect(await hitsFor(scope.pool, storage, canaryA, consoleCalls())).toEqual([ARTIFACT]);
      expect(await hitsFor(scope.pool, storage, canaryD, consoleCalls())).toEqual([]);
      expect(await rowsMarkedBy(scope.pool, marksB)).toEqual(rowsB);
      expect(await rowsMarkedBy(scope.pool, [TENANT_2])).toEqual(rowsOther);
      expect(await readObjects(storage)).toEqual(objects);

      // A second call changes no row.
      const settled = await allRows(scope.pool);
      expect([await redact(runA), await redact(runD)]).toEqual([false, false]);
      expect(await allRows(scope.pool)).toEqual(settled);

      // The content is gone, and how the run ended stays.
      const attemptA = attemptId(`${runA}.1`);
      expect(await host.runs.offer(TENANT_1, attemptA)).toBeNull();
      expect(await host.runs.terminal(TENANT_1, attemptA)).toBeNull();
      expect(runConclusion((await host.runs.get(TENANT_1, runA))!)).toMatchObject({ kind: 'completed' });
      expect(runConclusion((await host.runs.get(TENANT_1, runD))!)).toMatchObject({ kind: 'cancelled' });
      expect(await host.runs.cancel(TENANT_1, runD, 'again', now())).toBe('replayed');

      // What the device sends again brings no text back.
      expect(await device.say(host, doneA.result)).toEqual(['duplicate']);
      const late = await device.say(
        host, progress(attemptA, 2, canaryA.text), await publish(attemptA, canaryA.text), claim(device, attemptA),
        about('task.decline', `${runD}.1`, { reason: `late ${canaryD.text}`, agentRef: AGENT }),
        about('task.cancelled', `${runD}.1`, { reason: `late ${canaryD.text}`, agentRef: AGENT, executor: EXECUTOR }),
      );
      expect(late.map((outcome) => outcome.split(':')[0])).toEqual(Array(5).fill('rejected'));
      expect(host.consumed.filter((body) => body.includes(canaryA.core))).toHaveLength(1);
      expect(await resubmit(`instruction ${canaryA.text}`)).toEqual(same);
      expect(await resubmit('another instruction')).toEqual(changed);
      await device.poll(host);
      expect(await hitsFor(scope.pool, storage, canaryA, consoleCalls())).toEqual([ARTIFACT]);
      expect(await hitsFor(scope.pool, storage, canaryD, consoleCalls())).toEqual([]);
      expect(await rowsMarkedBy(scope.pool, marksB)).toEqual(rowsB);

      host.clock.advance(DAY + 1_000);
      await host.app.runMaintenance({ tenant: TENANT_1, now: host.clock.now().toISOString() });
      expect(await hitsFor(scope.pool, storage, canaryA, consoleCalls())).toEqual([]);
      const left = await readObjects(storage);
      expect([...objects.keys()].filter((key) => !left.has(key))).toEqual([objectKey(TENANT_1, doneA.artifact.contentHash)]);
    } finally {
      vi.restoreAllMocks();
      await scope.dispose();
    }
  }, 60_000);

  it.each(['offer', 'steer', 'message', 'result'] as const)('frees the ciphertext that a sealed %s names, once no other run names it', async (kind) => {
    const scope = await createDataplaneScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const storage = await createObjectStorageScope();
      const host = await openContentHost(scope.pool, storage);
      const device = await pairContentDevice(host, TENANT_1);
      const now = () => BigInt(host.clock.now().getTime());
      // The Host reads only the outer fields, so any bytes of the right size serve.
      const blob = await uploadObject(host, device, new Uint8Array(PADDED + 16).fill(1), 'application/octet-stream');
      const references = async () => (await host.core.objects.get(TENANT_1, blob.contentHash))?.refCount;
      const named = <C extends Parameters<typeof sealed>[0]>(category: C) => ({ ...sealed(category, blob.contentHash), ciphertextRef: blob as BlobRef });

      const holding = async (run: string) => {
        const attempt = attemptId(`${run}.1`);
        const offer = {
          offer: { ...sealedOffer(blob.contentHash), sealed: named('task-input') },
          steer: sealedOffer(),
          message: { ...MESSAGE_OFFER, sealing: { scopeId: 'scope', epoch: 1, categories: ['agent-message'] } },
          result: sealedOffer(undefined, SEALED_TASK),
        }[kind];
        await submit(host, device, run, offer as Parameters<typeof submit>[3]);
        expect(await device.say(host, claim(device, attempt), started(attempt))).toEqual(['accepted', 'accepted']);
        let last = complete(attempt);
        if (kind === 'steer') {
          await host.runs.steer(TENANT_1, attempt, { steerId: 'f0f0f0f0-0000-4000-8000-000000000001', sealed: named('task-input') } as never, now());
        } else if (kind === 'message') {
          expect(await device.say(host, about('agent.message.publish', attempt, {
            agentRef: AGENT, sessionRef: 'session', contract: 'reply.v1', messageId: 'f0f0f0f0-0000-4000-8000-000000000002', cursor: 1,
            contentType: 'text/markdown', sealed: named('agent-message'),
          } as never))).toEqual(['accepted']);
        } else if (kind === 'result') {
          last = about('task.complete', attempt, { executor: EXECUTOR, agentRef: AGENT, sessionRef: 'session', sealed: named('task-output') } as never);
        }
        expect(await device.say(host, last)).toEqual(['accepted']);
        return last;
      };
      const first = await holding('first');
      expect(await references()).toBe(1);
      await holding('second');
      expect(await references()).toBe(2);

      expect(await host.runs.redact(TENANT_1, runId('first'))).toBe(true);
      expect(await references()).toBe(1);
      expect(await device.say(host, first)).toEqual(['duplicate']);
      expect(await references()).toBe(1);
      host.clock.advance(DAY + 1_000);
      const maintain = () => host.app.runMaintenance({ tenant: TENANT_1, now: host.clock.now().toISOString() });
      await maintain();
      expect((await readObjects(storage)).has(objectKey(TENANT_1, blob.contentHash))).toBe(true);

      expect(await host.runs.redact(TENANT_1, runId('second'))).toBe(true);
      expect(await references()).toBe(0);
      host.clock.advance(DAY + 1_000);
      await maintain();
      expect((await readObjects(storage)).size).toBe(0);
    } finally {
      await scope.dispose();
    }
  }, 60_000);

  it('stores nothing of an offer or a result when the reference to its ciphertext fails', async () => {
    const scope = await createDataplaneScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const storage = await createObjectStorageScope();
      const host = await openContentHost(scope.pool, storage);
      const device = await pairContentDevice(host, TENANT_1);
      const upload = (fill: number) => uploadObject(host, device, new Uint8Array(PADDED + 16).fill(fill), 'application/octet-stream');
      const [input, output] = [await upload(1), await upload(2)];
      const references = async (blob: BlobRef) => (await host.core.objects.get(TENANT_1, blob.contentHash as typeof input.contentHash))?.refCount;
      const attempt = attemptId('pinned.1');
      const offer = () => submit(host, device, 'pinned', {
        ...sealedOffer(input.contentHash, SEALED_TASK),
        sealed: { ...sealed('task-input', input.contentHash), ciphertextRef: input },
      } as Parameters<typeof submit>[3]);
      await scope.pool.query(`
        CREATE FUNCTION byok_fault_abort() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END; $$ LANGUAGE plpgsql;
        CREATE TRIGGER fault_inject BEFORE INSERT ON object_reference FOR EACH ROW EXECUTE FUNCTION byok_fault_abort();
      `);

      const paired = await allRows(scope.pool);
      await expect(offer()).rejects.toThrow('injected failure');
      expect(await allRows(scope.pool)).toEqual(paired);
      await scope.pool.query('ALTER TABLE object_reference DISABLE TRIGGER fault_inject');
      expect(await offer()).toBe('committed');
      expect(await references(input)).toBe(1);

      expect(await device.say(host, claim(device, attempt), started(attempt))).toEqual(['accepted', 'accepted']);
      const done = about('task.complete', attempt, {
        executor: EXECUTOR, agentRef: AGENT, sessionRef: 'session',
        sealed: { ...sealed('task-output', output.contentHash), ciphertextRef: output },
      } as never);
      await scope.pool.query('ALTER TABLE object_reference ENABLE TRIGGER fault_inject');
      const post = () => device.request(host, '/byok/messages', { method: 'POST', body: JSON.stringify({ messages: [done] }) });
      expect((await post()).status).toBe(500);
      expect(runConclusion((await host.runs.get(TENANT_1, runId('pinned')))!)).toBeNull();
      expect(await host.runs.terminal(TENANT_1, attempt)).toBeNull();
      expect(await references(output)).toBe(0);
      await scope.pool.query('ALTER TABLE object_reference DISABLE TRIGGER fault_inject');
      expect(await device.say(host, done)).toEqual(['accepted']);
      expect(runConclusion((await host.runs.get(TENANT_1, runId('pinned')))!)).toMatchObject({ kind: 'completed' });
      expect(await references(output)).toBe(1);
    } finally {
      await scope.dispose();
    }
  }, 60_000);

  it('removes nothing when its commit fails, and everything on the next call', async () => {
    const scope = await createDataplaneScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const storage = await createObjectStorageScope();
      const host = await openContentHost(scope.pool, storage);
      const device = await pairContentDevice(host, TENANT_1);
      const canary = createCanary('r');
      await finishRun(host, device, 'run-r', canary, await startRun(host, device, 'run-r', canary));
      const before = await allRows(scope.pool);

      await scope.pool.query(`
        CREATE FUNCTION byok_fault_abort() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END; $$ LANGUAGE plpgsql;
        CREATE TRIGGER fault_inject AFTER UPDATE ON runs FOR EACH ROW EXECUTE FUNCTION byok_fault_abort();
      `);
      await expect(host.runs.redact(TENANT_1, runId('run-r'))).rejects.toThrow('injected failure');
      expect(await allRows(scope.pool)).toEqual(before);

      await scope.pool.query('DROP TRIGGER fault_inject ON runs');
      expect(await host.runs.redact(TENANT_1, runId('run-r'))).toBe(true);
      expect(await rowsMarkedBy(scope.pool, [canary.core])).toEqual([]);
    } finally {
      await scope.dispose();
    }
  }, 60_000);
});
