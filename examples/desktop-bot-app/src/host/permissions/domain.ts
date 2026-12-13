import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { PermissionsMethods } from '../../bridge/domains/permissions.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { BROWSER_TOOLSET_ID, DESKTOP_TOOLSET_ID } from '../../effects/protocol.ts';
import { runLocalCommitUnderPhoneFence } from '../connect/commit-fence.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import { hostToolCatalog, TOOL_DECISIONS, toolKey, type ToolDecisionStore } from './tool-rules.ts';
import type { PermissionMutationResult, PermissionRulesView, SetToolDecisionParams, ToolDecision } from './types.ts';

const expectedRevision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1);
const decision = z.enum(TOOL_DECISIONS);
const toolName = z.string().min(1).max(128);
const tools = z.record(z.string().min(3).max(257), decision);
const SCHEMA_VERSION = 3;
const disk = z.strictObject({ schemaVersion: z.literal(SCHEMA_VERSION), revision: expectedRevision, tools: tools.optional() });
/**
 * Schema 2 keyed the effects tools under the vendors' names. Schema 3 keys them under the Host-owned server names, so
 * the owner's saved deny/ask survives the rename. A v2 file is rewritten once at Host start; nothing reads v2 after
 * that. Remove this path under the condition in #3135.
 */
const diskV2 = z.strictObject({ schemaVersion: z.literal(2), revision: expectedRevision, tools: tools.optional() });
const V2_SERVER_NAMES: ReadonlyMap<string, string> = new Map([['agent-browser', BROWSER_TOOLSET_ID], ['cua-driver', DESKTOP_TOOLSET_ID]]);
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
  if (current.success) return current.data;
  const v2 = diskV2.safeParse(raw);
  if (!v2.success) throw damaged();
  let tools: Record<string, z.infer<typeof decision>> | undefined;
  if (v2.data.tools !== undefined) {
    tools = Object.create(null) as Record<string, z.infer<typeof decision>>;
    for (const [key, value] of Object.entries(v2.data.tools)) {
      const slash = key.indexOf('/');
      const server = slash > 0 ? V2_SERVER_NAMES.get(key.slice(0, slash)) : undefined;
      const next = server === undefined ? key : `${server}${key.slice(slash)}`;
      if (Object.hasOwn(tools, next)) throw damaged();
      tools[next] = value;
    }
  }
  // A renamed key can outgrow the schema; refuse it now rather than write a file the next start rejects.
  const migrated = disk.safeParse({ schemaVersion: SCHEMA_VERSION, revision: v2.data.revision, ...(tools === undefined ? {} : { tools }) });
  if (!migrated.success) throw damaged();
  await writeJsonAtomically(file, migrated.data);
  return migrated.data;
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
  readonly hostStorageRoot: string;
  changed(): void;
}

export interface PermissionsController {
  view(): PermissionRulesView;
  setToolDecision(input: SetToolDecisionParams): Promise<PermissionMutationResult>;
  /** Writes the existing per-tool `'allow'` rule against the latest revision (reused by `activity.approve({ always: true })`). */
  allowTool(server: string, tool: string): Promise<PermissionMutationResult>;
}

/** Single serialized writer for `permissions.json` and the live `toolDecisions` store. */
export function createPermissionsController(deps: PermissionsControllerDeps): PermissionsController {
  const { permissions, toolDecisions, productToolsets, hostStorageRoot } = deps;
  let pending = Promise.resolve();
  const view = (): PermissionRulesView => ({
    revision: permissions.current().revision,
    productToolsets: productToolsets.rows,
    tools: hostToolCatalog(productToolsets, toolDecisions.current()),
  });
  const apply = (server: string, tool: string, nextDecision: ToolDecision | null, expected?: number): Promise<PermissionMutationResult> => {
    const work = pending.then(() => runLocalCommitUnderPhoneFence(async (): Promise<PermissionMutationResult> => {
      const current = permissions.current();
      if (expected !== undefined && expected !== current.revision) {
        return { ok: false, code: 'permission_revision_conflict', message: 'Permission rules changed. Reload them and try again.' };
      }
      const known = hostToolCatalog(productToolsets, {}).some(row => row.server === server && row.tool === tool);
      if (!known) return { ok: false, code: 'permission_tool_unknown', message: 'This app has no such tool' };
      const key = toolKey(server, tool);
      const { [key]: _old, ...rest } = current.tools ?? {};
      const nextTools = nextDecision === null ? rest : { ...rest, [key]: nextDecision };
      const { tools: _tools, ...base } = current;
      const next: PermissionsFile = Object.keys(nextTools).length === 0
        ? { ...base, revision: current.revision + 1 } : { ...base, revision: current.revision + 1, tools: nextTools };
      try { await writeJsonAtomically(permissionsFile(hostStorageRoot), next); }
      catch { return { ok: false, code: 'permission_store_failed', message: 'Permission rules could not be saved' }; }
      permissions.replace(next);
      toolDecisions.replace(next.tools ?? {});
      deps.changed();
      return { ok: true, view: view() };
    }));
    pending = work.then(() => {}, () => {});
    return work;
  };
  return {
    view,
    setToolDecision: input => apply(input.server, input.tool, input.decision, input.expectedRevision),
    allowTool: (server, tool) => apply(server, tool, 'allow'),
  };
}

export async function createPermissionsDomain(context: HostContext): Promise<HostDomain<PermissionsMethods>> {
  return {
    handlers: {
      'permissions.view': () => context.permissionsController.view(),
      'permissions.setToolDecision': raw => context.permissionsController.setToolDecision(params(setTool, raw)),
    },
  };
}
