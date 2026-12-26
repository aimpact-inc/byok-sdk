import type { TenantId } from '@byok-sdk/kernel';
import type { StoreAgentRef } from './stores/ports.js';

export interface AgentMessageDraftCursor {
  readonly revision: number;
  readonly offset: number;
}
export interface AgentMessageDraftRow {
  readonly taskId: string;
  readonly deviceId: string;
  readonly agentRef: { agentId: string; profileRevision: string };
  readonly revision: number;
  readonly text: string;
  readonly byteCount: number;
  readonly state: 'open' | 'overflow' | 'gap';
  readonly updatedAt: string;
  readonly expiresAt: string;
}
export interface AgentMessageDraftApplyInput extends AgentMessageDraftCursor {
  readonly taskId: string;
  readonly deviceId: string;
  readonly agentRef: StoreAgentRef;
  readonly text: string;
  readonly overflow?: true;
  readonly maxBytes: number;
  readonly now: string;
}
export type AgentMessageDraftApplyResult = 'applied' | 'stale' | 'gap' | 'overflow';
export interface AgentMessageDraftStore {
  apply(tenant: TenantId, input: AgentMessageDraftApplyInput): Promise<AgentMessageDraftApplyResult>;
  read(tenant: TenantId, taskId: string): Promise<AgentMessageDraftRow | undefined>;
  delete(tenant: TenantId, taskId: string): Promise<void>;
  sweepExpired(now: string): Promise<void>;
}
export interface AgentMessageDraftReadback extends AgentMessageDraftCursor {
  readonly text: string;
  readonly byteCount: number;
  readonly state: AgentMessageDraftRow['state'] | 'ended' | 'discarded';
}

/** The cursor is a UTF-8 boundary. A cursor beyond retained text has no suffix. */
export function agentMessageDraftSuffix(text: string, cursor: AgentMessageDraftCursor | undefined, revision: number): { offset: number; text: string } {
  if (cursor === undefined || cursor.revision !== revision) return { offset: 0, text };
  if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0) throw new RangeError('Draft offset must be a non-negative integer.');
  const bytes = new TextEncoder().encode(text);
  const suffix = bytes.subarray(cursor.offset);
  // A byte inside a code point must not produce a replacement character.
  return { offset: cursor.offset, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(suffix) };
}
