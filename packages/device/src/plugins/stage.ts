import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { GRANTABLE_MCP_SERVER_NAME, isReservedMcpServerName } from '@byok-sdk/runtime';
import {
  CONFIGURED_SKILLS_MAX_ITEMS,
  CONFIGURED_TOOLSETS_MAX_ITEMS,
  SkillIdSchema,
  ToolsetIdSchema,
} from '@byok-sdk/wire';
import { copySkillFolder, PluginCopyError, type CopiedFileDigest } from './copy.ts';
import { readPluginPackage, type PluginMcpServer, type PluginPackage, type PluginProblemComponent } from './reader.ts';

export interface PluginInstallProblem {
  readonly component: PluginProblemComponent;
  readonly id: string | null;
  readonly code: string;
  readonly message: string;
}

export interface StagePluginOptions {
  /** Product-reserved MCP server names that plugins may not claim (mirrors Rust `Plugins::reserve_toolset`). */
  readonly reservedServerNames?: ReadonlySet<string>;
}

const isValidServerId = (name: string, reservedServerNames?: ReadonlySet<string>): boolean =>
  !reservedServerNames?.has(name) && ToolsetIdSchema.safeParse(name).success && GRANTABLE_MCP_SERVER_NAME.test(name) && !isReservedMcpServerName(name);
export const pluginIssue = (component: PluginProblemComponent, id: string | null, code: string, message: string): PluginInstallProblem =>
  ({ component, id, code, message });
export const serverIssue = (name: string, code: string): PluginInstallProblem => pluginIssue(
  'mcp', name, code,
  `Server ${JSON.stringify(name)} ${code === 'mcp_unsupported_headers' ? 'declares static HTTP headers, which are not supported yet' : `could not be prepared (${code})`}`,
);

export type StagePluginResult =
  | { readonly ok: true; readonly plugin: PluginPackage; readonly copyDir: string; readonly copiedSkills: readonly { readonly id: string; readonly path: string }[]; readonly servers: readonly PluginMcpServer[]; readonly problems: PluginInstallProblem[]; readonly digest: string }
  | { readonly ok: false; readonly problems: readonly PluginInstallProblem[] };

/**
 * Reads one plugin folder, copies its valid Skills into `createCopyDir(name)`, and hashes what an install would use: the
 * bytes that were copied, never the source. `servers` are those that can be installed. Used by the check and the install.
 */
export async function stagePluginPackage(
  folderPath: string,
  createCopyDir: (pluginName: string) => string | Promise<string>,
  options?: StagePluginOptions,
): Promise<StagePluginResult> {
  const sourceRead = await readPluginPackage(folderPath);
  if (!sourceRead.ok) return { ok: false, problems: sourceRead.problems };
  const pkg = sourceRead.plugin;
  const problems: PluginInstallProblem[] = [...pkg.problems];
  const copyDir = await createCopyDir(pkg.manifest.name);
  await fsp.mkdir(copyDir, { recursive: true, mode: 0o700 });
  const copiedSkills: { readonly id: string; readonly path: string }[] = [];
  const skillDigests: { readonly id: string; readonly files: readonly (readonly [string, string])[] }[] = [];
  for (const skill of pkg.skills) {
    if (!SkillIdSchema.safeParse(skill.id).success) {
      problems.push(pluginIssue('skills', skill.id, 'invalid_skill_id', `Skill ${JSON.stringify(skill.id)} does not match the Skill id rules`));
      continue;
    }
    if (copiedSkills.length >= CONFIGURED_SKILLS_MAX_ITEMS) {
      problems.push(pluginIssue('skills', skill.id, 'skill_library_full', `The Skills library already holds ${CONFIGURED_SKILLS_MAX_ITEMS} skills`));
      continue;
    }
    const files: CopiedFileDigest[] = [];
    try {
      copiedSkills.push({ id: skill.id, path: await copySkillFolder(pkg.root, skill.dir, path.join(copyDir, skill.id), files) });
      skillDigests.push({ id: skill.id, files: files.map(f => [f.path, f.sha256] as const) });
    } catch (error) {
      if (error instanceof PluginCopyError) { problems.push(pluginIssue('skills', skill.id, error.code, error.message)); continue; }
      await fsp.rm(copyDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  const servers: PluginMcpServer[] = [];
  for (const server of pkg.mcpServers) {
    const code = Object.keys(server.headers).length > 0 ? 'mcp_unsupported_headers'
      : !isValidServerId(server.name, options?.reservedServerNames) ? 'name_invalid'
        : servers.length >= CONFIGURED_TOOLSETS_MAX_ITEMS ? 'mcp_toolset_limit_exceeded' : undefined;
    if (code === undefined) servers.push(server);
    else problems.push(serverIssue(server.name, code));
  }
  const { name, displayName, version, description } = pkg.manifest;
  const canonical = JSON.stringify({
    manifest: { name, displayName: displayName ?? null, version: version ?? null, description: description ?? null },
    servers: servers.map(s => ({ name: s.name, url: s.url })),
    skills: skillDigests,
  });
  return { ok: true, plugin: pkg, copyDir, copiedSkills, servers, problems, digest: `sha256:${createHash('sha256').update(canonical).digest('hex')}` };
}
