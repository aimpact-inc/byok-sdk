import type { AgentEvent } from '@byok-sdk/wire';
import { DEFAULT_MAX_INLINE_EVENT_BYTES } from '@byok-sdk/wire';
import {
  MCP_OBSERVATION_INDEX_MAX_BYTES,
  MCP_OBSERVATION_INDEX_MAX_ENTRIES,
  MCP_OBSERVATION_MAX_STRUCTURED_BYTES,
} from '@byok-sdk/wire/internal';
import { safeStringify } from './event-spill.js';
import type { ResolvedMcpServers } from './task-runner/mcp-contexts.js';

export interface DaemonTaskMcpServerBinding {
  readonly toolsetId: string;
}

export type DaemonTaskMcpObservation =
  | {
      readonly type: 'tool_use';
      readonly mcp: { readonly server: string; readonly tool: string };
      readonly toolCallId?: string;
      readonly input?: unknown;
      readonly payloadOmitted?: true;
    }
  | {
      readonly type: 'tool_result';
      readonly mcp: { readonly server: string; readonly tool: string };
      readonly toolCallId?: string;
      readonly isError?: boolean;
      readonly output?: unknown;
      readonly payloadOmitted?: true;
    };

export type DaemonTaskMcpObservations =
  | {
      readonly status: 'active';
      /** Starts at 0 at activation; increments monotonically on each recorded entry. */
      readonly revision: number;
      readonly toolsetServers: Readonly<Record<string, DaemonTaskMcpServerBinding>>;
      readonly entries: readonly DaemonTaskMcpObservation[];
    }
  | { readonly status: 'incomplete' }
  | { readonly status: 'unavailable' };

function retainedPayload(
  event: Extract<AgentEvent, { type: 'tool_use' | 'tool_result' }>,
  maxEventBytes: number,
): { input?: unknown; output?: unknown } | null {
  const serialized = safeStringify(event);
  if (serialized === undefined || event.spill !== undefined) return null;

  const fitsInline = Buffer.byteLength(serialized, 'utf8') <= maxEventBytes;
  if (!fitsInline && (event.type !== 'tool_result' || event.isError !== false)) return null;

  // Retain payloads from the serialized copy so adapter mutations cannot change the index.
  const payload = JSON.parse(serialized) as { input?: unknown; output?: unknown } | null;
  if (fitsInline) return payload;

  const output = payload?.output;
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return null;
  const { content, structuredContent } = output as { content?: unknown; structuredContent?: unknown };
  if (!Array.isArray(content) || !Object.hasOwn(output, 'structuredContent') || structuredContent === undefined) return null;

  const structuredEnvelope = { content: [], structuredContent };
  return Buffer.byteLength(JSON.stringify(structuredEnvelope), 'utf8') <= MCP_OBSERVATION_MAX_STRUCTURED_BYTES
    ? { output: structuredEnvelope }
    : null;
}

export class TaskMcpObservationIndex {
  private status: DaemonTaskMcpObservations['status'] = 'active';
  private readonly toolsetServers: Readonly<Record<string, DaemonTaskMcpServerBinding>>;
  private readonly entries: DaemonTaskMcpObservation[] = [];
  private bytes = 0;
  private readonly waiters = new Set<() => void>();

  constructor(resolvedMcp: ResolvedMcpServers | undefined) {
    const bindings = Object.create(null) as Record<string, DaemonTaskMcpServerBinding>;
    if (resolvedMcp?.ok) {
      for (const [server, toolsetId] of resolvedMcp.toolsetIdByServer) {
        bindings[server] = Object.freeze({ toolsetId });
      }
    }
    this.toolsetServers = Object.freeze(bindings);
  }

  read(): DaemonTaskMcpObservations {
    if (this.status !== 'active') return { status: this.status };
    return {
      status: 'active',
      revision: this.entries.length,
      toolsetServers: this.toolsetServers,
      entries: structuredClone(this.entries),
    };
  }

  wait(afterRevision: number, signal: AbortSignal): Promise<void> {
    if (this.status !== 'active' || this.entries.length > afterRevision) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.waiters.delete(wake);
        signal.removeEventListener('abort', onAbort);
      };
      const wake = () => { cleanup(); resolve(); };
      const onAbort = () => { cleanup(); reject(signal.reason); };
      this.waiters.add(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  record(event: AgentEvent, maxInlineEventBytes: number): void {
    if (this.status !== 'active' || (event.type !== 'tool_use' && event.type !== 'tool_result')
      || event.agentPath !== undefined || event.mcp === undefined
      || this.toolsetServers[event.mcp.server] === undefined) return;

    const { server, tool } = event.mcp;
    const identity = { mcp: { server, tool }, ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }) };
    const payload = retainedPayload(event, Math.min(maxInlineEventBytes, DEFAULT_MAX_INLINE_EVENT_BYTES));
    const omitted = payload === null ? { payloadOmitted: true as const } : {};
    const entry: DaemonTaskMcpObservation = event.type === 'tool_use'
      ? {
          type: 'tool_use', ...identity, ...omitted,
          ...(payload?.input === undefined ? {} : { input: payload.input }),
        }
      : {
          type: 'tool_result', ...identity, ...omitted,
          ...(event.isError === undefined ? {} : { isError: event.isError }),
          ...(payload?.output === undefined ? {} : { output: payload.output }),
        };
    const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (this.entries.length === MCP_OBSERVATION_INDEX_MAX_ENTRIES || this.bytes + bytes > MCP_OBSERVATION_INDEX_MAX_BYTES) {
      this.clear('incomplete');
      return;
    }
    this.entries.push(entry);
    this.bytes += bytes;
    this.wakeWaiters();
  }

  close(): void {
    this.clear('unavailable');
  }

  private clear(status: 'incomplete' | 'unavailable'): void {
    this.status = status;
    this.entries.length = 0;
    this.bytes = 0;
    this.wakeWaiters();
  }

  private wakeWaiters(): void {
    for (const wake of this.waiters) wake();
  }
}
