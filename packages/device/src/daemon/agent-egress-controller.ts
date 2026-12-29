import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type AgentEvent, HARNESS_TODO_TOOLS } from '@byok-sdk/wire';
import { AgentEgressReliablePayloadSchema } from '@byok-sdk/wire/internal';
import type { AgentRef } from '../agent-home.js';
import { sameAgentRef } from './agent-ref-equality.js';
import {
  type AgentEgressDropReason,
  type AgentEgressLaneStatus,
  type AgentEgressPolicy,
  type AgentEgressStatus,
} from './agent-egress-policy.js';
import {
  AGENT_EGRESS_DIRECTORY,
  AgentLatestValueState,
  AgentReliableQuotaError,
  AgentReliableSpool,
  type AgentReliableAck,
  type AgentReliableAppendInput,
  type AgentContentReceiptAppendInput,
  type AgentContentReceiptWithoutReliableIdentity,
  type AgentReliableEgressRecord,
} from './agent-egress-spool.js';

export interface AgentEgressControllerOptions {
  readonly policy: Readonly<AgentEgressPolicy>;
  /** Authenticated tenant identity, never accepted from an egress event. */
  readonly tenantId?: string;
}

export interface AgentEgressProgressInput {
  readonly agentRef: AgentRef;
  readonly taskId: string;
  readonly events: readonly AgentEvent[];
}

export interface AgentEgressReliableInput {
  readonly homeDir: string;
  readonly agentRef: AgentRef;
  readonly payload: unknown;
  readonly sessionRef: string;
  readonly taskId?: string;
  readonly eventId?: string;
}

export interface AgentEgressContentReceiptInput {
  readonly homeDir: string;
  readonly agentRef: AgentRef;
  /** The content-free payload before the spool supplies stable event/cursor identity. */
  readonly payload: AgentContentReceiptWithoutReliableIdentity;
  readonly taskId?: string;
}

export type AgentEgressReliableAppendResult =
  | Readonly<{ ok: true; record: AgentReliableEgressRecord }>
  | Readonly<{ ok: false; reason: AgentEgressDropReason }>;

interface AgentReliableSpoolOpenSlot {
  readonly homeDir: string;
  readonly promise: Promise<AgentReliableSpool>;
}

function agentKey(agentRef: AgentRef): string {
  return `${agentRef.agentId}\u0000${agentRef.profileRevision}`;
}

function emptyLane(): AgentEgressLaneStatus {
  return { pendingEvents: 0, pendingBytes: 0, replaced: 0, dropped: 0 };
}

/** Harness todo tools whose latest call survives `latest-value` batch coalescing for `@byok-sdk/cloud` `todoProgress`. */
const TODO_TOOL_NAMES: ReadonlySet<string> = new Set(HARNESS_TODO_TOOLS);

/**
 * The one daemon-owned policy consumer. Reliable and latest-value retain
 * distinct types and stores; retries are sends, and only exact acknowledgments
 * retire durable records.
 */
export class AgentEgressController {
  private readonly latest = new AgentLatestValueState();
  private readonly spools = new Map<string, AgentReliableSpool>();
  private readonly spoolOpens = new Map<string, AgentReliableSpoolOpenSlot>();
  private reliableAppendTail: Promise<void> = Promise.resolve();
  private readonly latestStatus = emptyLane();
  private readonly reliableStatus = emptyLane();
  private active = true;

  constructor(private readonly options: AgentEgressControllerOptions) {}

  get policy(): Readonly<AgentEgressPolicy> { return this.options.policy; }

  /** Permanently fail closed after its authenticated enrollment is replaced. */
  deactivate(): void {
    this.active = false;
  }

  status(): AgentEgressStatus {
    const reliable = this.reliableRecords();
    return Object.freeze({
      policyRevision: this.options.policy.policyRevision,
      latestValue: Object.freeze({ ...this.latestStatus, pendingEvents: this.latest.pendingEvents, pendingBytes: this.latest.pendingBytes }),
      reliable: Object.freeze({ ...this.reliableStatus, pendingEvents: reliable.length, pendingBytes: reliable.reduce((total, record) => total + record.byteCount, 0) }),
    });
  }

  noteTransportDrop(reason: AgentEgressDropReason): void {
    this.noteDrop('latest-value', reason);
  }

  /**
   * Coalesce to the latest value before TaskRunner builds a `task.progress`
   * envelope. Events go to the Host as the runtime produced them. An `error`
   * reports a failure, so every accepted `error` is sent. The applied tier,
   * the latest todo tool call (so a fast todo pair is not split or dropped in
   * a 250 ms batch), and ordinary progress each coalesce to their own latest
   * value.
   */
  projectLatestValue(input: AgentEgressProgressInput): readonly AgentEvent[] {
    if (!this.active) {
      this.noteDrop('latest-value', 'policy_denied');
      return [];
    }
    if (this.options.tenantId === undefined) return Object.freeze([...input.events]);

    const accepted: number[] = [];
    const errors = new Set<number>();
    const pendingTodoUses = new Map<string, number>();
    let latest = -1;
    let latestTier = -1;
    let latestTodoUse = -1;
    let latestTodoResult = -1;
    let latestTodoResultUse = -1;
    for (const [index, event] of input.events.entries()) {
      const offered = this.latest.offer({ agentRef: input.agentRef, tenantId: this.options.tenantId, event }, this.options.policy);
      if (!offered.accepted) {
        this.noteDrop('latest-value', offered.reason);
        continue;
      }
      accepted.push(index);
      if (event.type === 'error') {
        errors.add(index);
      } else if (event.type === 'service_tier') {
        latestTier = index;
      } else if (event.type === 'tool_use' && TODO_TOOL_NAMES.has(event.tool)) {
        if (event.toolCallId !== undefined) pendingTodoUses.set(event.toolCallId, index);
        latestTodoUse = index;
      } else if (event.type === 'tool_result' && TODO_TOOL_NAMES.has(event.tool)) {
        const useIndex = event.toolCallId === undefined ? undefined : pendingTodoUses.get(event.toolCallId);
        if (useIndex !== undefined) {
          pendingTodoUses.delete(event.toolCallId!);
          if (latestTodoUse === useIndex) latestTodoUse = [...pendingTodoUses.values()].at(-1) ?? -1;
        }
        const useEvent = useIndex === undefined ? undefined : input.events[useIndex];
        const spilled = event.tool === 'todo'
          ? event.spill !== undefined
          : useEvent?.type === 'tool_use' && useEvent.spill !== undefined;
        // Pi's `todo` list is its output, so only an explicit success counts; an input-list tool (TodoWrite,
        // update_plan) counts unless it failed, as todoProgress folds an unknown outcome (#2751).
        const counts = event.tool === 'todo' ? event.isError === false : event.isError !== true;
        if (counts && !spilled) {
          latestTodoResult = index;
          latestTodoResultUse = useIndex ?? -1;
        } else {
          latest = index;
        }
      } else {
        latest = index;
      }
    }
    const sent = (index: number): boolean =>
      index === latest || index === latestTier || index === latestTodoResult || index === latestTodoResultUse
      || index === latestTodoUse || errors.has(index);
    for (const index of accepted) {
      if (sent(index)) continue;
      this.latestStatus.replaced += 1;
      this.noteDrop('latest-value', 'coalesced', false);
    }
    return Object.freeze(input.events.filter((_event, index) => sent(index)));
  }

  async appendReliable(input: AgentEgressReliableInput): Promise<AgentEgressReliableAppendResult> {
    const tenantId = this.options.tenantId;
    if (!this.active || tenantId === undefined) {
      this.noteDrop('reliable', 'policy_denied');
      return { ok: false, reason: 'policy_denied' };
    }
    // The payload goes to the Host as is. It must still be a valid wire value
    // (JSON, at most 256 KiB) before the spool makes it durable.
    if (!AgentEgressReliablePayloadSchema.shape.payload.safeParse(input.payload).success) {
      this.noteDrop('reliable', 'invalid_envelope');
      return { ok: false, reason: 'invalid_envelope' };
    }
    try {
      const spoolOpen = this.spoolFor(input.homeDir, input.agentRef);
      return await this.withAppendTail(async () => {
        const spool = await spoolOpen;
        this.bindSpool(input.agentRef, spool, spoolOpen);
        const record = await spool.append({
          agentRef: input.agentRef,
          tenantId,
          policyRevision: this.options.policy.policyRevision,
          payload: input.payload,
          sessionRef: input.sessionRef,
          ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
          ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
        } satisfies AgentReliableAppendInput, this.options.policy, this.tenantPendingBytes());
        return { ok: true, record };
      });
    } catch (error) {
      const reason: AgentEgressDropReason = error instanceof AgentReliableQuotaError ? error.reason : 'backpressure';
      this.noteDrop('reliable', reason);
      return { ok: false, reason };
    }
  }

  /**
   * Content decisions are reliable facts too. They never enter the generic
   * egress payload authority: the spool persists their exact protocol payload
   * with `wireType: agent.content.receipt` before any transport attempt.
   */
  async appendContentReceipt(input: AgentEgressContentReceiptInput): Promise<AgentEgressReliableAppendResult> {
    const tenantId = this.options.tenantId;
    if (!this.active || tenantId === undefined) {
      this.noteDrop('reliable', 'policy_denied');
      return { ok: false, reason: 'policy_denied' };
    }
    try {
      const spoolOpen = this.spoolFor(input.homeDir, input.agentRef);
      return await this.withAppendTail(async () => {
        const spool = await spoolOpen;
        this.bindSpool(input.agentRef, spool, spoolOpen);
        const record = await spool.appendContentReceipt({
          agentRef: input.agentRef,
          tenantId,
          policyRevision: this.options.policy.policyRevision,
          sessionRef: input.payload.sessionRef,
          payload: input.payload,
          ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
        } satisfies AgentContentReceiptAppendInput, this.options.policy, this.tenantPendingBytes());
        return { ok: true, record };
      });
    } catch (error) {
      const reason: AgentEgressDropReason = error instanceof AgentReliableQuotaError ? error.reason : 'backpressure';
      this.noteDrop('reliable', reason);
      return { ok: false, reason };
    }
  }

  /** Retires only the record whose full Agent/tenant/revision/id/cursor tuple matches. */
  async acknowledge(ack: AgentReliableAck): Promise<boolean> {
    const spool = this.spools.get(agentKey(ack.agentRef));
    if (!this.active || !spool || this.options.tenantId === undefined || ack.tenantId !== this.options.tenantId) {
      this.noteDrop('reliable', 'ack_mismatch');
      return false;
    }
    const accepted = await spool.acknowledge(ack);
    if (!accepted) this.noteDrop('reliable', 'ack_mismatch');
    return accepted;
  }

  /** Re-open every existing Agent-local spool before retrying stable records after restart. */
  async recover(agentsRoot: string): Promise<void> {
    if (!path.isAbsolute(agentsRoot)) throw new Error('Agent egress recovery root must be absolute');
    if (!this.active) throw new Error('Agent egress recovery requires an active authenticated enrollment');
    if (this.options.tenantId === undefined) {
      throw new Error('Agent egress recovery requires one authenticated tenant authority');
    }
    const canonicalAgentsRoot = await fs.realpath(agentsRoot);
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(canonicalAgentsRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const homeDir = path.join(canonicalAgentsRoot, entry.name);
      const canonicalHome = await fs.realpath(homeDir);
      const relativeHome = path.relative(canonicalAgentsRoot, canonicalHome);
      if (relativeHome !== entry.name || relativeHome.includes(path.sep) || path.isAbsolute(relativeHome)) {
        throw new Error(`Agent egress recovery home escaped the canonical agents root: ${entry.name}`);
      }
      try {
        await fs.lstat(path.join(homeDir, AGENT_EGRESS_DIRECTORY));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const spool = await AgentReliableSpool.open(canonicalHome);
      for (const record of spool.records()) {
        if (record.agentRef.agentId !== entry.name) {
          throw new Error(`Agent egress spool in ${entry.name} claims Agent ${record.agentRef.agentId}`);
        }
        if (record.tenantId !== this.options.tenantId) {
          throw new Error(`Agent egress spool in ${entry.name} claims a different tenant`);
        }
        const key = agentKey(record.agentRef);
        const existing = this.spools.get(key);
        if (existing && existing !== spool) throw new Error('multiple Agent egress spools claim the same AgentRef');
        this.spools.set(key, spool);
      }
    }
  }

  reliableRecords(): readonly AgentReliableEgressRecord[] {
    return Object.freeze(
      [...this.spools.values()]
        .flatMap((spool) => spool.records())
        .filter((record) => this.options.tenantId === undefined || record.tenantId === this.options.tenantId)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.cursor - right.cursor),
    );
  }

  private spoolFor(homeDir: string, agentRef: AgentRef): Promise<AgentReliableSpool> {
    const key = agentKey(agentRef);
    const existing = this.spools.get(key);
    if (existing) {
      if (existing.homeDir !== homeDir) throw new Error('Agent reliable spool is already bound to a different home');
      return Promise.resolve(existing);
    }
    const inFlight = this.spoolOpens.get(key);
    if (inFlight !== undefined) {
      if (inFlight.homeDir !== homeDir) throw new Error('Agent reliable spool opening is already bound to a different home');
      return inFlight.promise;
    }
    const opened = (async () => {
      const spool = await AgentReliableSpool.open(homeDir);
      if (spool.records().some((record) => !sameAgentRef(record.agentRef, agentRef))) {
        throw new Error('Agent-local reliable spool has a different AgentRef');
      }
      return spool;
    })();
    const slot: AgentReliableSpoolOpenSlot = { homeDir, promise: opened };
    this.spoolOpens.set(key, slot);
    void opened.catch(() => {
      if (this.spoolOpens.get(key) === slot) this.spoolOpens.delete(key);
    });
    return opened;
  }

  private bindSpool(agentRef: AgentRef, spool: AgentReliableSpool, spoolOpen: Promise<AgentReliableSpool>): void {
    const key = agentKey(agentRef);
    const existing = this.spools.get(key);
    try {
      if (existing && existing !== spool) throw new Error('multiple Agent egress spools claim the same AgentRef');
      this.spools.set(key, spool);
    } finally {
      const slot = this.spoolOpens.get(key);
      if (slot?.promise === spoolOpen) this.spoolOpens.delete(key);
    }
  }

  private tenantPendingBytes(): number {
    return this.reliableRecords().reduce((total, record) => total + record.byteCount, 0);
  }

  private async withAppendTail<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.reliableAppendTail;
    let release!: () => void;
    this.reliableAppendTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      return await operation();
    } finally {
      release();
    }
  }

  private noteDrop(lane: 'latest-value' | 'reliable', reason: AgentEgressDropReason, countDrop = true): void {
    const laneStatus = lane === 'latest-value' ? this.latestStatus : this.reliableStatus;
    if (countDrop) laneStatus.dropped += 1;
    laneStatus.lastDropReason = reason;
  }
}
