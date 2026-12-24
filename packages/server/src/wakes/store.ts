import { randomUUID } from 'node:crypto';
import { WAKE_RETENTION_MS, WakeConflictError, type WakeScheduleInput, type WakeScheduleResult, type WakeRecord } from './types.js';

export interface StoredWake extends Omit<WakeRecord, 'state'> {
  state: 'queued' | 'done';
  dueAt: number;
  doneAt?: number;
}
/** Server-local port. It never enters the hosted cloud kernel. */
export interface WakeStore {
  schedule(input: WakeScheduleInput, now: number): Promise<WakeScheduleResult>;
  cancel(dedupKey: string): Promise<boolean>;
  pending(): Promise<readonly StoredWake[]>;
  nextDueAt(): Promise<number | undefined>;
  beginDelivery(now: number): Promise<StoredWake | undefined>;
  complete(wakeId: string, now: number): Promise<void>;
  reject(wakeId: string, retryAt: number, lastError: string): Promise<void>;
  collectExpired(now: number, limit: number): Promise<number>;
}
export function assertWakeContent(existing: Pick<StoredWake, 'availableAt' | 'payload'>, input: WakeScheduleInput): void {
  if (existing.availableAt !== input.availableAt || existing.payload !== input.payload) throw new WakeConflictError();
}
export function dueOrder(a: StoredWake, b: StoredWake): number {
  return a.dueAt - b.dueAt || (a.wakeId < b.wakeId ? -1 : a.wakeId > b.wakeId ? 1 : 0);
}
export function assertCollectLimit(now: number, limit: number): void {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid wake collection bounds');
}
