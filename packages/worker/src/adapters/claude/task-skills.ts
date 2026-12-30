import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import type { ProjectedSkill } from '@byok-sdk/runtime';

const SKILL_ID_MAX_LENGTH = 128;
const SKILL_ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const PLUGIN_MANIFEST = JSON.stringify({
  name: 'byok-skills',
  version: '1.0.0',
  description: 'BYOK task-scoped Host skills',
});

function authorityFailure(reason: string, cause?: unknown): RuntimeExecutionFailure {
  return new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason }, cause === undefined ? undefined : { cause });
}

async function copyVerifiedSkillDirectory(sourceDir: string, targetDir: string): Promise<boolean> {
  await fs.mkdir(targetDir, { mode: DIR_MODE });
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  let sawEntrySkill = false;
  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    const stat = await fs.lstat(sourcePath);
    if (stat.isSymbolicLink()) {
      throw authorityFailure('Claude skill directory must not contain symbolic links');
    }
    if (stat.isDirectory()) {
      await copyVerifiedSkillDirectory(sourcePath, targetPath);
      continue;
    }
    if (!stat.isFile()) {
      throw authorityFailure('Claude skill directory contains a non-regular entry');
    }
    const bytes = await fs.readFile(sourcePath);
    await fs.writeFile(targetPath, bytes, { mode: FILE_MODE });
    if (entry.name === 'SKILL.md') sawEntrySkill = true;
  }
  return sawEntrySkill;
}

/**
 * Materializes verified task-scoped Host skills into a session-local Claude
 * `--plugin-dir` directory inside `sdkDir`, isolated from `mcp-config.json` and
 * `claude-settings.json` and without symbolic links so Windows needs no special
 * privilege. Every source directory must already resolve canonically inside the
 * execution's `sdkDir`.
 */
export async function stageClaudeTaskSkills(
  sdkDir: string,
  skills: readonly ProjectedSkill[] | undefined,
): Promise<string | undefined> {
  if (skills === undefined || skills.length === 0) return undefined;
  const canonicalSdkDir = await fs.realpath(sdkDir).catch((cause: unknown) => {
    throw authorityFailure('Claude execution scratch path is unavailable', cause);
  });
  const pluginDir = path.join(canonicalSdkDir, 'claude-skills');
  const pluginManifestDir = path.join(pluginDir, '.claude-plugin');
  const pluginSkillsRoot = path.join(pluginDir, 'skills');
  await fs.mkdir(pluginManifestDir, { recursive: true, mode: DIR_MODE });
  await fs.mkdir(pluginSkillsRoot, { recursive: true, mode: DIR_MODE });
  await fs.writeFile(path.join(pluginManifestDir, 'plugin.json'), PLUGIN_MANIFEST, { mode: FILE_MODE });

  for (const [index, skill] of skills.entries()) {
    if (typeof skill.id !== 'string' || skill.id.length === 0 || skill.id.length > SKILL_ID_MAX_LENGTH || !SKILL_ID_PATTERN.test(skill.id)) {
      throw authorityFailure('Claude skill id is invalid');
    }
    if (typeof skill.dir !== 'string' || !path.isAbsolute(skill.dir) || path.normalize(skill.dir) !== skill.dir) {
      throw authorityFailure('Claude skill path must be inside execution scratch');
    }
    const relative = path.relative(canonicalSdkDir, skill.dir);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw authorityFailure('Claude skill path must be inside execution scratch');
    }
    const canonical = await fs.realpath(skill.dir).catch((cause: unknown) => {
      throw authorityFailure('Claude skill path is missing or unreadable', cause);
    });
    if (canonical !== skill.dir) {
      throw authorityFailure('Claude skill path must be canonical inside execution scratch');
    }
    await fs.access(canonical, fsConstants.R_OK).catch((cause: unknown) => {
      throw authorityFailure('Claude skill path is missing or unreadable', cause);
    });
    const stat = await fs.lstat(canonical);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw authorityFailure('Claude skill path is missing or unreadable');
    }
    const targetSkillDir = path.join(pluginSkillsRoot, `${index}-${skill.id}`);
    const sawEntry = await copyVerifiedSkillDirectory(canonical, targetSkillDir);
    if (!sawEntry) {
      throw authorityFailure('Claude skill path is missing SKILL.md');
    }
  }
  return pluginDir;
}
