import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { PermissionsMethods } from '../../bridge/domains/permissions.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { runLocalCommitUnderPhoneFence } from '../connect/commit-fence.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import {
  type ConnectedServer, decisionKey, hostToolCatalog, TOOL_DECISIONS, type ToolDecisionOverrides, type ToolDecisionStore, withoutToolsets,
} from './tool-rules.ts';
import type { PermissionMutationResult, PermissionRulesView, SetToolDecisionParams, ToolDecision } from './types.ts';

const expectedRevision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1);
const decision = z.enum(TOOL_DECISIONS);
const toolName = z.string().min(1).max(128);
/** A connected tool's key adds its toolset's `sha256:` definition revision in front. */
const tools = z.record(z.string().min(3).max(71 + 1 + 257), decision);
const SCHEMA_VERSION = 3;
const disk = z.strictObject({ schemaVersion: z.literal(SCHEMA_VERSION), revision: expectedRevision, tools: tools.optional() });
const setRunWithoutAsking = z.strictObject({ enabled: z.boolean() });
const setTool = z.strictObject({ expectedRevision, server: toolName, tool: toolName, decision: decision.nullable() });
export type PermissionsFile = z.infer<typeof disk>;

export function permissionsStore(initial: PermissionsFile) {
  let current = initial;
  return {
    current: () => current,
    replace: (next: PermissionsFile) => { current = next; },
  };
}
export type PermissionsStore = ReturnType<typeof permissionsStore>;

export const permissionsFile = (root: string): string => path.join(root, 'host', 'permissions.json');

export class PermissionsDamagedError extends Error {}

export async function readPermissions(file: string): Promise<PermissionsFile> {
  let text: string;
  try { text = await readFile(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { schemaVersion: SCHEMA_VERSION, revision: 0 };
    }
    throw error;
  }
  const damaged = () => new PermissionsDamagedError(`Permissions file ${file} is damaged or uses an unsupported format`);
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch { throw damaged(); }
  const current = disk.safeParse(raw);
  if (!current.success) throw damaged();
  return current.data;
}

function params<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new BridgeError('invalid_params', 'Invalid permission rules parameters');
  return result.data;
}

export interface PermissionsControllerDeps {
  readonly permissions: PermissionsStore;
  readonly toolDecisions: ToolDecisionStore;
  readonly productToolsets: Pick<HostContext['productToolsets'], 'rows' | 'mcpToolRules'>;
  readonly connectedServers: () => readonly ConnectedServer[];
  readonly hostStorageRoot: string;
  changed(): void;
}

export interface PermissionsController {
  view(): PermissionRulesView;
  setToolDecision(input: SetToolDecisionParams): Promise<PermissionMutationResult>;
  /** Writes the existing per-tool `'allow'` rule against the latest revision (reused by `activity.approve({ always: true })`). */
  allowTool(server: string, tool: string): Promise<PermissionMutationResult>;
  /**
   * Drops every decision on the tools of the library toolsets `ids`, so they ask again if they come back. Call it
   * before the toolsets leave the library. It rejects when the file cannot be saved, and then no decision changed.
   */
  forgetToolsets(ids: readonly string[]): Promise<void>;
}

/** Single serialized writer for `permissions.json` and the live `toolDecisions` store. */
export function createPermissionsController(deps: PermissionsControllerDeps): PermissionsController {
  const { permissions, toolDecisions, productToolsets, connectedServers, hostStorageRoot } = deps;
  let pending = Promise.resolve();
  const view = (): PermissionRulesView => ({
    revision: permissions.current().revision,
    productToolsets: productToolsets.rows,
    tools: hostToolCatalog(productToolsets, connectedServers(), toolDecisions.current()),
  });
  const serialized = <T>(commit: () => Promise<T>): Promise<T> => {
    const work = pending.then(() => runLocalCommitUnderPhoneFence(commit));
    pending = work.then(() => {}, () => {});
    return work;
  };
  const save = async (nextTools: ToolDecisionOverrides): Promise<void> => {
    const { tools: _tools, ...base } = permissions.current();
    const revision = base.revision + 1;
    const next: PermissionsFile = Object.keys(nextTools).length === 0 ? { ...base, revision } : { ...base, revision, tools: { ...nextTools } };
    await writeJsonAtomically(permissionsFile(hostStorageRoot), next);
    permissions.replace(next);
    toolDecisions.replace(nextTools);
  };
  const apply = (server: string, tool: string, nextDecision: ToolDecision | null, expected?: number): Promise<PermissionMutationResult> =>
    serialized(async () => {
      const current = permissions.current();
      if (expected !== undefined && expected !== current.revision) {
        return { ok: false, code: 'permission_revision_conflict', message: 'Permission rules changed. Reload them and try again.' };
      }
      const connected = connectedServers();
      const row = hostToolCatalog(productToolsets, connected, toolDecisions.current()).find(entry => entry.server === server && entry.tool === tool);
      if (!row) return { ok: false, code: 'permission_tool_unknown', message: 'This app has no such tool' };
      const key = decisionKey(row, connected);
      const { [key]: _old, ...rest } = current.tools ?? {};
      const nextTools = nextDecision === null ? rest : { ...rest, [key]: nextDecision };
      try { await save(nextTools); }
      catch { return { ok: false, code: 'permission_store_failed', message: 'Permission rules could not be saved' }; }
      deps.changed();
      return { ok: true, view: view() };
    });
  return {
    view,
    setToolDecision: input => apply(input.server, input.tool, input.decision, input.expectedRevision),
    allowTool: (server, tool) => apply(server, tool, 'allow'),
    forgetToolsets: ids => serialized(async () => {
      const tools = permissions.current().tools ?? {};
      const kept = withoutToolsets(tools, ids, connectedServers());
      if (Object.keys(kept).length === Object.keys(tools).length) return;
      await save(kept);
      deps.changed();
    }),
  };
}

export async function createPermissionsDomain(context: HostContext): Promise<HostDomain<PermissionsMethods>> {
  return {
    handlers: {
      'permissions.view': () => context.permissionsController.view(),
      'permissions.setToolDecision': raw => context.permissionsController.setToolDecision(params(setTool, raw)),
      'permissions.runWithoutAsking': () => context.runWithoutAsking.current(),
      'permissions.setRunWithoutAsking': async raw => {
        await context.runWithoutAsking.set(params(setRunWithoutAsking, raw).enabled);
        return context.runWithoutAsking.current();
      },
    },
  };
}
