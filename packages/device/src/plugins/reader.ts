import { promises as fsp, type Stats } from 'node:fs';
import path from 'node:path';
import { GRANTABLE_MCP_SERVER_NAME, isReservedMcpServerName } from '@byok-sdk/runtime';
import {
  SKILL_PACK_ENTRY_PATH,
  SKILL_PACK_FILE_MAX_BYTES,
  parseLocalSkillEntry,
} from '../local-skill.js';
import { withinRoot } from './copy.ts';

export const PLUGIN_SCHEMA_1_1_0 = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json';
export const MCP_SCHEMA_1_1_0 = 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json';

const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/u;
const WINDOWS_RESERVED_DEVICES = new Set<string>([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);
const MANIFEST_STRINGS = ['displayName', 'version', 'description', 'homepage', 'repository', 'license', 'privacyPolicyUrl', 'termsOfServiceUrl'] as const;
const MANIFEST_FIELDS = new Set<string>(['$schema', 'name', 'author', 'keywords', 'extensions', ...MANIFEST_STRINGS]);
const VENDOR_META_FIELDS = new Set<string>([
  'skills', 'mcpServers', 'hooks', 'commands', 'agents', 'rules', 'outputStyles', 'lspServers', 'apps', 'logo', 'interface', 'category', 'userConfig',
]);
const AUTHOR_FIELDS = new Set<string>(['name', 'email', 'url']);
const STREAMABLE_HTTP_FIELDS = new Set<string>(['type', 'url', 'headers', 'extensions']);
const MANIFEST_CANDIDATES = [
  ['root', 'plugin.json'],
  ['claude', '.claude-plugin/plugin.json'],
  ['codex', '.codex-plugin/plugin.json'],
  ['cursor', '.cursor-plugin/plugin.json'],
] as const;
type ManifestLayout = (typeof MANIFEST_CANDIDATES)[number][0];
type VendorMcpSpec =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'inline'; readonly servers: Record<string, unknown> }
  | { readonly kind: 'invalid' };
const utf8 = new TextDecoder('utf-8', { fatal: true });

export type PluginProblemComponent = 'manifest' | 'skills' | 'mcp';
export type PluginProblemCode =
  | 'path_escape' | 'unreadable' | 'wrong_file_kind' | 'size_limit_exceeded' | 'invalid_json' | 'invalid_schema'
  | 'unsupported_schema_version' | 'unknown_field' | 'hooks_unsupported' | 'invalid_name' | 'skill_invalid_frontmatter'
  | 'mcp_unsupported_transport' | 'mcp_invalid_server_name'
  | 'mcp_invalid_url' | 'mcp_invalid_header';

export interface PluginProblem { readonly component: PluginProblemComponent; readonly id: string | null; readonly code: PluginProblemCode; readonly message: string; }
export type PluginAuthor = Readonly<Partial<Record<'name' | 'email' | 'url', string>>>;
export type PluginManifest = Readonly<
  { $schema?: typeof PLUGIN_SCHEMA_1_1_0; name: string; author?: PluginAuthor; keywords?: readonly string[] }
  & Partial<Record<(typeof MANIFEST_STRINGS)[number], string>>
>;
export interface PluginSkill { readonly id: string; readonly name: string; readonly description: string; readonly license?: string; /** Real path of the Skill folder. */ readonly dir: string; }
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

/** True when the dot-delimited stem of `name` is a Windows reserved device name (case-insensitive). */
export function isWindowsReservedDeviceName(name: string): boolean {
  const stem = name.split('.', 1)[0] ?? name;
  return WINDOWS_RESERVED_DEVICES.has(stem.toLowerCase());
}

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

async function readBoundedFile(realPath: string, stats: Stats, label: string, maxBytes: number): Promise<Uint8Array> {
  if (!stats.isFile()) fail('wrong_file_kind', `${label} must be a regular file`);
  if (stats.size > maxBytes) fail('size_limit_exceeded', `${label} exceeds ${maxBytes} bytes`);
  try { return await fsp.readFile(realPath); } catch (e) { fail('unreadable', `${label} cannot be read (${fsCode(e)})`); }
}

async function readJsonFile(realRoot: string, fileName: string): Promise<unknown> {
  const loc = await inspectPath(realRoot, path.join(realRoot, fileName), fileName);
  if (loc === undefined) return undefined;
  const bytes = await readBoundedFile(loc.realPath, loc.stats, fileName, SKILL_PACK_FILE_MAX_BYTES);
  try { return JSON.parse(utf8.decode(bytes)); } catch { fail('invalid_json', `${fileName} is not valid UTF-8 JSON`); }
}

function normalizeVendorRelPath(field: string, raw: string): string {
  if (raw.length === 0 || raw.includes('\0') || raw.includes('\\') || raw.includes(':') || raw.startsWith('/') || /[\u0000-\u001f\u007f]/u.test(raw)) {
    fail('path_escape', `invalid relative path in "${field}"`, field);
  }
  const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const parts = trimmed.split('/');
  while (parts[0] === '.') parts.shift();
  if (parts.length === 0 || parts.some(seg => seg.length === 0 || seg === '.' || seg === '..' || isWindowsReservedDeviceName(seg))) {
    fail('path_escape', `unsafe relative path in "${field}"`, field);
  }
  return parts.join('/');
}

function parseManifest(
  raw: unknown,
  layout: ManifestLayout,
  warnings: PluginProblem[],
): { readonly manifest: PluginManifest; readonly skillPaths?: readonly string[]; readonly mcpSpec?: VendorMcpSpec } {
  if (!isRecord(raw)) fail('invalid_schema', 'plugin.json must be a JSON object');
  if (raw.$schema !== undefined) {
    if (typeof raw.$schema !== 'string') fail('invalid_schema', 'plugin.json "$schema" must be a string', '$schema');
    if (raw.$schema !== PLUGIN_SCHEMA_1_1_0) fail('unsupported_schema_version', `unsupported $schema ${JSON.stringify(raw.$schema)}`, '$schema');
  }
  const isVendor = layout !== 'root';
  if (isVendor && ('byok' in raw || 'permissions' in raw)) {
    fail('invalid_schema', 'vendor plugin manifest must not contain "byok" or "permissions"');
  }

  for (const key of Object.keys(raw).sort(byCodeUnit)) {
    if (!MANIFEST_FIELDS.has(key) && !(isVendor && VENDOR_META_FIELDS.has(key))) {
      warnings.push({ component: 'manifest', id: key, code: 'unknown_field', message: `unknown top-level manifest field "${key}" was ignored` });
    }
  }
  if (isVendor && raw.hooks !== undefined && raw.hooks !== null) {
    warnings.push({ component: 'manifest', id: 'hooks', code: 'hooks_unsupported', message: 'manifest "hooks" are not supported and will not be loaded' });
  }
  if (
    typeof raw.name !== 'string'
    || !PLUGIN_NAME.test(raw.name)
    || raw.name.includes('--')
    || raw.name.includes('..')
    || isWindowsReservedDeviceName(raw.name)
  ) {
    fail('invalid_name', `invalid plugin name ${JSON.stringify(raw.name)}`, 'name');
  }
  const manifest: Record<string, unknown> = raw.$schema === undefined ? { name: raw.name } : { $schema: PLUGIN_SCHEMA_1_1_0, name: raw.name };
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

  let skillPaths: string[] | undefined;
  let mcpSpec: VendorMcpSpec | undefined;
  if (isVendor) {
    if (raw.skills !== undefined && raw.skills !== null) {
      if (typeof raw.skills === 'string') skillPaths = [normalizeVendorRelPath('skills', raw.skills)];
      else if (Array.isArray(raw.skills) && raw.skills.every((item): item is string => typeof item === 'string')) {
        skillPaths = raw.skills.map(item => normalizeVendorRelPath('skills', item));
      } else fail('invalid_schema', 'vendor manifest "skills" must be a relative path string or array of strings', 'skills');
    }
    if (raw.mcpServers !== undefined && raw.mcpServers !== null) {
      if (typeof raw.mcpServers === 'string') mcpSpec = { kind: 'file', path: normalizeVendorRelPath('mcpServers', raw.mcpServers) };
      else if (isRecord(raw.mcpServers)) mcpSpec = { kind: 'inline', servers: raw.mcpServers };
      else mcpSpec = { kind: 'invalid' };
    }
  }
  return {
    manifest: manifest as unknown as PluginManifest,
    ...(skillPaths === undefined ? {} : { skillPaths }),
    ...(mcpSpec === undefined ? {} : { mcpSpec }),
  };
}

/** Checks only what makes a folder a Skill. The Skill library checks its files when a Skill is installed. */
async function readOneSkill(realRoot: string, id: string, dir: string): Promise<PluginSkill | undefined> {
  if (isWindowsReservedDeviceName(id)) fail('invalid_name', `invalid skill name ${JSON.stringify(id)}`);
  const names = await fsp.readdir(dir).catch(e => fail('unreadable', `skills/${id} cannot be read (${fsCode(e)})`));
  // Check exact casing from readdir so case-insensitive filesystems (macOS APFS) do not treat `skill.md` as `SKILL.md`.
  if (!names.includes(SKILL_PACK_ENTRY_PATH)) return undefined;
  const label = `skills/${id}/${SKILL_PACK_ENTRY_PATH}`;
  const entry = await inspectPath(realRoot, path.join(dir, SKILL_PACK_ENTRY_PATH), label);
  if (entry === undefined) fail('unreadable', `${label} disappeared while reading`);
  const bytes = await readBoundedFile(entry.realPath, entry.stats, label, SKILL_PACK_FILE_MAX_BYTES);
  let frontmatter;
  try { frontmatter = parseLocalSkillEntry(utf8.decode(bytes)).frontmatter; }
  catch (e) { fail('skill_invalid_frontmatter', e instanceof Error ? e.message : String(e)); }
  if (frontmatter.name !== id) {
    fail('skill_invalid_frontmatter', `${SKILL_PACK_ENTRY_PATH} declares name ${JSON.stringify(frontmatter.name)} in folder ${JSON.stringify(id)}`);
  }
  const { name, description, license } = frontmatter;
  return { id, name, description, ...(license === undefined ? {} : { license }), dir };
}

async function readSkillsContainer(
  realRoot: string,
  containerLabel: string,
  dirReal: string,
  seenIds: Set<string>,
  skills: PluginSkill[],
  problems: PluginProblem[],
): Promise<void> {
  const entries = await fsp.readdir(dirReal, { withFileTypes: true }).catch(e => fail('unreadable', `${containerLabel} cannot be read (${fsCode(e)})`));
  entries.sort((a, b) => byCodeUnit(a.name, b.name));

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    try {
      if (isWindowsReservedDeviceName(entry.name)) fail('invalid_name', `invalid skill name ${JSON.stringify(entry.name)}`);
      const child = await inspectPath(realRoot, path.join(dirReal, entry.name), `${containerLabel}/${entry.name}`);
      if (child === undefined || !child.stats.isDirectory()) continue;
      const skill = await readOneSkill(realRoot, entry.name, child.realPath);
      if (skill !== undefined && !seenIds.has(skill.id)) {
        seenIds.add(skill.id);
        skills.push(skill);
      }
    } catch (e) { recordError(problems, 'skills', entry.name, e); }
  }
}

async function readSkills(
  realRoot: string,
  skillPaths: readonly string[] | undefined,
  problems: PluginProblem[],
): Promise<readonly PluginSkill[]> {
  const skills: PluginSkill[] = [];
  const seenIds = new Set<string>();
  const targets = skillPaths === undefined ? ['skills'] : [...new Set(skillPaths)].sort(byCodeUnit);
  for (const rel of targets) {
    try {
      const dir = await inspectPath(realRoot, path.join(realRoot, rel), rel);
      if (dir === undefined) continue;
      if (!dir.stats.isDirectory()) fail('wrong_file_kind', `${rel} must be a directory`);
      const names = await fsp.readdir(dir.realPath).catch(e => fail('unreadable', `${rel} cannot be read (${fsCode(e)})`));
      if (skillPaths !== undefined && names.includes(SKILL_PACK_ENTRY_PATH)) {
        const id = path.posix.basename(rel);
        const skill = await readOneSkill(realRoot, id, dir.realPath);
        if (skill !== undefined && !seenIds.has(skill.id)) {
          seenIds.add(skill.id);
          skills.push(skill);
        }
      } else {
        await readSkillsContainer(realRoot, rel, dir.realPath, seenIds, skills, problems);
      }
    } catch (e) { recordError(problems, 'skills', skillPaths === undefined ? null : rel, e); }
  }
  skills.sort((a, b) => byCodeUnit(a.id, b.id));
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

function parseMcpServer(name: string, entry: unknown, allowVendorAliases: boolean): PluginMcpServer {
  if (!isRecord(entry)) fail('invalid_schema', 'server entry must be an object');
  const type = entry.type === undefined && allowVendorAliases && typeof entry.command === 'string' ? 'stdio' : entry.type;
  if (type === 'stdio' || type === 'sse') fail('mcp_unsupported_transport', `transport "${type}" is not supported`);
  if (type !== 'streamable-http' && !(allowVendorAliases && type === 'http')) {
    fail('invalid_schema', 'server "type" must be "streamable-http", "stdio", or "sse"');
  }
  if (isReservedMcpServerName(name)) fail('mcp_invalid_server_name', `${JSON.stringify(name)} is a reserved SDK MCP server name`);
  if (!GRANTABLE_MCP_SERVER_NAME.test(name)) fail('mcp_invalid_server_name', `${JSON.stringify(name)} is not a grantable MCP server name`);
  const extra = Object.keys(entry).filter(key => !STREAMABLE_HTTP_FIELDS.has(key));
  if (extra.length > 0) fail('invalid_schema', `unknown server field(s): ${extra.join(', ')}`);
  if (entry.extensions !== undefined && !isExtensions(entry.extensions)) fail('invalid_schema', 'server "extensions" must be an object whose values are objects');
  if (typeof entry.url !== 'string') fail('mcp_invalid_url', 'server "url" must be a string');
  return { name, transport: 'streamable-http', url: validateRemoteUrl(entry.url), headers: entry.headers === undefined ? {} : validateHeaders(entry.headers) };
}

async function readMcpServers(
  realRoot: string,
  layout: ManifestLayout,
  mcpSpec: VendorMcpSpec | undefined,
  problems: PluginProblem[],
): Promise<readonly PluginMcpServer[]> {
  const isVendor = layout !== 'root';
  let rawServers: Record<string, unknown>;
  try {
    let raw: unknown;
    let fileLabel = 'mcp.json';
    if (isVendor && mcpSpec?.kind === 'inline') {
      rawServers = mcpSpec.servers;
    } else if (isVendor && mcpSpec?.kind === 'invalid') {
      fail('invalid_schema', 'vendor manifest "mcpServers" must be a relative path string or object');
    } else {
      if (isVendor && mcpSpec?.kind === 'file') {
        fileLabel = mcpSpec.path;
        raw = await readJsonFile(realRoot, mcpSpec.path);
      } else if (isVendor) {
        fileLabel = '.mcp.json';
        raw = await readJsonFile(realRoot, '.mcp.json');
        if (raw === undefined) {
          fileLabel = 'mcp.json';
          raw = await readJsonFile(realRoot, 'mcp.json');
        }
      } else {
        raw = await readJsonFile(realRoot, 'mcp.json');
      }
      if (raw === undefined) return [];
      if (!isRecord(raw)) fail('invalid_schema', `${fileLabel} must be a JSON object`);
      if (raw.$schema !== undefined) {
        if (typeof raw.$schema !== 'string') fail('invalid_schema', `${fileLabel} "$schema" must be a string`);
        if (raw.$schema !== MCP_SCHEMA_1_1_0) fail('unsupported_schema_version', `unsupported or mismatched ${fileLabel} $schema ${JSON.stringify(raw.$schema)}`);
      }
      if (isVendor && raw.mcpServers === undefined && raw.$schema === undefined && Object.values(raw).every(isRecord)) {
        rawServers = raw;
      } else {
        const extraTop = Object.keys(raw).filter(key => key !== '$schema' && key !== 'mcpServers');
        if (extraTop.length > 0) fail('invalid_schema', `unknown top-level field(s) in ${fileLabel}: ${extraTop.join(', ')}`);
        if (!isRecord(raw.mcpServers)) fail('invalid_schema', `${fileLabel} "mcpServers" must be an object`);
        rawServers = raw.mcpServers;
      }
    }
  } catch (e) { recordError(problems, 'mcp', null, e); return []; }

  const servers: PluginMcpServer[] = [];
  for (const [name, entry] of Object.entries(rawServers).sort(([a], [b]) => byCodeUnit(a, b))) {
    try { servers.push(parseMcpServer(name, entry, isVendor)); }
    catch (e) { recordError(problems, 'mcp', name, e); }
  }
  return servers;
}

async function readUnsupportedHooks(realRoot: string, problems: PluginProblem[]): Promise<void> {
  for (const rel of ['hooks.json', 'hooks/hooks.json'] as const) {
    try {
      const loc = await inspectPath(realRoot, path.join(realRoot, rel), rel);
      if (loc !== undefined) {
        problems.push({ component: 'manifest', id: rel, code: 'hooks_unsupported', message: `${rel} is not supported and will not be loaded` });
      }
    } catch (e) { recordError(problems, 'manifest', rel, e); }
  }
}

/** Reads one Agent Plugins 1.1.0 or vendor plugin directory into plain data, isolating non-fatal component failures. */
export async function readPluginPackage(root: string): Promise<PluginPackageReadResult> {
  const problems: PluginProblem[] = [];
  let realRoot: string;
  let layout: ManifestLayout = 'root';
  let parsed: { readonly manifest: PluginManifest; readonly skillPaths?: readonly string[]; readonly mcpSpec?: VendorMcpSpec };
  try {
    realRoot = await fsp.realpath(root);
    if (!(await fsp.stat(realRoot)).isDirectory()) fail('wrong_file_kind', 'plugin root must be a directory');
    let manifestRaw: unknown;
    for (const [candidateLayout, candidateFile] of MANIFEST_CANDIDATES) {
      const candidate = await readJsonFile(realRoot, candidateFile);
      if (candidate !== undefined) {
        layout = candidateLayout;
        manifestRaw = candidate;
        break;
      }
    }
    if (manifestRaw === undefined) fail('unreadable', 'plugin.json is missing');
    parsed = parseManifest(manifestRaw, layout, problems);
  } catch (e) {
    const err = e instanceof PluginReadError ? e : new PluginReadError('unreadable', `plugin root cannot be opened (${fsCode(e)})`);
    return { ok: false, problems: [{ component: 'manifest', id: err.id, code: err.code, message: err.message }] };
  }
  await readUnsupportedHooks(realRoot, problems);
  const skills = await readSkills(realRoot, parsed.skillPaths, problems);
  return {
    ok: true,
    plugin: { root: realRoot, manifest: parsed.manifest, skills, mcpServers: await readMcpServers(realRoot, layout, parsed.mcpSpec, problems), problems },
  };
}
