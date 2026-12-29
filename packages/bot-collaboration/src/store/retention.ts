/**
 * What the store of the Bots lets go of, and when. {@link forgetReceipt} and {@link Outgoing} say it for their rows.
 *
 * The store never removes a row, so what goes is the content, and the name stays. What the owner wrote or saw stays
 * with its images: threads, turns, questions, cards and how each of them ended. It goes with the tenant.
 */
import type { TenantId } from '@byok-sdk/kernel';
import type { RunStore, WakingRow } from '@byok-sdk/store';
import { RECEIPT_KEEP_MS, forgetReceipt, receiptTurn } from '../rules/index.js';
import { RECEIPTS, TURN_ENDS } from './rows.js';
import { change, load, write } from './table.js';

/** A page of `Bots.clean`. */
export interface CleanedReceipts {
  /** Where the next page starts, or `null` after the last one. */
  readonly next: WakingRow | null;
  readonly failed: readonly { readonly row: WakingRow; readonly error: unknown }[];
}

/** See `Bots.clean`. */
export async function cleanReceipts(store: RunStore, keepMs: bigint, now: bigint, after: WakingRow | null, limit: number): Promise<CleanedReceipts> {
  if (keepMs < BigInt(RECEIPT_KEEP_MS)) throw new RangeError(`keepMs (${keepMs}) must be at least ${RECEIPT_KEEP_MS} (7 days)`);
  const due = await store.wakingRows(RECEIPTS.area, now, { limit, ...(after ? { after } : {}) });
  const failed: { readonly row: WakingRow; readonly error: unknown }[] = [];
  for (const row of due) {
    try {
      await cleanReceipt(store, row.tenantId, row.key, Number(keepMs), Number(now));
    } catch (error) {
      failed.push({ row, error });
    }
  }
  return { next: due.length === limit ? due.at(-1) ?? null : null, failed };
}

async function cleanReceipt(store: RunStore, tenant: TenantId, key: string, keepMs: number, now: number): Promise<void> {
  const receipt = await load(store, tenant, RECEIPTS, key);
  if (!receipt) return;
  const turn = receiptTurn(receipt.value);
  const end = turn === null ? null : await load(store, tenant, TURN_ENDS, turn);
  const next = forgetReceipt(receipt.value, end?.value ?? null, keepMs, now);
  // Only another clean-up changes a receipt, so nothing is lost with a lost race.
  if (next) await write(store, tenant, { rows: [change(RECEIPTS, next, receipt.revision)] });
}
