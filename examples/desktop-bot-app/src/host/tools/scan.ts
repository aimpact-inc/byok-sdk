import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { SkillIdSchema, ToolsetIdSchema } from '@byok-sdk/protocol';
import { parse as parseToml } from 'smol-toml';
import { isRecord } from '../settings/mcp-store.ts';
import { toolAddress } from './address.ts';
import type { CatalogEntryView, FoundTool, FoundToolSource } from './types.ts';

/**
 * Reads, read-only, the skills and MCP servers a person already set up in their own AIs (#2896), so Settings › Tools
 * can import them with one button. Only the user-wide places count: a project's own servers stay with that project.
 *
 * - Claude: skill folders in `<config>/skills/*` (`CLAUDE_CONFIG_DIR`, else `~/.claude`), servers in
 *   `~/.claude.json` `mcpServers` (or `<CLAUDE_CONFIG_DIR>/.claude.json`).
 * - Codex: skill folders in `<CODEX_HOME>/skills/*` (else `~/.codex`), servers in `config.toml` `[mcp_servers.*]`.
 *
 * Only keyless local servers can be bulk imported. Other entries have to match a reviewed catalog definition
 * before a separate, interactive connection can be offered. A program named without a
 * path (`npx`, `uvx`) is looked up once on the login shell's `PATH` and saved by its absolute path, as the SDK requires;
 * one that is not on this computer is `needs_program`.
 */
export interface ScanPlaces {
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Test seam: how a server's program is found; {@link programResolver} over `env` by default. */
  readonly resolveProgram?: ResolveProgram;
}

/** Skill folders and MCP servers already saved in this app, to mark what a scan found as added. */
export interface SavedTools {
  readonly connections?: readonly CatalogEntryView[];
  /** Each address a remote tool is bound to: `added`, or `remote` while its sign-in is gone. */
  readonly addresses?: ReadonlyMap<string, 'added' | 'remote'>;
  readonly skillPaths: ReadonlySet<string>;
  readonly toolsets: ReadonlyMap<string, { readonly command: string; readonly args: readonly string[] }>;
}

const MAX_SKILLS_PER_SOURCE = 64;
const MAX_SERVERS_PER_SOURCE = 64;
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;

/** A logical id from a folder or server name: lowercase letters and digits joined by single `-`. */
export function logicalId(name: string): string | undefined {
  const id = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128);
  return SkillIdSchema.safeParse(id).success && ToolsetIdSchema.safeParse(id).success ? id : undefined;
}

/**
 * The ids a found tool may be saved under, in order: its own, then `<id>-<source>` when another tool has its own. Import
 * takes the first free one; a scan counts the tool as added when any of them holds the same program.
 */
export function candidateIds(id: string | undefined, source: FoundToolSource): readonly string[] {
  return id === undefined ? [] : [id, `${id}-${source}`];
}

/** Finds a program the way a person's own AI would start it, as an absolute path the SDK takes (it refuses bare names). */
export type ResolveProgram = (command: string) => string | undefined;

/**
 * A program on the login shell's `PATH`, once, as an absolute path: `npx` → `/opt/homebrew/bin/npx`. An absolute
 * command stays as it is when it is there. On Windows only a native `.exe` or `.com` counts, because the SDK starts a
 * server without a shell and an npm `.cmd` shim needs one.
 */
export function programResolver(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): ResolveProgram {
  const runnable = (file: string): boolean => {
    try {
      if (!statSync(file).isFile()) return false;
      if (platform !== 'win32') accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const paths = platform === 'win32' ? path.win32 : path.posix;
  return (command) => {
    if (command === '' || command.startsWith('-')) return undefined;
    if (paths.isAbsolute(command)) return runnable(command) ? command : undefined;
    if (/[\\/]/.test(command)) return undefined;
    const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(dir => paths.isAbsolute(dir));
    const names = platform === 'win32'
      ? (/\.(exe|com)$/i.test(command) ? [command] : [`${command}.exe`, `${command}.com`])
      : [command];
    for (const dir of dirs) {
      for (const name of names) {
        const file = paths.join(dir, name);
        if (runnable(file)) return file;
      }
    }
    return undefined;
  };
}

async function readSmall(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return undefined;
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** The `description:` line of a SKILL.md front matter, for the import list; the registry verifies the folder on add. */
function skillDescription(text: string): string | undefined {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const line = front?.split(/\r?\n/).find(entry => /^description\s*:/.test(entry));
  const value = line?.replace(/^description\s*:\s*/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
  return value === undefined || value === '' ? undefined : value.slice(0, 300);
}

async function skillFolders(source: FoundToolSource, root: string, saved: SavedTools): Promise<FoundTool[]> {
  let names: string[];
  try {
    names = (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort()
      .slice(0, MAX_SKILLS_PER_SOURCE);
  } catch {
    return [];
  }
  const found: FoundTool[] = [];
  for (const name of names) {
    const folder = path.join(root, name);
    const text = await readSmall(path.join(folder, 'SKILL.md'));
    if (text === undefined) continue;
    const id = logicalId(name);
    const description = skillDescription(text);
    found.push({
      key: `${source}:skill:${name}`,
      kind: 'skill',
      source,
      name,
      ...(description === undefined ? {} : { description }),
      ...(id === undefined ? {} : { id }),
      status: saved.skillPaths.has(folder) ? 'added' : id === undefined ? 'unsupported' : 'importable',
      path: folder,
    });
  }
  return found;
}

function serverEntries(source: FoundToolSource, servers: unknown, saved: SavedTools, resolve: ResolveProgram): FoundTool[] {
  if (!isRecord(servers)) return [];
  return Object.keys(servers).sort().slice(0, MAX_SERVERS_PER_SOURCE).map((name): FoundTool => {
    const server = servers[name];
    const id = logicalId(name);
    const base = { key: `${source}:mcp:${name}`, kind: 'mcp' as const, source, name, ...(id === undefined ? {} : { id }) };
    if (!isRecord(server) || server.enabled === false || server.disabled === true) return { ...base, status: 'unsupported' };
    const reviewed = (target: string): FoundTool | undefined => {
      const row = saved.connections?.find(entry => entry.connection?.kind === 'key' && entry.connection.target === target);
      if (!row?.connection) return undefined;
      return { ...base, status: row.status === 'added' ? 'added' : 'needs_key', connection: { ...row.connection, key: base.key } };
    };
    if (typeof server.url === 'string' || server.type === 'http' || server.type === 'sse') {
      // Only a plain entry is offered by address: headers or other settings would be credentials or choices left behind.
      const address = typeof server.url === 'string' && (server.type === undefined || server.type === 'http' || server.type === 'streamable-http')
        && Object.keys(server).every(key => ['url', 'type', 'enabled', 'disabled'].includes(key)) ? toolAddress(server.url) : undefined;
      if (!address) return { ...base, status: 'remote' };
      return { ...base, status: saved.addresses?.get(address.href) ?? 'remote', address: address.href };
    }
    const command = server.command;
    const args = server.args ?? [];
    if (typeof command !== 'string' || command === '' || !Array.isArray(args) || !args.every(arg => typeof arg === 'string')) {
      return { ...base, status: 'unsupported' };
    }
    if ((isRecord(server.env) && Object.keys(server.env).length > 0) || server.env_vars !== undefined) {
      const names = isRecord(server.env) ? Object.keys(server.env) : server.env_vars;
      if (Array.isArray(names) && names.length === 1 && names[0] === 'BRAVE_API_KEY' && !args.length
        && (server.type === undefined || server.type === 'stdio') && !(server.env && server.env_vars)
        && Object.keys(server).every(key => ['type', 'command', 'args', 'env', 'env_vars', 'enabled', 'disabled'].includes(key))) {
        const program = resolve(command);
        if (program) {
          try {
            const entry = reviewed(realpathSync(program));
            if (entry) return entry;
          } catch { /* A removed program cannot be reviewed. */ }
        }
      }
      return { ...base, status: 'needs_key' };
    }
    const program = resolve(command);
    if (program === undefined) return { ...base, status: 'needs_program' };
    const same = candidateIds(id, source).some(candidate => {
      const mine = saved.toolsets.get(candidate);
      return mine !== undefined && mine.command === program && mine.args.length === args.length
        && mine.args.every((arg, index) => arg === args[index]);
    });
    return {
      ...base,
      status: same ? 'added' : id === undefined ? 'unsupported' : 'importable',
      server: { command: program, args: args as string[] },
    };
  });
}

async function claudeServers(places: ScanPlaces, saved: SavedTools, resolve: ResolveProgram): Promise<FoundTool[]> {
  const configDir = places.env.CLAUDE_CONFIG_DIR;
  const file = configDir ? path.join(configDir, '.claude.json') : path.join(places.home, '.claude.json');
  const text = await readSmall(file);
  if (text === undefined) return [];
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? serverEntries('claude', value.mcpServers, saved, resolve) : [];
  } catch {
    return [];
  }
}

async function codexServers(codexHome: string, saved: SavedTools, resolve: ResolveProgram): Promise<FoundTool[]> {
  const text = await readSmall(path.join(codexHome, 'config.toml'));
  if (text === undefined) return [];
  try {
    const value: unknown = parseToml(text);
    return isRecord(value) ? serverEntries('codex', value.mcp_servers, saved, resolve) : [];
  } catch {
    return [];
  }
}

export async function scanAgentTools(places: ScanPlaces, saved: SavedTools): Promise<readonly FoundTool[]> {
  const claudeDir = places.env.CLAUDE_CONFIG_DIR || path.join(places.home, '.claude');
  const codexHome = places.env.CODEX_HOME || path.join(places.home, '.codex');
  const resolve = places.resolveProgram ?? programResolver(places.env);
  const groups = await Promise.all([
    skillFolders('claude', path.join(claudeDir, 'skills'), saved),
    claudeServers(places, saved, resolve),
    skillFolders('codex', path.join(codexHome, 'skills'), saved),
    codexServers(codexHome, saved, resolve),
  ]);
  return groups.flat();
}
