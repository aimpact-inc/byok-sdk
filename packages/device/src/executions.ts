import { attemptId as parseAttemptId, type AttemptId } from '@byok-sdk/kernel';
import type { Launch, Runtime } from '@byok-sdk/runtime';
import type { TerminalAgentHomeMemoryChange } from '@byok-sdk/wire';
import type { DaemonTaskMcpObservations } from './daemon/task-mcp-observations.js';
import type { DaemonTaskSettlement } from './daemon/task-settlement.js';
import type { AgentMemory } from './memory.js';
import type { Refusal } from './runtimes.js';
import type { Toolsets } from './toolsets.js';

export type Declined =
  | { readonly kind: 'unable'; readonly refusal: Refusal }
  | { readonly kind: 'cancelled' };

export interface MemoryEvidence {
  readonly change?: TerminalAgentHomeMemoryChange;
  readonly overLimit?: number;
}

export interface Work {
  readonly runtime: Runtime;
  readonly launch: Launch;
  readonly prompt: string;
  readonly memory?: AgentMemory;
  readonly tools?: Toolsets;
  readonly timeLimitMs?: number;
}

export interface Workspaces {
  admit(attempt: AttemptId, content: string): Promise<Work | Declined>;
  sessionOpened(attempt: AttemptId, session: string): Promise<void>;
  watchesMemory(attempt: AttemptId): boolean;
  memoryEvidence(attempt: AttemptId): Promise<MemoryEvidence>;
  release(attempt: AttemptId): Promise<void>;
  expectRelease(attempt: AttemptId, soon: boolean): void;
}

export interface ExecutionsEngine {
  approve(attemptId: string, opts: { readonly approvalId: string }): Promise<void>;
  reject(attemptId: string, opts: { readonly approvalId: string; readonly reason?: string }): Promise<void>;
  requestMcpApproval(
    attemptId: string,
    summary: string,
    signal: AbortSignal,
  ): Promise<{ readonly approved: boolean; readonly reason?: string }>;
  whenTaskSettled(
    attemptId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DaemonTaskSettlement>;
  readTaskMcpObservations(attemptId: string): DaemonTaskMcpObservations;
  waitForTaskMcpObservations(
    attemptId: string,
    afterRevision: number,
    signal: AbortSignal,
  ): Promise<void>;
}

/**
 * Rust-aligned `Executions` facade exposing typed `AttemptId` APIs (`ADR-0094 §2`)
 * over the 0.57.1 journal-backed task runner. Keeps `whenTaskSettled`,
 * `requestMcpApproval` (`requestToolAuthorization`), and `readTaskMcpObservations`.
 */
export class Executions {
  readonly #engine: ExecutionsEngine;

  constructor(engine: ExecutionsEngine) {
    this.#engine = engine;
  }

  async approve(attempt: AttemptId, approvalId: string): Promise<void> {
    await this.#engine.approve(parseAttemptId(attempt), { approvalId });
  }

  async reject(attempt: AttemptId, approvalId: string, reason?: string): Promise<void> {
    await this.#engine.reject(parseAttemptId(attempt), {
      approvalId,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  async requestMcpApproval(
    attempt: AttemptId,
    summary: string,
    signal: AbortSignal,
  ): Promise<{ readonly approved: boolean; readonly reason?: string }> {
    return this.#engine.requestMcpApproval(parseAttemptId(attempt), summary, signal);
  }

  async whenTaskSettled(
    attempt: AttemptId,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DaemonTaskSettlement> {
    return this.#engine.whenTaskSettled(parseAttemptId(attempt), options);
  }

  readTaskMcpObservations(attempt: AttemptId): DaemonTaskMcpObservations {
    return this.#engine.readTaskMcpObservations(parseAttemptId(attempt));
  }

  async waitForTaskMcpObservations(
    attempt: AttemptId,
    afterRevision: number,
    signal: AbortSignal,
  ): Promise<void> {
    await this.#engine.waitForTaskMcpObservations(parseAttemptId(attempt), afterRevision, signal);
  }
}
