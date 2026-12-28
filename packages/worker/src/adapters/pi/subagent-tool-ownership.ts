// Kept apart from subagents.ts so the Pi runtime host and adapter import only
// this, not the pi-subagents loader and its package-manifest reads.
import path from 'node:path';
import type { Extension, SettingsManager } from '@earendil-works/pi-coding-agent';

/** Prefix for a fail-closed Pi startup error when another extension collides with BYOK's subagents tools (#2990). */
export const PI_SUBAGENTS_TOOL_CONFLICT_PREFIX = 'pi_subagents_tool_conflict:';

function isPiSubagentsNpmSource(source: string): boolean {
  if (!source.startsWith('npm:')) return false;
  const spec = source.slice('npm:'.length).trim();
  const versionAt = spec.indexOf('@', 1);
  return (versionAt < 0 ? spec : spec.slice(0, versionAt)) === 'pi-subagents';
}

/**
 * Keep BYOK as the single owner of pi-subagents tools when user or project Pi
 * settings also install the npm pi-subagents package (#2990). Applies Pi's
 * package filter (`extensions: []`) on in-memory settings reads only, without
 * modifying settings.json on disk or affecting any other user package or
 * extension.
 */
export function disableUserPiSubagentsPackageExtensions(
  settingsManager: Pick<SettingsManager, 'getGlobalSettings' | 'getProjectSettings'>,
): void {
  type PiSettings = ReturnType<SettingsManager['getGlobalSettings']>;
  const mask = (settings: PiSettings): PiSettings => settings.packages === undefined ? settings : {
    ...settings,
    packages: settings.packages.map((entry) => {
      const source = typeof entry === 'string' ? entry : entry.source;
      if (!isPiSubagentsNpmSource(source)) return entry;
      return typeof entry === 'string' ? { source: entry, extensions: [] } : { ...entry, extensions: [] };
    }),
  };
  const getGlobalSettings = settingsManager.getGlobalSettings.bind(settingsManager);
  const getProjectSettings = settingsManager.getProjectSettings.bind(settingsManager);
  settingsManager.getGlobalSettings = () => mask(getGlobalSettings());
  settingsManager.getProjectSettings = () => mask(getProjectSettings());
}

/**
 * Fail-closed diagnostic when another loaded extension registers a tool owned
 * by BYOK's subagents extension (#2990). Returns one single-line error carrying
 * {@link PI_SUBAGENTS_TOOL_CONFLICT_PREFIX}, the conflicting tool names, the
 * conflicting package/path, and resolution guidance, or undefined when BYOK is
 * the sole owner.
 */
export function formatPiSubagentsToolConflict(
  extensions: readonly Extension[],
  ownedSubagentsPath: string,
): string | undefined {
  const resolvedOwned = ownedSubagentsPath.startsWith('<') ? undefined : path.resolve(ownedSubagentsPath);
  const owned = extensions.find((extension) =>
    extension.path === ownedSubagentsPath || (resolvedOwned !== undefined && extension.resolvedPath === resolvedOwned),
  );
  if (owned === undefined) return undefined;
  const conflicts: { path: string; sourceInfo: Extension['sourceInfo']; tools: string[] }[] = [];
  for (const extension of extensions) {
    if (extension.path === owned.path) continue;
    const tools = [...extension.tools.keys()].filter((name) => owned.tools.has(name));
    if (tools.length > 0) conflicts.push({ path: extension.path, sourceInfo: extension.sourceInfo, tools });
  }
  if (conflicts.length === 0) return undefined;
  const details = conflicts.map(({ path: extPath, sourceInfo, tools }) => {
    const label = sourceInfo.origin === 'package' && sourceInfo.source
      ? `${sourceInfo.source} (${extPath})`
      : extPath;
    const fix = sourceInfo.origin === 'package' && sourceInfo.source
      ? `run \`pi remove ${sourceInfo.source}${sourceInfo.scope === 'project' ? ' --local' : ''}\` or disable its extensions in Pi settings.json`
      : `remove or disable ${extPath} in your Pi extensions/settings`;
    return `${label} registers tool(s) ${tools.join(', ')} — ${fix}`;
  });
  return `${PI_SUBAGENTS_TOOL_CONFLICT_PREFIX} BYOK owns subagent tools to enforce authorization and file-scope rules, but ${details.join('; ')}`;
}
