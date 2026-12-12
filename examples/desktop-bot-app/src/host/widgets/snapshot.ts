import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonTaskMcpObservation, DaemonTaskMcpObservations } from '@byok-sdk/client';
import { isPlainObject, type SnapshotRef } from '../../widgets/spec.ts';
import type { WidgetOutcome } from '../../widgets/types.ts';
import { refuseCall } from '../store/store.ts';

export const snapshotRefUnavailable = () => refuseCall(
  'SNAPSHOT_REF_UNAVAILABLE', 'unavailable', '/snapshotRef', 'The task cannot supply this snapshot',
);
export const snapshotRefUnresolved = () => refuseCall(
  'SNAPSHOT_REF_UNRESOLVED', 'unresolved', '/snapshotRef', 'No matching data tool result was found in this task',
);

/** Most server ids an unknown-server refusal lists. */
const KNOWN_SERVERS_MAX = 8;
const MAX_SNAPSHOT_CHOICES = 8;

/** Declared by the embedding Host, independently of the permission to invoke a tool. */
export interface SnapshotSource {
  readonly toolsetId: string;
  readonly server: string;
  readonly tool: string;
}

/** A selector, never authority. The task assertion and frozen binding are checked again on every call. */
function snapshotId(taskId: string, toolsetId: string, use: ToolUse): string {
  const key = JSON.stringify([taskId, toolsetId, use.mcp.server, use.mcp.tool, use.toolCallId]);
  return 's_' + createHash('sha256').update(key).digest('hex').slice(0, 24);
}

/**
 * `snapshotRef.server` names no server of the task's frozen toolsets. Some runtimes show a server id to the model in
 * another form (Codex: `report_fixture_data` or `mcp__report_fixture_data` for `report-fixture-data`, #2722 §13.3),
 * so the refusal lists the ids the reference can name and the model copies one in its next call.
 */
function unknownServer(servers: Extract<DaemonTaskMcpObservations, { status: 'active' }>['toolsetServers'], sources: readonly SnapshotSource[]): WidgetOutcome<never> {
  const ids = Object.entries(servers).filter(([server, binding]) =>
    binding.exposure === 'direct' && sources.some(source => source.toolsetId === binding.toolsetId && source.server === server),
  ).map(([id]) => id).sort();
  const listed = ids.slice(0, KNOWN_SERVERS_MAX).map(id => `"${id}"`).join(', ');
  return refuseCall('SNAPSHOT_REF_UNRESOLVED', 'unresolved', '/snapshotRef/server', ids.length === 0
    ? 'This task has no data tool server that a snapshot can name'
    : `This task has no data tool server by that name; set snapshotRef.server to the exact id of the server you called: ${listed}`);
}

const invalidPayload = () => refuseCall(
  'SNAPSHOT_INVALID', 'invalid-payload', '', 'The data tool result must provide a structured payload or one JSON text item',
);

type ToolUse = Extract<DaemonTaskMcpObservation, { type: 'tool_use' }>;
type ToolResult = Extract<DaemonTaskMcpObservation, { type: 'tool_result' }>;

function sameTool({ mcp }: DaemonTaskMcpObservation, ref: SnapshotRef): boolean {
  return mcp.server === ref.server && mcp.tool === ref.tool;
}

function matchingUse(
  entries: readonly DaemonTaskMcpObservation[], ref: SnapshotRef, taskId: string, toolsetId: string,
): WidgetOutcome<ToolUse | undefined> {
  const matches: ToolUse[] = [];
  let uncertain = false;
  for (const entry of entries) {
    if (entry.type !== 'tool_use' || !sameTool(entry, ref)) continue;
    if (entry.payloadOmitted || !isPlainObject(entry.input)) uncertain = true;
    else if (isDeepStrictEqual(entry.input, ref.input)) matches.push(entry);
  }
  if (ref.snapshotId !== undefined) {
    if (uncertain) return snapshotRefUnavailable();
    const selected = matches.filter(use => use.toolCallId !== undefined && snapshotId(taskId, toolsetId, use) === ref.snapshotId);
    return selected.length === 1 ? { ok: true, value: selected[0] } : snapshotRefUnavailable();
  }
  if (matches.length < 2) return uncertain ? snapshotRefUnavailable() : { ok: true, value: matches[0] };

  // The MCP servers are external to this Host. Advertise only completed, paired successes, in call order,
  // without putting a runtime call id, the inputs or a result in the refusal. Never pick a winner implicitly.
  const choices: string[] = [];
  if (!uncertain) {
    for (const [index, use] of matches.entries()) {
      const pair = pairedResult(entries, use, ref);
      if (!pair.ok || !pair.value || !decodePayload(pair.value, ref).ok) continue;
      choices.push(`call ${index + 1} = ${snapshotId(taskId, toolsetId, use)}`);
      if (choices.length === MAX_SNAPSHOT_CHOICES) break;
    }
  }
  return refuseCall('SNAPSHOT_REF_AMBIGUOUS', 'ambiguous', '/snapshotRef', choices.length === 0
    ? 'Multiple matching calls and no selectable result. In a new turn fetch the data once.'
    : `Retry render_widget with the same reference and set snapshotRef.snapshotId to the intended result (matching calls in request order): ${choices.join(', ')}. Do not fetch again.`);
}

function pairedResult(entries: readonly DaemonTaskMcpObservation[], matched: ToolUse, ref: SnapshotRef): WidgetOutcome<ToolResult | undefined> {
  const { toolCallId } = matched;
  if (toolCallId === undefined) return snapshotRefUnavailable();
  let result: ToolResult | undefined;
  for (const entry of entries) {
    if (entry.type === 'tool_result' && entry.toolCallId === undefined && sameTool(entry, ref)) return snapshotRefUnavailable();
    if (entry === matched || entry.toolCallId !== toolCallId) continue;
    if (entry.type !== 'tool_result' || result !== undefined) return snapshotRefUnavailable();
    result = entry;
  }
  return { ok: true, value: result };
}

function decodePayload(result: ToolResult, ref: SnapshotRef): WidgetOutcome<unknown> {
  // The index can retain a structured-only result envelope when the full event exceeds the inline limit.
  if (result.payloadOmitted || !sameTool(result, ref) || result.isError !== false) return snapshotRefUnavailable();
  const { output } = result;
  if (!isPlainObject(output) || !Array.isArray(output.content)) return snapshotRefUnavailable();
  if (Object.hasOwn(output, 'structuredContent')) return { ok: true, value: output.structuredContent };
  const [item] = output.content;
  if (output.content.length !== 1 || !isPlainObject(item) || item.type !== 'text' || typeof item.text !== 'string') return invalidPayload();
  try {
    return { ok: true, value: JSON.parse(item.text) as unknown };
  } catch {
    return invalidPayload();
  }
}

/** D5 rules 1–3. The daemon records only root-agent, direct MCP observations from the frozen task configuration. */
export function resolveSnapshot(
  observations: DaemonTaskMcpObservations, ref: SnapshotRef, taskId: string, sources: readonly SnapshotSource[],
): WidgetOutcome<unknown> | { afterRevision: number } {
  if (observations.status !== 'active') return snapshotRefUnavailable();
  const { entries, revision, toolsetServers } = observations;
  const binding = Object.hasOwn(toolsetServers, ref.server) ? toolsetServers[ref.server] : undefined;
  if (binding === undefined) return unknownServer(toolsetServers, sources);
  if (binding.exposure !== 'direct' || !sources.some(source =>
    source.toolsetId === binding.toolsetId && source.server === ref.server && source.tool === ref.tool,
  )) return snapshotRefUnavailable();

  const matched = matchingUse(entries, ref, taskId, binding.toolsetId);
  if (!matched.ok) return matched;
  if (matched.value === undefined) return { afterRevision: revision };
  const result = pairedResult(entries, matched.value, ref);
  if (!result.ok) return result;
  return result.value === undefined ? { afterRevision: revision } : decodePayload(result.value, ref);
}
