/** The one tool approval that an attempt can wait for: `byok_kernel::approval` over the rows of the store. */
import type { AttemptId, TenantId } from '@byok-sdk/kernel';
import {
  APPROVAL_EXTENSION_AREA as APPROVALS,
  type Command,
  type HeadApproval,
  Idle,
  type Refusal,
  type Verdict,
  closedHeadApprovalBody,
  decide_with_history,
  is_closed,
  remember_settled,
  should_close,
} from '@byok-sdk/kernel/approval';
import type { Attempt } from '@byok-sdk/kernel/attempt';
import { type Applied, type RowChange, type RunStore, tellExtensionRow, writeExtensionRows } from '@byok-sdk/store';
import { type PayloadOf, loadAttempt, readRow, untilWritten } from './rows.js';

export { APPROVALS };

/** How many decisions a row keeps for a device that did not poll them yet. */
const MAX_VERDICTS = 128;

/** What a device asks when a tool needs the approval of the user. */
export type ApprovalRequest = PayloadOf<'task.await_approval'>;

interface StoredVerdict {
  readonly approvalId: string;
  readonly verdict: Verdict;
  readonly decidedAt: string;
}

interface Record {
  readonly head: HeadApproval;
  readonly history: readonly string[];
  readonly verdicts: readonly StoredVerdict[];
  /** What the head asks. */
  readonly request?: ApprovalRequest;
  readonly askedAt?: string;
}

const EMPTY: Record = { head: Idle, history: [], verdicts: [] };

/** A tool approval that waits for the user. The Host cannot read a sealed request. */
export interface WaitingApproval {
  readonly attempt: AttemptId;
  readonly request: ApprovalRequest;
  readonly askedAt: string;
}

export class ApprovalRefusedError extends Error {
  constructor(readonly refusal: Refusal) {
    super(`The approval was refused: ${refusal}`);
    this.name = 'ApprovalRefusedError';
  }
}

async function load(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<{ record: Record; revision: number | null }> {
  const row = await readRow<Record>(store, tenant, APPROVALS, attempt);
  if (row?.value === 'forgotten') throw new Error(`The approvals of attempt ${attempt} have no body`);
  return row === null ? { record: EMPTY, revision: null } : { record: row.value, revision: row.revision };
}

function step(
  store: RunStore,
  tenant: TenantId,
  id: AttemptId,
  command: Command,
  write: (record: Record, head: HeadApproval) => Record,
): Promise<Applied> {
  return untilWritten(async () => {
    const { attempt, unchanged } = await loadAttempt(store, tenant, id);
    const { record, revision } = await load(store, tenant, id);
    const decision = decide_with_history(attempt, record.head, record.history, command);
    if (decision.decision === 'refuse') throw new ApprovalRefusedError(decision.refusal);
    if (decision.decision === 'replay') return 'replayed';
    const row: RowChange = {
      area: APPROVALS, key: id, expected: revision, body: JSON.stringify(write(record, decision.next)),
    };
    if (decision.sendVerdict && 'approvalId' in command) {
      await tellExtensionRow(store, tenant, attempt.installation, row, { version: command.approvalId, attempt: id }, [unchanged]);
    } else {
      await writeExtensionRows(store, tenant, [unchanged], [row]);
    }
    return 'committed';
  });
}

export function awaitApproval(store: RunStore, tenant: TenantId, attempt: AttemptId, request: ApprovalRequest, at: string): Promise<Applied> {
  return step(store, tenant, attempt, { type: 'await', approvalId: request.approvalId }, ({ head: previous, history, verdicts }, head) => ({
    head, history: remember_settled(history, previous, head), verdicts, request, askedAt: at,
  }));
}

/** The user decided on the device. */
export function resolveApproval(store: RunStore, tenant: TenantId, attempt: AttemptId, approvalId: string, verdict: Verdict): Promise<Applied> {
  return step(store, tenant, attempt, { type: 'resolve_local', approvalId, verdict }, ({ history, verdicts }, head) => ({
    head, history, verdicts: verdicts.filter((entry) => entry.approvalId !== approvalId),
  }));
}

/** The user decided here. */
export function decideApproval(
  store: RunStore,
  tenant: TenantId,
  attempt: AttemptId,
  approvalId: string,
  verdict: Verdict,
  at: string,
): Promise<Applied> {
  return step(store, tenant, attempt, { type: 'decide', approvalId, verdict }, ({ history, verdicts }, head) => ({
    head,
    history,
    verdicts: [...verdicts.filter((entry) => entry.approvalId !== approvalId), { approvalId, verdict, decidedAt: at }].slice(-MAX_VERDICTS),
  }));
}

export async function waitingApproval(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<WaitingApproval | null> {
  const { head, request, askedAt } = (await load(store, tenant, attempt)).record;
  if (head.state !== 'waiting') return null;
  if (request === undefined || askedAt === undefined) throw new Error(`Approval ${head.approvalId} has no request`);
  return { attempt, request, askedAt };
}

/** What the device still has to hear. A later approval does not take it back, but the end of the work does. */
export async function storedVerdict(
  store: RunStore,
  tenant: TenantId,
  attempt: AttemptId,
  approvalId: string,
): Promise<StoredVerdict | undefined> {
  return (await load(store, tenant, attempt)).record.verdicts.find((entry) => entry.approvalId === approvalId);
}

/**
 * Closes the approvals in the commit that cancels or settles the attempt, and drops their text. It
 * writes the row also when there is none, so that a request that arrives at the same time loses.
 */
export async function closedApprovals(store: RunStore, tenant: TenantId, attempt: Attempt): Promise<RowChange | null> {
  if (!should_close(attempt)) return null;
  const { record, revision } = await load(store, tenant, attempt.id);
  return is_closed(record.head)
    ? null
    : { area: APPROVALS, key: attempt.id, expected: revision, body: closedHeadApprovalBody() };
}
