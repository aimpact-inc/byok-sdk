import { promises as fsp, type Stats } from 'node:fs';
import path from 'node:path';
import { isReservedMcpServerName } from '@byok-sdk/client';
import {
  isSkillPackPathSafe, parseSkillFrontmatter,
  SKILL_PACK_ENTRY_PATH, SKILL_PACK_FILE_MAX_BYTES, SKILL_PACK_MAX_BYTES, SKILL_PACK_MAX_FILES,
} from '@byok-sdk/core';

export const PLUGIN_SCHEMA_1_1_0 = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json';
export const MCP_SCHEMA_1_1_0 = 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json';

/** Must match `GRANTABLE_MCP_SERVER_NAME` in `packages/client/src/mcp/observation.ts`. */
export const GRANTABLE_MCP_SERVER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;

const WALK_MAX_DEPTH = 8;
const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/u;
const MANIFEST_STRINGS = ['displayName', 'version', 'description', 'homepage', 'repository', 'license', 'privacyPolicyUrl', 'termsOfServiceUrl'] as const;
const MANIFEST_FIELDS = new Set<string>(['$schema', 'name', 'author', 'keywords', 'extensions', ...MANIFEST_STRINGS]);
const AUTHOR_FIELDS = new Set<string>(['name', 'email', 'url']);
const STREAMABLE_HTTP_FIELDS = new Set<string>(['type', 'url', 'headers', 'extensions']);
const TEXT_EXTENSIONS = new Set<string>(['.md', '.txt', '.csv', '.json']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

export type PluginProblemComponent = 'manifest' | 'skills' | 'mcp';
export type PluginProblemCode =
  | 'path_escape' | 'unreadable' | 'wrong_file_kind' | 'size_limit_exceeded' | 'invalid_json' | 'invalid_schema'
  | 'unsupported_schema_version' | 'unknown_field' | 'invalid_name' | 'skill_invalid_frontmatter'
  | 'skill_executable_forbidden' | 'skill_unsafe_path' | 'mcp_unsupported_transport' | 'mcp_invalid_server_name'
  | 'mcp_invalid_url' | 'mcp_invalid_header';

export interface PluginProblem { readonly component: PluginProblemComponent; readonly id: string | null; readonly code: PluginProblemCode; readonly message: string; }
export type PluginAuthor = Readonly<Partial<Record<'name' | 'email' | 'url', string>>>;
export type PluginManifest = Readonly<
  { $schema: typeof PLUGIN_SCHEMA_1_1_0; name: string; author?: PluginAuthor; keywords?: readonly string[] }
  & Partial<Record<(typeof MANIFEST_STRINGS)[number], string>>
>;
export interface PluginSkillFile { readonly path: string; readonly content: string; }
export interface PluginSkill { readonly id: string; readonly name: string; readonly description: string; readonly license?: string; readonly files: readonly PluginSkillFile[]; }
export interface PluginMcpServer { readonly name: string; readonly transport: 'streamable-http'; readonly url: string; readonly headers: Readonly<Record<string, string>>; }
export interface PluginPackage {
  readonly root: string;
  readonly manifest: PluginManifest;
  readonly skills: readonly PluginSkill[];
  readonly mcpServers: readonly PluginMcpServer[];
  readonly problems: readonly PluginProblem[];
}
export type PluginPackageReadResult =
  | { readonly ok: true; readonly plugin: PluginPackage }
  | { readonly ok: false; readonly problems: readonly PluginProblem[] };

class PluginReadError extends Error {
  constructor(readonly code: PluginProblemCode, message: string, readonly id: string | null = null) { super(message); }
}

function fail(code: PluginProblemCode, message: string, id: string | null = null): never {
  throw new PluginReadError(code, message, id);
}
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isExtensions = (v: unknown): boolean => isRecord(v) && Object.values(v).every(isRecord);
const fsCode = (e: unknown): string => typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : 'EIO';
const withinRoot = (root: string, candidate: string): boolean => candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const hasShebang = (bytes: Uint8Array): boolean => {
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  return bytes[start] === 0x23 && bytes[start + 1] === 0x21;
};

function recordError(problems: PluginProblem[], component: PluginProblemComponent, id: string | null, error: unknown): void {
  if (error instanceof PluginReadError) problems.push({ component, id: error.id ?? id, code: error.code, message: error.message });
  else throw error;
}

async function inspectPath(realRoot: string, target: string, label: string): Promise<{ readonly realPath: string; readonly stats: Stats } | undefined> {
  try { await fsp.lstat(target); } catch (e) {
    const code = fsCode(e);
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    fail('unreadable', `${label} cannot be accessed (${code})`);
  }
  try {
    const realPath = await fsp.realpath(target);
    if (!withinRoot(realRoot, realPath)) fail('path_escape', `${label} resolves outside the plugin root`);
    return { realPath, stats: await fsp.stat(realPath) };
  } catch (e) {
    if (e instanceof PluginReadError) throw e;
    fail('unreadable', `${label} cannot be resolved (${fsCode(e)})`);
  }
}

async function readBoundedFile(realPath: string, stats: Stats, label: string, maxBytes: number, forbidExec = false): Promise<Uint8Array> {
  if (!stats.isFile()) fail('wrong_file_kind', `${label} must be a regular file`);
  if (forbidExec && (stats.mode & 0o111) !== 0) fail('skill_executable_forbidden', `${label} is marked executable`);
  if (stats.size > maxBytes) fail('size_limit_exceeded', `${label} exceeds ${maxBytes} bytes`);
  try { return await fsp.readFile(realPath); } catch (e) { fail('unreadable', `${label} cannot be read (${fsCode(e)})`); }
}

async function readJsonFile(realRoot: string, fileName: string): Promise<unknown> {
  const loc = await inspectPath(realRoot, path.join(realRoot, fileName), fileName);
  if (loc === undefined) return undefined;
  const bytes = await readBoundedFile(loc.realPath, loc.stats, fileName, SKILL_PACK_FILE_MAX_BYTES);
  try { return JSON.parse(utf8.decode(bytes)); } catch { fail('invalid_json', `${fileName} is not valid UTF-8 JSON`); }
}

function parseManifest(raw: unknown, warnings: PluginProblem[]): PluginManifest {
  if (!isRecord(raw)) fail('invalid_schema', 'plugin.json must be a JSON object');
  if (typeof raw.$schema !== 'string') fail('invalid_schema', 'plugin.json "$schema" must be a string', '$schema');
  if (raw.$schema !== PLUGIN_SCHEMA_1_1_0) fail('unsupported_schema_version', `unsupported $schema ${JSON.stringify(raw.$schema)}`, '$schema');

  for (const key of Object.keys(raw).sort(byCodeUnit)) {
    if (!MANIFEST_FIELDS.has(key)) warnings.push({ component: 'manifest', id: key, code: 'unknown_field', message: `unknown top-level manifest field "${key}" was ignored` });
  }
  if (typeof raw.name !== 'string' || !PLUGIN_NAME.test(raw.name) || raw.name.includes('--') || raw.name.includes('..')) {
    fail('invalid_name', `invalid plugin name ${JSON.stringify(raw.name)}`, 'name');
  }
  const manifest: Record<string, unknown> = { $schema: PLUGIN_SCHEMA_1_1_0, name: raw.name };
  for (const field of MANIFEST_STRINGS) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] !== 'string') fail('invalid_schema', `plugin.json "${field}" must be a string`, field);
    manifest[field] = raw[field];
  }
  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords) || !raw.keywords.every((item): item is string => typeof item === 'string')) {
      fail('invalid_schema', 'plugin.json "keywords" must be an array of strings', 'keywords');
    }
    manifest.keywords = [...raw.keywords];
  }
  if (raw.author !== undefined) {
    if (!isRecord(raw.author) || Object.entries(raw.author).some(([k, v]) => !AUTHOR_FIELDS.has(k) || typeof v !== 'string')) {
      fail('invalid_schema', 'plugin.json "author" must only have string name, email, or url fields', 'author');
    }
    manifest.author = { ...(raw.author as PluginAuthor) };
  }
  if (raw.extensions !== undefined && !isExtensions(raw.extensions)) {
    fail('invalid_schema', 'plugin.json "extensions" must be an object whose values are objects', 'extensions');
  }
  return manifest as unknown as PluginManifest;
}

async function readOneSkill(realRoot: string, skillId: string, skillDirReal: string): Promise<PluginSkill | undefined> {
  const files: PluginSkillFile[] = [];
  let totalBytes = 0;

  const walk = async (dirReal: string, prefix: string, depth: number): Promise<boolean> => {
    const entries = await fsp.readdir(dirReal, { withFileTypes: true }).catch(e =>
      fail('unreadable', `skills/${skillId}${prefix ? `/${prefix}` : ''} cannot be read (${fsCode(e)})`),
    );
    // Check exact casing from readdir so case-insensitive filesystems (macOS APFS) do not treat `skill.md` as `SKILL.md`.
    if (prefix === '' && !entries.some(entry => entry.name === SKILL_PACK_ENTRY_PATH)) return false;
    entries.sort((a, b) => byCodeUnit(a.name, b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const label = `skills/${skillId}/${rel}`;
      if (!isSkillPackPathSafe(rel)) fail('skill_unsafe_path', `${label} is not a safe Skill path`);
      const loc = await inspectPath(realRoot, path.join(dirReal, entry.name), label);
      if (loc === undefined) fail('unreadable', `${label} disappeared while reading`);

      if (loc.stats.isDirectory()) {
        if (rel === SKILL_PACK_ENTRY_PATH) fail('wrong_file_kind', `${label} must be a regular file`);
        if (depth >= WALK_MAX_DEPTH) fail('skill_unsafe_path', `${label} exceeds nesting depth ${WALK_MAX_DEPTH}`);
        await walk(loc.realPath, rel, depth + 1);
      } else if (loc.stats.isFile()) {
        if (!TEXT_EXTENSIONS.has(path.posix.extname(entry.name))) fail('skill_executable_forbidden', `${label} is not a .md, .txt, .csv or .json file`);
        if (files.length + 1 > SKILL_PACK_MAX_FILES) fail('size_limit_exceeded', `skills/${skillId} exceeds ${SKILL_PACK_MAX_FILES} files`);
        const bytes = await readBoundedFile(loc.realPath, loc.stats, label, SKILL_PACK_FILE_MAX_BYTES, true);
        totalBytes += bytes.byteLength;
        if (totalBytes > SKILL_PACK_MAX_BYTES) fail('size_limit_exceeded', `skills/${skillId} exceeds ${SKILL_PACK_MAX_BYTES} bytes`);
        if (hasShebang(bytes)) fail('skill_executable_forbidden', `${label} starts with #!`);
        try { files.push({ path: rel, content: utf8.decode(bytes) }); } catch { fail('unreadable', `${label} is not valid UTF-8 text`); }
      } else fail('wrong_file_kind', `${label} is not a regular file or directory`);
    }
    return true;
  };

  if (!(await walk(skillDirReal, '', 1))) return undefined;
  const entryFile = files.find(file => file.path === SKILL_PACK_ENTRY_PATH)!;
  let frontmatter;
  try { frontmatter = parseSkillFrontmatter(entryFile.content); }
  catch (e) { fail('skill_invalid_frontmatter', e instanceof Error ? e.message : String(e)); }
  if (frontmatter.name !== skillId) {
    fail('skill_invalid_frontmatter', `${SKILL_PACK_ENTRY_PATH} declares name ${JSON.stringify(frontmatter.name)} in folder ${JSON.stringify(skillId)}`);
  }
  files.sort((a, b) => byCodeUnit(a.path, b.path));
  return { id: skillId, name: frontmatter.name, description: frontmatter.description, ...(frontmatter.license === undefined ? {} : { license: frontmatter.license }), files };
}

async function readSkills(realRoot: string, problems: PluginProblem[]): Promise<readonly PluginSkill[]> {
  let dirReal: string;
  let entries;
  try {
    const dir = await inspectPath(realRoot, path.join(realRoot, 'skills'), 'skills');
    if (dir === undefined) return [];
    if (!dir.stats.isDirectory()) fail('wrong_file_kind', 'skills must be a directory');
    dirReal = dir.realPath;
    entries = await fsp.readdir(dirReal, { withFileTypes: true }).catch(e => fail('unreadable', `skills cannot be read (${fsCode(e)})`));
  } catch (e) { recordError(problems, 'skills', null, e); return []; }
  entries.sort((a, b) => byCodeUnit(a.name, b.name));

  const skills: PluginSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    try {
      const child = await inspectPath(realRoot, path.join(dirReal, entry.name), `skills/${entry.name}`);
      if (child === undefined || !child.stats.isDirectory()) continue;
      const skill = await readOneSkill(realRoot, entry.name, child.realPath);
      if (skill !== undefined) skills.push(skill);
    } catch (e) { recordError(problems, 'skills', entry.name, e); }
  }
  return skills;
}

function validateRemoteUrl(rawUrl: string): string {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { fail('mcp_invalid_url', 'URL is invalid'); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !/^https?:\/\//iu.test(rawUrl)) {
    fail('mcp_invalid_url', 'URL must be an absolute http:// or https:// URL');
  }
  if (parsed.username !== '' || parsed.password !== '') fail('mcp_invalid_url', 'URL must not contain user info');
  if (rawUrl.includes('#')) fail('mcp_invalid_url', 'URL must not contain a fragment');
  const authority = rawUrl.slice(rawUrl.indexOf('://') + 3).split(/[/?#]/u, 1)[0] ?? '';
  // Reject empty host labels (e.g. `localhost.`, `127.0.0.1.`), which WHATWG `new URL` strips on IPv4 literals.
  if (!authority.startsWith('[') && (authority.split(':', 1)[0] ?? '').split('.').includes('')) {
    fail('mcp_invalid_url', 'URL host must not contain an empty label such as a trailing dot');
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127(?:\.\d+){3}$/u.test(parsed.hostname);
  if (parsed.protocol === 'http:' && !loopback) fail('mcp_invalid_url', 'HTTP is only allowed for localhost or a loopback IP literal');
  return parsed.href;
}

function validateHeaders(raw: unknown): Readonly<Record<string, string>> {
  if (!isRecord(raw)) fail('mcp_invalid_header', 'server "headers" must be an object of strings');
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'string') fail('mcp_invalid_header', `header ${JSON.stringify(name)} value must be a string`);
    try { new Headers([[name, value]]); } catch { fail('mcp_invalid_header', `invalid HTTP header ${JSON.stringify(name)}`); }
    const lower = name.toLowerCase();
    if (seen.has(lower)) fail('mcp_invalid_header', `duplicate HTTP header ${JSON.stringify(name)}`);
    seen.add(lower);
    entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

function parseMcpServer(name: string, entry: unknown): PluginMcpServer {
  if (!isRecord(entry)) fail('invalid_schema', 'server entry must be an object');
  if (entry.type === 'stdio' || entry.type === 'sse') fail('mcp_unsupported_transport', `transport "${entry.type}" is not supported`);
  if (entry.type !== 'streamable-http') fail('invalid_schema', 'server "type" must be "streamable-http", "stdio", or "sse"');
  if (isReservedMcpServerName(name)) fail('mcp_invalid_server_name', `${JSON.stringify(name)} is a reserved SDK MCP server name`);
  if (!GRANTABLE_MCP_SERVER_NAME.test(name)) fail('mcp_invalid_server_name', `${JSON.stringify(name)} is not a grantable MCP server name`);
  const extra = Object.keys(entry).filter(key => !STREAMABLE_HTTP_FIELDS.has(key));
  if (extra.length > 0) fail('invalid_schema', `unknown server field(s): ${extra.join(', ')}`);
  if (entry.extensions !== undefined && !isExtensions(entry.extensions)) fail('invalid_schema', 'server "extensions" must be an object whose values are objects');
  if (typeof entry.url !== 'string') fail('mcp_invalid_url', 'server "url" must be a string');
  return { name, transport: 'streamable-http', url: validateRemoteUrl(entry.url), headers: entry.headers === undefined ? {} : validateHeaders(entry.headers) };
}

async function readMcpServers(realRoot: string, problems: PluginProblem[]): Promise<readonly PluginMcpServer[]> {
  let rawServers: Record<string, unknown>;
  try {
    const raw = await readJsonFile(realRoot, 'mcp.json');
    if (raw === undefined) return [];
    if (!isRecord(raw) || typeof raw.$schema !== 'string') fail('invalid_schema', 'mcp.json must be an object with a string "$schema"');
    if (raw.$schema !== MCP_SCHEMA_1_1_0) fail('unsupported_schema_version', `unsupported or mismatched mcp.json $schema ${JSON.stringify(raw.$schema)}`);
    const extraTop = Object.keys(raw).filter(key => key !== '$schema' && key !== 'mcpServers');
    if (extraTop.length > 0) fail('invalid_schema', `unknown top-level field(s) in mcp.json: ${extraTop.join(', ')}`);
    if (!isRecord(raw.mcpServers)) fail('invalid_schema', 'mcp.json "mcpServers" must be an object');
    rawServers = raw.mcpServers;
  } catch (e) { recordError(problems, 'mcp', null, e); return []; }

  const servers: PluginMcpServer[] = [];
  for (const [name, entry] of Object.entries(rawServers).sort(([a], [b]) => byCodeUnit(a, b))) {
    try { servers.push(parseMcpServer(name, entry)); }
    catch (e) { recordError(problems, 'mcp', name, e); }
  }
  return servers;
}

/** Reads one Agent Plugins 1.1.0 directory into plain data, isolating non-fatal component failures. */
export async function readPluginPackage(root: string): Promise<PluginPackageReadResult> {
  const problems: PluginProblem[] = [];
  let realRoot: string;
  let manifest: PluginManifest;
  try {
    realRoot = await fsp.realpath(root);
    if (!(await fsp.stat(realRoot)).isDirectory()) fail('wrong_file_kind', 'plugin root must be a directory');
    const manifestRaw = await readJsonFile(realRoot, 'plugin.json');
    if (manifestRaw === undefined) fail('unreadable', 'plugin.json is missing');
    manifest = parseManifest(manifestRaw, problems);
  } catch (e) {
    const err = e instanceof PluginReadError ? e : new PluginReadError('unreadable', `plugin root cannot be opened (${fsCode(e)})`);
    return { ok: false, problems: [{ component: 'manifest', id: err.id, code: err.code, message: err.message }] };
  }
  const skills = await readSkills(realRoot, problems);
  return { ok: true, plugin: { root: realRoot, manifest, skills, mcpServers: await readMcpServers(realRoot, problems), problems } };
}
