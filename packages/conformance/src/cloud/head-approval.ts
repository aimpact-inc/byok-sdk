/**
 * Per-attempt head tool approval conformance (ADR-0019).
 *
 * Certifies the single `HeadApproval` contract across SQLite and Postgres:
 * - requires `attempt.phase === 'running'` (`AttemptNotRunning` on offered/claimed);
 * - holds at most one waiting approval at the head (`AlreadyWaiting` on concurrent await);
 * - converges Host `decide` and device `resolveLocal` in both orders;
 * - atomically closes the approval row inside the same transaction as attempt
 *   cancel, settle, or retire/abandon.
 */
import { describe, expect, it } from 'vitest';
import { parseCanonicalTerminalReceipt } from '@byok-sdk/host';
import { type TaskApprovalDecideInput } from '@byok-sdk/store';
import { pendingApproval } from '@byok-sdk/store/internal';
import { type TenantId, contentHash } from '@byok-sdk/kernel';
import { createEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { PI_EXECUTOR, TENANT_A, TENANT_B, registration } from './fixtures';
import { withCloudComposition, type CloudCompositionFactory, type CloudCompositionHandle } from './harness';

const AGENT_REF = { agentId: 'agent-approval', profileRevision: 'rev-1' } as const;

async function startRunningAttempt(
  handle: CloudCompositionHandle,
  tenant: TenantId,
  taskId: string,
  deviceId = 'device-a',
): Promise<void> {
  await handle.mailbox.limit(tenant, 1_000_000n);
  await handle.stores.devices.register(tenant, registration(deviceId));
  await handle.stores.tasks.reserveAgentOffer(tenant, { taskId, deviceId, agentRef: AGENT_REF });
  await handle.stores.tasks.claim(tenant, { taskId, deviceId, executor: PI_EXECUTOR });
  const started = await handle.stores.tasks.applyCommand(tenant, {
    taskId,
    type: 'start',
    by: deviceId,
    parseTerminalReceipt: parseCanonicalTerminalReceipt,
  });
  expect(started).toMatchObject({ decision: 'commit', attempt: { status: 'running' } });
}

function decideInput(
  taskId: string,
  verdict: TaskApprovalDecideInput['verdict'],
  options?: { readonly approvalId?: string; readonly messageId?: string },
): TaskApprovalDecideInput {
  return {
    taskId,
    verdict,
    ...(options?.approvalId === undefined ? {} : { approvalId: options.approvalId }),
    parseTerminalReceipt: parseCanonicalTerminalReceipt,
    deriveMessageId: async () => options?.messageId ?? globalThis.crypto.randomUUID(),
    materialize: (seq, messageId, approvalId, chosen) => {
      const envelope =
        chosen.decision === 'approve'
          ? createEnvelope('task.approve', { approvalId }, { id: messageId, taskId, seq })
          : createEnvelope(
              'task.reject',
              { approvalId, ...(chosen.reason === undefined ? {} : { reason: chosen.reason }) },
              { id: messageId, taskId, seq },
            );
      const body = encodeEnvelope(envelope);
      return {
        body,
        bodyHash: contentHash(`sha256:${'a'.repeat(64)}`),
        byteSize: BigInt(new TextEncoder().encode(body).byteLength),
      };
    },
  };
}

export function runHeadApprovalConformance(factory: CloudCompositionFactory): void {
  describe('head approval (ADR-0019)', () => {
    it('requires running phase, enforces single head slot, and isolates tenants', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        await stores.tasks.reserveAgentOffer(TENANT_A, {
          taskId: 'task-phase',
          deviceId: 'device-a',
          agentRef: AGENT_REF,
        });
        expect(
          await stores.approvals.awaitApproval(TENANT_A, {
            taskId: 'task-phase',
            sourceEnvelopeId: 'env-0',
            approvalId: 'apr-0',
            summary: 'early',
            parseTerminalReceipt: parseCanonicalTerminalReceipt,
          }),
        ).toEqual({ outcome: 'refused', refusal: 'AttemptNotRunning' });

        await stores.tasks.claim(TENANT_A, { taskId: 'task-phase', deviceId: 'device-a', executor: PI_EXECUTOR });
        expect(
          await stores.approvals.awaitApproval(TENANT_A, {
            taskId: 'task-phase',
            sourceEnvelopeId: 'env-0b',
            approvalId: 'apr-0',
            summary: 'still claimed',
            parseTerminalReceipt: parseCanonicalTerminalReceipt,
          }),
        ).toEqual({ outcome: 'refused', refusal: 'AttemptNotRunning' });

        await stores.tasks.applyCommand(TENANT_A, {
          taskId: 'task-phase',
          type: 'start',
          by: 'device-a',
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });

        const first = await stores.approvals.awaitApproval(TENANT_A, {
          taskId: 'task-phase',
          sourceEnvelopeId: 'env-1',
          approvalId: 'apr-1',
          summary: 'Run ls?',
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });
        expect(first).toMatchObject({ outcome: 'committed', record: { head: { state: 'waiting', approvalId: 'apr-1' } } });

        const replay = await stores.approvals.awaitApproval(TENANT_A, {
          taskId: 'task-phase',
          sourceEnvelopeId: 'env-1',
          approvalId: 'apr-1',
          summary: 'Run ls?',
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });
        expect(replay).toMatchObject({ outcome: 'replayed' });

        expect(
          await stores.approvals.awaitApproval(TENANT_A, {
            taskId: 'task-phase',
            sourceEnvelopeId: 'env-2',
            approvalId: 'apr-2',
            summary: 'Second concurrent',
            parseTerminalReceipt: parseCanonicalTerminalReceipt,
          }),
        ).toEqual({ outcome: 'refused', refusal: 'AlreadyWaiting' });

        expect(pendingApproval(await stores.approvals.read(TENANT_A, 'task-phase'))).toMatchObject({
          approvalId: 'apr-1',
          summary: 'Run ls?',
        });
        expect(await stores.approvals.read(TENANT_B, 'task-phase')).toBeUndefined();
      });
    });

    it('atomically decides with mailbox append, replays idempotently, and converges with local resolution', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        await startRunningAttempt(handle, TENANT_A, 'task-race');

        // Cycle 1: Host decides first, then device resolves locally with same polarity.
        await stores.approvals.awaitApproval(TENANT_A, {
          taskId: 'task-race',
          sourceEnvelopeId: 'env-1',
          approvalId: 'apr-1',
          summary: 'Step 1',
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });
        expect(
          await stores.approvals.decide(TENANT_A, decideInput('task-race', { decision: 'approve' }, { approvalId: 'wrong' })),
        ).toEqual({ outcome: 'stale', requestedApprovalId: 'wrong', currentApprovalId: 'apr-1' });

        const decided = await stores.approvals.decide(TENANT_A, decideInput('task-race', { decision: 'approve' }));
        expect(decided).toMatchObject({
          outcome: 'committed',
          record: { head: { state: 'decided', approvalId: 'apr-1', verdict: { decision: 'approve' } } },
        });
        const mailbox = await handle.mailbox.inspect(TENANT_A, 'device-a');
        expect(mailbox.pending).toHaveLength(1);

        // Idempotent host replay returns the same message; opposite polarity conflicts.
        const replayed = await stores.approvals.decide(TENANT_A, decideInput('task-race', { decision: 'approve' }));
        expect(replayed).toMatchObject({ outcome: 'replayed' });
        expect((await handle.mailbox.inspect(TENANT_A, 'device-a')).pending).toHaveLength(1);

        expect(
          await stores.approvals.decide(TENANT_A, decideInput('task-race', { decision: 'reject' })),
        ).toEqual({ outcome: 'refused', refusal: 'Conflict' });

        // Device local resolution for apr-1 with matching polarity replays cleanly on top of Decided.
        expect(
          await stores.approvals.resolveLocal(TENANT_A, {
            taskId: 'task-race',
            approvalId: 'apr-1',
            verdict: { decision: 'approve' },
            parseTerminalReceipt: parseCanonicalTerminalReceipt,
          }),
        ).toMatchObject({
          outcome: 'replayed',
          record: { head: { state: 'decided', approvalId: 'apr-1' } },
        });

        // Cycle 2: Device resolves locally first, then Host decides with matching polarity -> replay_local (no mail).
        await stores.approvals.awaitApproval(TENANT_A, {
          taskId: 'task-race',
          sourceEnvelopeId: 'env-2',
          approvalId: 'apr-2',
          summary: 'Step 2',
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });
        await stores.approvals.resolveLocal(TENANT_A, {
          taskId: 'task-race',
          approvalId: 'apr-2',
          verdict: { decision: 'reject' },
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });
        expect(
          await stores.approvals.decide(TENANT_A, decideInput('task-race', { decision: 'reject', reason: 'no' })),
        ).toMatchObject({ outcome: 'replayed_local' });
        expect((await handle.mailbox.inspect(TENANT_A, 'device-a')).pending).toHaveLength(1);
      });
    });

    it('closes head approval atomically on cancel, settle, and abandon', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        for (const kind of ['cancel', 'settle', 'abandon'] as const) {
          const taskId = `task-close-${kind}`;
          await startRunningAttempt(handle, TENANT_A, taskId);
          await stores.approvals.awaitApproval(TENANT_A, {
            taskId,
            sourceEnvelopeId: `env-${kind}`,
            approvalId: `apr-${kind}`,
            summary: 'Pending?',
            parseTerminalReceipt: parseCanonicalTerminalReceipt,
          });
          expect(pendingApproval(await stores.approvals.read(TENANT_A, taskId))).toBeDefined();

          if (kind === 'cancel') {
            await stores.cancellations.request(TENANT_A, {
              taskId,
              reason: 'stop',
              proposedMessageId: globalThis.crypto.randomUUID(),
              parseTerminalReceipt: parseCanonicalTerminalReceipt,
              materialize: (seq, messageId) => {
                const body = encodeEnvelope(createEnvelope('task.cancel', { reason: 'stop' }, { id: messageId, taskId, seq }));
                return {
                  body,
                  bodyHash: contentHash(`sha256:${'b'.repeat(64)}`),
                  byteSize: BigInt(new TextEncoder().encode(body).byteLength),
                };
              },
            });
          } else if (kind === 'settle') {
            const completeBody = encodeEnvelope(
              createEnvelope(
                'task.complete',
                { executor: PI_EXECUTOR, agentRef: AGENT_REF, summary: 'done', sessionRef: 's1' },
                { taskId },
              ),
            );
            const parsed = parseCanonicalTerminalReceipt(taskId, completeBody)!;
            expect(
              await stores.tasks.settleAttempt(TENANT_A, {
                taskId,
                by: 'device-a',
                executor: parsed.executor,
                report: parsed.report,
                terminalReceiptBody: completeBody,
                parseTerminalReceipt: parseCanonicalTerminalReceipt,
              }),
            ).toMatchObject({ decision: 'commit', attempt: { status: 'complete' } });
          } else {
            await stores.cancellations.abandon(TENANT_A, {
              taskId,
              cause: 'operator',
              parseTerminalReceipt: parseCanonicalTerminalReceipt,
            });
          }

          const closed = await stores.approvals.read(TENANT_A, taskId);
          expect(closed?.head).toEqual({ state: 'closed' });
          expect(pendingApproval(closed)).toBeUndefined();
          expect(
            await stores.approvals.awaitApproval(TENANT_A, {
              taskId,
              sourceEnvelopeId: `env-late-${kind}`,
              approvalId: `apr-late-${kind}`,
              summary: 'Too late',
              parseTerminalReceipt: parseCanonicalTerminalReceipt,
            }),
          ).toEqual({ outcome: 'refused', refusal: 'AttemptClosed' });
        }
      });
    });
  });
}
