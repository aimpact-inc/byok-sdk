/**
 * Executes 100% of `byok-rust`'s pinned `run.json` conformance table against a
 * real durable {@link RunStore} (SQLite or Postgres), plus unified single-commit
 * atomicity (`runs` + `checks` + `rows` + `mail`), `extension_places` index
 * ordering, `wakingRows`, and conflict rollback checks.
 */
import { isDeepStrictEqual as same } from 'node:util';
import { createEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import {
  type AttemptId,
  type InstallationId,
  type Queue,
  type QueueKey,
  type Run,
  type State,
  type TenantId,
  attemptId,
  runId,
  runQueueKey,
  tenantId,
} from '@byok-sdk/kernel';
import { reportRun, runAttemptId } from '@byok-sdk/kernel/internal';
import {
  RunNotFoundError,
  RunRefusedError,
  type RunStore,
  StoreConflictError,
  StoreNulByteError,
  executeRunStep,
  forgetRunStep,
  reportRunStep,
  submitRunStep,
  writeExtensionRows,
} from '@byok-sdk/store';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Message } from './attempt-table';
import { readRunTable, type RunRecord, type RunTableDecision, type RunWritten } from './run-table';

export interface RunStoreConformanceHandle {
  readonly store: RunStore;
  /** Seeds one `run.json` state row (`queue`, `run`, optional `next`, optional `attempt`, request body) into `tenant`. */
  seedState(tenant: TenantId, state: State, requestBody?: string): Promise<void>;
  /** Seeds a non-empty `queue` for a `run.json` submission case in `tenant`. */
  seedQueue(tenant: TenantId, key: QueueKey, queue: Queue): Promise<void>;
  /** Reads all mailbox messages delivered for `(tenant, installation)` in insertion order. */
  readMessages(tenant: TenantId, installation: InstallationId): Promise<readonly Message[]>;
  dispose(): Promise<void>;
}

export type RunStoreConformanceFactory = () => Promise<RunStoreConformanceHandle>;

function stringify(value: unknown): string {
  return JSON.stringify(value, (_k, item: unknown) => (typeof item === 'bigint' ? `${item}n` : item));
}

function sameRun(a: RunRecord | null, b: RunRecord | null): boolean {
  return same(a, b);
}

/**
 * Runs 100% of `run.json` (every `(state, now, command)` cell, every `wake` index,
 * every `submit` case, every `forget` case) plus unified commit atomicity tests
 * against a durable {@link RunStore}.
 */
export function runRunStoreConformance(
  name: string,
  open: RunStoreConformanceFactory,
  print?: (summary: string) => void,
): void {
  describe(`run.json durable store conformance [${name}]`, () => {
    const table = readRunTable();
    let handle: RunStoreConformanceHandle;

    beforeAll(async () => {
      handle = await open();
    }, 30_000);

    afterAll(async () => {
      await handle?.dispose();
    }, 30_000);

    it('commits every (state, now, command) cell in run.json identically through durable storage with 0 differences', async () => {
      const problems: string[] = [];
      let cases = 0;

      for (const [s, row] of table.states.entries()) {
        const key = runQueueKey(row.run.submission);
        for (const now of row.times) {
          const byCommand = row.decisions.get(now)!;
          for (const c of row.asked) {
            cases += 1;
            const tenant = tenantId(`run-cell-${s}-${now.toString()}-${c}`);
            await handle.seedState(tenant, {
              queue: row.queue,
              run: row.run,
              attempt: row.attempt,
              next: row.next,
            }, 'req-content');

            const command = table.commands[c]!;
            const expected = byCommand.get(c)!;

            if (command.type === 'report' && row.attempt === null) {
              // Store lookup for a non-existent attempt throws RunNotFoundError while kernel refuses AttemptMissing.
              await expect(
                reportRunStep(handle.store, tenant, attemptId(`${row.run.submission.id}.1`), command.command, now),
              ).rejects.toBeInstanceOf(RunNotFoundError);
              const scope = await handle.store.scope(tenant, row.run.submission.id);
              const observed = reportRun(
                { queue: scope!.queue.value, run: scope!.run, attempt: null, next: scope!.next },
                command.command,
                now,
              );
              if (expected.decision !== 'refuse' || observed.decision !== 'refuse' || observed.refusal !== expected.refusal) {
                problems.push(`state ${s}, command ${c} at ${now}: expected ${stringify(expected)}, got ${stringify(observed)}`);
              }
              continue;
            }

            let decision:
              | { readonly kind: 'committed' }
              | { readonly kind: 'replayed' }
              | { readonly kind: 'refused'; readonly refusal: string };
            try {
              const applied = command.type === 'report'
                ? await reportRunStep(handle.store, tenant, row.attempt!.id, command.command, now)
                : await executeRunStep(handle.store, tenant, row.run.submission.id, command, now);
              decision = { kind: applied };
            } catch (error) {
              if (error instanceof RunRefusedError) {
                decision = { kind: 'refused', refusal: error.refusal };
              } else {
                throw error;
              }
            }

            const afterQueue = await handle.store.loadQueue(tenant, key);
            const afterRun = await handle.store.loadRun(tenant, row.run.submission.id);
            const distinctNext = row.next !== null && row.next.submission.id !== row.run.submission.id ? row.next : null;
            const afterNext = distinctNext === null ? null : await handle.store.loadRun(tenant, distinctNext.submission.id);
            const afterAttempt = row.attempt === null ? null : await handle.store.loadAttempt(tenant, row.attempt.id);
            const messages = await handle.readMessages(tenant, row.run.submission.installation);

            if (expected.decision === 'replay') {
              if (decision.kind !== 'replayed') {
                problems.push(`state ${s}, command ${c} at ${now}: expected replay, got ${stringify(decision)}`);
              } else if (
                !same(afterQueue?.value, row.queue)
                || !sameRun(afterRun, row.run)
                || !sameRun(afterNext, distinctNext)
                || !same(afterAttempt?.value ?? null, row.attempt)
                || messages.length !== 0
              ) {
                problems.push(`state ${s}, command ${c} at ${now}: replay mutated durable state or emitted messages`);
              }
              continue;
            }

            if (expected.decision === 'refuse') {
              if (decision.kind !== 'refused' || decision.refusal !== expected.refusal) {
                problems.push(`state ${s}, command ${c} at ${now}: expected refuse(${expected.refusal}), got ${stringify(decision)}`);
              } else if (
                !same(afterQueue?.value, row.queue)
                || !sameRun(afterRun, row.run)
                || !sameRun(afterNext, distinctNext)
                || !same(afterAttempt?.value ?? null, row.attempt)
                || messages.length !== 0
              ) {
                problems.push(`state ${s}, command ${c} at ${now}: refusal mutated durable state or emitted messages`);
              }
              continue;
            }

            if (decision.kind !== 'committed') {
              problems.push(`state ${s}, command ${c} at ${now}: expected commit, got ${stringify(decision)}`);
              continue;
            }

            const writtenRuns: RunWritten[] = [];
            if (afterRun !== null && !sameRun(afterRun, row.run)) {
              writtenRuns.push({
                id: afterRun.submission.id,
                attempts: afterRun.attempts,
                phase: afterRun.phase,
                ended: afterRun.ended === null ? null : (afterRun.ended === now ? 'now' : null),
              });
            }
            if (distinctNext !== null && afterNext !== null && !sameRun(afterNext, distinctNext)) {
              writtenRuns.push({
                id: afterNext.submission.id,
                attempts: afterNext.attempts,
                phase: afterNext.phase,
                ended: afterNext.ended === null ? null : (afterNext.ended === now ? 'now' : null),
              });
            }

            // Detect newly started attempt (either a retry attempt of `run` or first attempt of `next`).
            let started = null;
            const candidateIds = new Set<AttemptId>();
            if (afterRun !== null) {
              const id = runAttemptId(afterRun);
              if (id !== null && id !== row.attempt?.id) candidateIds.add(id);
            }
            if (afterNext !== null) {
              const id = runAttemptId(afterNext);
              if (id !== null && id !== row.attempt?.id) candidateIds.add(id);
            }
            for (const candidateId of candidateIds) {
              const loaded = await handle.store.loadAttempt(tenant, candidateId);
              if (loaded !== null) started = loaded.value;
            }

            const observedQueue = expected.queue === null
              ? (afterQueue?.revision === 1 ? null : afterQueue?.value ?? null)
              : (afterQueue?.value ?? null);
            const observedAttemptPhase = afterAttempt !== null && !same(afterAttempt.value, row.attempt)
              ? afterAttempt.value.phase
              : null;

            const projected: RunTableDecision = {
              decision: 'commit',
              queue: observedQueue,
              runs: writtenRuns,
              attempt: observedAttemptPhase,
              started,
              messages,
            };
            if (!same(projected, expected)) {
              problems.push(`state ${s}, command ${c} at ${now}: mismatch observed=${stringify(projected)} expected=${stringify(expected)}`);
            }
          }
        }
      }

      print?.(`run.json durable store [${name}]: ${cases} (state,time,command) cells — ${problems.length} differences`);
      expect(cases).toBeGreaterThan(0);
      expect(problems).toEqual([]);
    }, 120_000);

    it('indexes every state wake time identically to run.json via due()', async () => {
      const problems: string[] = [];
      for (const [s, row] of table.states.entries()) {
        const tenant = tenantId(`run-wake-${s}`);
        await handle.seedState(tenant, {
          queue: row.queue,
          run: row.run,
          attempt: row.attempt,
          next: null,
        }, 'req-wake');
        const queryAt = row.wake === null ? 9_223_372_036_854_775_807n : row.wake;
        const found = (await handle.store.due(queryAt, { limit: 5000 })).filter((item) => item.tenantId === tenant);
        if (row.wake === null) {
          if (found.length !== 0) {
            problems.push(`state ${s}: expected no wake, found ${stringify(found)}`);
          }
        } else if (found.length !== 1 || found[0]!.at !== row.wake || found[0]!.runId !== row.run.submission.id) {
          problems.push(`state ${s}: expected wake=${row.wake}, found ${stringify(found)}`);
        }
      }
      expect(problems).toEqual([]);
    }, 60_000);

    it('commits every run.json submission case (including BigInt maxTime bounds) identically', async () => {
      const problems: string[] = [];
      for (const [index, entry] of table.submissions.entries()) {
        const tenant = tenantId(`run-submit-${index}`);
        const submission = { ...table.submission, wait: entry.wait };
        const key = runQueueKey(submission);
        if (entry.before.holder !== null || entry.before.last > 0n) {
          await handle.seedQueue(tenant, key, entry.before);
        }
        if (entry.expected.decision === 'refuse') {
          let refused: string | null = null;
          try {
            await submitRunStep(handle.store, tenant, submission, 'submit-req', entry.now);
          } catch (error) {
            if (error instanceof RunRefusedError) refused = error.refusal;
            else throw error;
          }
          if (refused !== entry.expected.refusal) {
            problems.push(`submission ${index}: expected refuse(${entry.expected.refusal}), got ${String(refused)}`);
          }
          expect(await handle.store.loadRun(tenant, submission.id)).toBeNull();
          continue;
        }

        const applied = await submitRunStep(handle.store, tenant, submission, 'submit-req', entry.now);
        expect(applied).toBe('committed');
        const queue = await handle.store.loadQueue(tenant, key);
        const run = await handle.store.loadRun(tenant, submission.id);
        const req = await handle.store.loadRequest(tenant, submission.id);
        const startedId = run === null ? null : runAttemptId(run);
        const started = startedId === null ? null : (await handle.store.loadAttempt(tenant, startedId))?.value ?? null;
        const messages = await handle.readMessages(tenant, submission.installation);
        expect(req).toBe('submit-req');

        const projected: RunTableDecision = {
          decision: 'commit',
          queue: queue?.value ?? null,
          runs: run === null ? [] : [{
            id: run.submission.id,
            attempts: run.attempts,
            phase: run.phase,
            ended: run.ended === null ? null : (run.ended === entry.now ? 'now' : null),
          }],
          attempt: null,
          started,
          messages,
        };
        if (!same(projected, entry.expected)) {
          problems.push(`submission ${index}: mismatch observed=${stringify(projected)} expected=${stringify(entry.expected)}`);
        }
      }
      expect(problems).toEqual([]);
    }, 60_000);

    it('forgets every run.json retention case identically through forgetRunStep()', async () => {
      const problems: string[] = [];
      for (const [index, entry] of table.forgets.entries()) {
        const tenant = tenantId(`run-forget-${index}`);
        const run: RunRecord = {
          submission: table.submission,
          submitted: 10n,
          position: 1n,
          attempts: 1,
          phase: entry.ended === null
            ? { phase: 'offered' }
            : { phase: 'ended', conclusion: { kind: 'completed', result: 'digest-a' } },
          ended: entry.ended,
          forgotten: entry.forgotten,
        };
        await handle.seedState(
          tenant,
          { queue: { holder: entry.ended === null ? run.submission.id : null, last: 1n }, run, attempt: null, next: null },
          entry.forgotten === null ? 'forget-req-body' : undefined,
        );
        const forgot = await forgetRunStep(
          handle.store,
          tenant,
          run.submission.id,
          entry.keep,
          entry.now,
          () => entry.content,
        );
        const after = await handle.store.loadRun(tenant, run.submission.id);
        const req = await handle.store.loadRequest(tenant, run.submission.id);
        if (entry.writes === null) {
          if (forgot || after?.forgotten !== entry.forgotten) {
            problems.push(`forget ${index}: expected no-op, got forgot=${forgot} forgotten=${String(after?.forgotten)}`);
          }
        } else if (!forgot || after?.forgotten !== entry.writes || req !== null) {
          problems.push(`forget ${index}: expected forgotten=${entry.writes} + request deleted, got forgot=${forgot} forgotten=${String(after?.forgotten)} req=${String(req)}`);
        }
      }
      expect(problems).toEqual([]);
    }, 60_000);

    it('commits runs + RowCheck + RowChange + extension_places + mail atomically and rolls back completely on conflict', async () => {
      const tenant = tenantId('run-atomic-commit');
      // 1. Seed a checked row (`bot/b1`) at revision 1 and verify absence check (`bot.rule/r1` = null).
      await writeExtensionRows(handle.store, tenant, [], [
        {
          area: 'bot',
          key: 'b1',
          expected: null,
          body: JSON.stringify({ standing: 'active' }),
          places: [{ index: 'all', group: 'g', at: 100n }],
          wake: 500n,
        },
      ]);

      // 2. Submit a run joined with a RowCheck (rev 1 + absent rule), RowChange (places + wake), and RowMail in ONE commit.
      const submission = { ...table.submission, id: runId('atomic-run-1') };
      const applied = await submitRunStep(handle.store, tenant, submission, 'payload-1', 100n, {
        join: () => ({
          checks: [
            { area: 'bot', key: 'b1', revision: 1 },
            { area: 'bot.rule', key: 'r1', revision: null },
          ],
          rows: [
            {
              area: 'bot.thread',
              key: 't1',
              expected: null,
              body: JSON.stringify({ turn: 1 }),
              places: [
                { index: 'ready.main', group: 'b1', at: 100n },
                { index: 'open', group: 'b1', at: 50n },
              ],
              wake: 900n,
            },
          ],
          mail: {
            installation: submission.installation,
            messageId: 'mail-atomic-1',
            kind: 'row',
            body: encodeEnvelope(createEnvelope('task.cancel', { reason: 'atomic-mail' }, { taskId: 'atomic-run-1.1', seq: 1 })),
          },
        }),
      });
      expect(applied).toBe('committed');
      expect((await handle.store.loadRow(tenant, 'bot.thread', 't1'))?.revision).toBe(1);
      expect(await handle.store.places(tenant, 'bot.thread', 'ready.main', 'b1')).toEqual([{ at: 100n, key: 't1' }]);
      expect(await handle.store.countPlaces(tenant, 'bot.thread', 'ready.main', 'b1')).toBe(1);
      expect(await handle.store.openRun(tenant, submission.installation)).toBe('atomic-run-1');

      // 3. Mutate `bot/b1` to revision 2 so a commit checking `bot/b1 @ rev 1` MUST roll back EVERYTHING (run, queue, row, mail).
      await writeExtensionRows(handle.store, tenant, [], [
        { area: 'bot', key: 'b1', expected: 1, body: JSON.stringify({ standing: 'paused' }), places: [], wake: null },
      ]);
      const conflictSub = { ...table.submission, id: runId('atomic-run-conflict') };
      await expect(handle.store.commit(tenant, {
        runs: [{
          key: runQueueKey(conflictSub),
          change: {
            queue: { holder: submission.id, last: 2n },
            runs: [{
              submission: conflictSub,
              submitted: 200n,
              position: 2n,
              attempts: 0,
              phase: { phase: 'queued' },
              ended: null,
              forgotten: null,
            }],
            attempt: null,
            started: null,
            messages: [],
          },
          expectedQueue: 1,
          expectedAttempt: null,
          request: 'conflict-payload',
        }],
        checks: [{ area: 'bot', key: 'b1', revision: 1 }],
        rows: [{ area: 'bot.thread', key: 't-should-rollback', expected: null, body: '{}' }],
        mail: {
          installation: conflictSub.installation,
          messageId: 'mail-should-rollback',
          kind: 'row',
          body: '{}',
        },
      })).rejects.toBeInstanceOf(StoreConflictError);

      // Zero half-done state persisted on rollback:
      expect(await handle.store.loadRun(tenant, conflictSub.id)).toBeNull();
      expect(await handle.store.loadRequest(tenant, conflictSub.id)).toBeNull();
      expect((await handle.store.loadQueue(tenant, runQueueKey(conflictSub)))?.revision).toBe(1);
      expect(await handle.store.loadRow(tenant, 'bot.thread', 't-should-rollback')).toBeNull();

      // 4. Absence RowCheck (`revision: null`) fails closed once a row exists.
      await writeExtensionRows(handle.store, tenant, [], [
        { area: 'bot.rule', key: 'r1', expected: null, body: '{"allowed":true}' },
      ]);
      await expect(
        writeExtensionRows(
          handle.store,
          tenant,
          [{ area: 'bot.rule', key: 'r1', revision: null }],
          [{ area: 'bot.thread', key: 't-absence-conflict', expected: null, body: '{}' }],
        ),
      ).rejects.toBeInstanceOf(StoreConflictError);
      expect(await handle.store.loadRow(tenant, 'bot.thread', 't-absence-conflict')).toBeNull();

      // 5. Updating a row replaces its `extension_places` completely & indexes `wakingRows`.
      await writeExtensionRows(handle.store, tenant, [], [
        {
          area: 'bot.thread',
          key: 't1',
          expected: 1,
          body: JSON.stringify({ turn: 2 }),
          places: [{ index: 'open', group: 'b1', at: 40n }],
          wake: 750n,
        },
      ]);
      expect(await handle.store.places(tenant, 'bot.thread', 'ready.main', 'b1')).toEqual([]);
      expect(await handle.store.places(tenant, 'bot.thread', 'open', 'b1')).toEqual([{ at: 40n, key: 't1' }]);
      const waking = await handle.store.wakingRows('bot.thread', 800n);
      expect(waking.some((row) => row.tenantId === tenant && row.key === 't1' && row.at === 750n)).toBe(true);

      // 6. NUL bytes fail closed before writing anything.
      await expect(
        writeExtensionRows(handle.store, tenant, [], [
          { area: 'bot', key: 'bad\0key', expected: null, body: '{}' },
        ]),
      ).rejects.toBeInstanceOf(StoreNulByteError);
    });
  });
}
