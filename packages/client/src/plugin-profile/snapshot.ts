import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fsp, type Dirent, type Stats } from 'node:fs';
import path from 'node:path';
import {
  SKILL_PACK_ENTRY_PATH, SKILL_PACK_FILE_MAX_BYTES, SKILL_PACK_MAX_BYTES, SKILL_PACK_MAX_FILES,
} from '@byok-sdk/core';
import {
  parsePluginManifest, PLUGIN_MANIFEST_MAX_BYTES, PLUGIN_TRUST_DOMAINS,
  type ByokPluginManifest, type PluginManifestIssue, type PluginTrustDomain,
} from '@byok-sdk/protocol/plugin-manifest';
import { PluginIssueSink, pointerOf } from './issues.js';

/** The manifest file at the root of every plugin bundle. */
export const PLUGIN_MANIFEST_FILE = 'byok.plugin.json';
/** Tool fixtures live at `fixtures/tools/<toolset>/<tool>.json`. */
export const PLUGIN_TOOL_FIXTURES_DIR = 'fixtures/tools';
/** Most files one bundle snapshot holds. */
export const PLUGIN_BUNDLE_MAX_FILES = 512;
/** Most bytes one bundle snapshot holds, summed over its files. */
export const PLUGIN_BUNDLE_MAX_BYTES = 16 * 1024 * 1024;
/** Largest single file outside a Skill. Skill files keep the daemon's Skill limits. */
export const PLUGIN_BUNDLE_FILE_MAX_BYTES = PLUGIN_MANIFEST_MAX_BYTES;

const WALK_MAX_DEPTH = 8;
const DIGEST_DOMAIN = 'byok-plugin-snapshot-v1\0';
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const utf8 = new TextEncoder();

/** One captured file: a normalized relative POSIX path and its bytes. */
export interface PluginSnapshotFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/**
 * The bytes of one bundle that the Host will use, read once. Preview,
 * approval, compile and publish all work from this object, never from the
 * source directory again. `contentDigest` covers `files` only; recompute it
 * with {@link pluginSnapshotDigest} before trusting the bytes.
 */
export interface PluginBundleSnapshot {
  readonly pluginId: string;
  readonly trustDomain: PluginTrustDomain;
  /** 64 lowercase hex characters. */
  readonly contentDigest: string;
  /** Sorted by path. */
  readonly files: readonly PluginSnapshotFile[];
}

export type PluginSnapshotResult =
  | { readonly ok: true; readonly snapshot: PluginBundleSnapshot }
  | { readonly ok: false; readonly issues: readonly PluginManifestIssue[] };

/**
 * SHA-256 over the files sorted by path. Each file contributes its UTF-8 path
 * and its bytes, each preceded by its length as an 8-byte big-endian integer.
 */
export function pluginSnapshotDigest(files: readonly PluginSnapshotFile[]): string {
  const hash = createHash('sha256').update(DIGEST_DOMAIN);
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const name = utf8.encode(file.path);
    hash.update(lengthPrefix(name.byteLength)).update(name);
    hash.update(lengthPrefix(file.bytes.byteLength)).update(file.bytes);
  }
  return hash.digest('hex');
}

/** Whether a snapshot's bytes still match its digest. */
export function pluginSnapshotIntact(snapshot: PluginBundleSnapshot): boolean {
  return pluginSnapshotDigest(snapshot.files) === snapshot.contentDigest;
}

function lengthPrefix(length: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(length));
  return out;
}

/** The safety rules for one path segment that the Host writes to disk on any platform. */
export function unsafePathSegment(segment: string): string | undefined {
  if (!SEGMENT.test(segment)) return `"${segment}" is not a safe file name`;
  if (segment.endsWith('.')) return `"${segment}" ends with a dot`;
  if (WINDOWS_RESERVED.test(segment)) return `"${segment}" is a reserved Windows device name`;
  return undefined;
}

interface Limits {
  readonly fileMaxBytes: number;
  readonly maxFiles: number;
  readonly maxBytes: number;
}

class Capture {
  readonly files = new Map<string, Uint8Array>();
  readonly #byLowerCase = new Map<string, string>();
  #bytes = 0;

  constructor(readonly root: string, readonly sink: PluginIssueSink) {}

  add(relative: string, bytes: Uint8Array, pointer: string): boolean {
    if (this.files.has(relative)) return true;
    const folded = this.#byLowerCase.get(relative.toLowerCase());
    if (folded !== undefined) {
      this.sink.add('manifest_path_escape', pointer, `${relative} differs from ${folded} only in letter case`);
      return false;
    }
    if (this.files.size + 1 > PLUGIN_BUNDLE_MAX_FILES) {
      this.sink.add('manifest_invalid_schema', pointer, `the plugin has more than ${PLUGIN_BUNDLE_MAX_FILES} files in use`);
      return false;
    }
    if (this.#bytes + bytes.byteLength > PLUGIN_BUNDLE_MAX_BYTES) {
      this.sink.add('manifest_invalid_schema', pointer, `the plugin's files in use exceed ${PLUGIN_BUNDLE_MAX_BYTES} bytes`);
      return false;
    }
    this.files.set(relative, bytes);
    this.#byLowerCase.set(relative.toLowerCase(), relative);
    this.#bytes += bytes.byteLength;
    return true;
  }

  within(real: string): boolean {
    return real === this.root || real.startsWith(this.root.endsWith(path.sep) ? this.root : this.root + path.sep);
  }
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'EIO';
}

async function lstatOrMissing(target: string): Promise<Stats | undefined> {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Resolve a declared `./a/b` path inside the root without following any link. */
async function resolveDeclared(
  capture: Capture, declared: string, pointer: string, optional = false,
): Promise<{ readonly absolute: string; readonly relative: string; readonly stats: Stats } | undefined> {
  const relative = declared.startsWith('./') ? declared.slice(2) : declared;
  const segments = relative.split('/');
  for (const segment of segments) {
    const unsafe = unsafePathSegment(segment);
    if (unsafe !== undefined) {
      capture.sink.add('manifest_path_escape', pointer, unsafe);
      return undefined;
    }
  }
  let absolute = capture.root;
  for (let index = 0; index < segments.length; index++) {
    absolute = path.join(absolute, segments[index]!);
    let stats: Stats | undefined;
    try {
      stats = await lstatOrMissing(absolute);
    } catch (error) {
      capture.sink.add('manifest_unresolved_reference', pointer, `${relative} cannot be read (${errorCode(error)})`);
      return undefined;
    }
    if (stats === undefined || (index < segments.length - 1 && !stats.isDirectory() && !stats.isSymbolicLink())) {
      if (!optional) capture.sink.add('manifest_unresolved_reference', pointer, `${relative} does not exist in the plugin`);
      return undefined;
    }
    if (stats.isSymbolicLink()) {
      capture.sink.add('manifest_path_escape', pointer, `${relative} goes through a symbolic link`);
      return undefined;
    }
    if (index === segments.length - 1) return { absolute, relative, stats };
  }
  return undefined;
}

/**
 * Read one regular file inside the root. `skillPointer` marks a Skill's file:
 * a Skill is plain text, so a file marked executable is refused there. The
 * mode is only visible here; the snapshot keeps paths and bytes.
 */
async function readContained(
  capture: Capture, absolute: string, relative: string, maxBytes: number, pointer: string, skillPointer?: string,
): Promise<Uint8Array | undefined> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(absolute, fsConstants.O_RDONLY | NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ELOOP') capture.sink.add('manifest_path_escape', pointer, `${relative} is a symbolic link`);
    else capture.sink.add('manifest_unresolved_reference', pointer, `${relative} cannot be read (${code})`);
    return undefined;
  }
  let bytes: Uint8Array;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      capture.sink.add('manifest_path_escape', pointer, `${relative} is not a regular file`);
      return undefined;
    }
    if (skillPointer !== undefined && (stats.mode & 0o111) !== 0) {
      capture.sink.add('skill_executable_forbidden', skillPointer, `${relative} is marked executable`);
      return undefined;
    }
    // Read to EOF even if the file grew after fstat; stop one byte past the cap.
    let buffer = new Uint8Array(Math.min(stats.size, maxBytes) + 1);
    let length = 0;
    for (;;) {
      if (length === buffer.byteLength) {
        const grown = new Uint8Array(Math.min(Math.max(buffer.byteLength * 2, 65_536), maxBytes + 1));
        grown.set(buffer);
        buffer = grown;
      }
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > maxBytes) {
        capture.sink.add('manifest_invalid_schema', pointer, `${relative} is larger than ${maxBytes} bytes`);
        return undefined;
      }
    }
    bytes = buffer.slice(0, length);
  } catch (error) {
    capture.sink.add('manifest_unresolved_reference', pointer, `${relative} cannot be read (${errorCode(error)})`);
    return undefined;
  } finally {
    await handle.close();
  }
  if (!capture.within(await fsp.realpath(absolute))) {
    capture.sink.add('manifest_path_escape', pointer, `${relative} resolves outside the plugin`);
    return undefined;
  }
  return bytes;
}

async function captureFile(
  capture: Capture, absolute: string, relative: string, maxBytes: number, pointer: string, skillPointer?: string,
): Promise<boolean> {
  const bytes = await readContained(capture, absolute, relative, maxBytes, pointer, skillPointer);
  return bytes !== undefined && capture.add(relative, bytes, pointer);
}

/** Capture every non-hidden file under a directory; hidden entries are never captured. */
async function captureDirectory(
  capture: Capture, absolute: string, relative: string, limits: Limits, pointer: string, skillPointer?: string,
): Promise<boolean> {
  let files = 0;
  let bytes = 0;
  const walk = async (directory: string, prefix: string, depth: number): Promise<boolean> => {
    if (!capture.within(await fsp.realpath(directory))) {
      capture.sink.add('manifest_path_escape', pointer, `${prefix} resolves outside the plugin`);
      return false;
    }
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch (error) {
      capture.sink.add('manifest_unresolved_reference', pointer, `${prefix} cannot be read (${errorCode(error)})`);
      return false;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let ok = true;
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const child = `${prefix}/${entry.name}`;
      const unsafe = unsafePathSegment(entry.name);
      if (unsafe !== undefined) {
        capture.sink.add('manifest_path_escape', pointer, `${child}: ${unsafe}`);
        ok = false;
      } else if (entry.isSymbolicLink()) {
        capture.sink.add('manifest_path_escape', pointer, `${child} is a symbolic link`);
        ok = false;
      } else if (entry.isDirectory()) {
        if (depth >= WALK_MAX_DEPTH) {
          capture.sink.add('manifest_path_escape', pointer, `${child} is nested deeper than ${WALK_MAX_DEPTH} folders`);
          ok = false;
        } else if (!await walk(path.join(directory, entry.name), child, depth + 1)) {
          ok = false;
        }
      } else if (entry.isFile()) {
        const content = await readContained(capture, path.join(directory, entry.name), child, limits.fileMaxBytes, pointer, skillPointer);
        if (content === undefined) {
          ok = false;
          continue;
        }
        files += 1;
        bytes += content.byteLength;
        if (files > limits.maxFiles) {
          capture.sink.add('manifest_invalid_schema', pointer, `${relative} has more than ${limits.maxFiles} files`);
          return false;
        }
        if (bytes > limits.maxBytes) {
          capture.sink.add('manifest_invalid_schema', pointer, `${relative} holds more than ${limits.maxBytes} bytes`);
          return false;
        }
        if (!capture.add(child, content, pointer)) ok = false;
      } else {
        capture.sink.add('manifest_path_escape', pointer, `${child} is not a regular file`);
        ok = false;
      }
    }
    return ok;
  };
  return walk(absolute, relative, 1);
}

const FILE_LIMITS = { fileMaxBytes: PLUGIN_BUNDLE_FILE_MAX_BYTES, maxFiles: PLUGIN_BUNDLE_MAX_FILES, maxBytes: PLUGIN_BUNDLE_MAX_BYTES };
const SKILL_LIMITS = { fileMaxBytes: SKILL_PACK_FILE_MAX_BYTES, maxFiles: SKILL_PACK_MAX_FILES, maxBytes: SKILL_PACK_MAX_BYTES };

async function captureSkill(capture: Capture, declared: string, index: number): Promise<void> {
  const pointer = pointerOf('skills', index, 'path');
  const skillPointer = pointerOf('skills', index);
  const resolved = await resolveDeclared(capture, declared, pointer);
  if (resolved === undefined) return;
  if (resolved.stats.isFile()) {
    if (path.posix.basename(resolved.relative) !== SKILL_PACK_ENTRY_PATH) {
      capture.sink.add('manifest_unresolved_reference', pointer, `must name a ${SKILL_PACK_ENTRY_PATH} file or a Skill folder`);
      return;
    }
    await captureFile(capture, resolved.absolute, resolved.relative, SKILL_PACK_FILE_MAX_BYTES, pointer, skillPointer);
    return;
  }
  if (!resolved.stats.isDirectory()) {
    capture.sink.add('manifest_path_escape', pointer, `${resolved.relative} is not a regular file or folder`);
    return;
  }
  if (await captureDirectory(capture, resolved.absolute, resolved.relative, SKILL_LIMITS, pointer, skillPointer)
    && !capture.files.has(`${resolved.relative}/${SKILL_PACK_ENTRY_PATH}`)) {
    capture.sink.add('manifest_unresolved_reference', pointer, `${resolved.relative} has no ${SKILL_PACK_ENTRY_PATH}`);
  }
}

async function captureDeclaredFile(capture: Capture, declared: string, pointer: string): Promise<void> {
  const resolved = await resolveDeclared(capture, declared, pointer);
  if (resolved === undefined) return;
  if (!resolved.stats.isFile()) {
    capture.sink.add('manifest_path_escape', pointer, `${resolved.relative} is not a regular file`);
    return;
  }
  await captureFile(capture, resolved.absolute, resolved.relative, PLUGIN_BUNDLE_FILE_MAX_BYTES, pointer);
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Stage 1 and the capture half of Stage 3: read `byok.plugin.json` under
 * `root`, parse it for `trustDomain`, then read every file the Host will use.
 * That is each stdio entry, each Skill (a `SKILL.md` file or a whole Skill
 * folder), the A2UI surfaces file and `fixtures/tools/`. Nothing else in the
 * folder is read or covered by the digest. Paths stay inside the real root and
 * never pass through a symbolic link. Names must be portable: no Windows
 * device names in any letter case, no trailing dots, and no two paths that
 * differ only in letter case. Hidden entries inside captured folders are
 * skipped. A Skill's file marked executable is refused
 * (`skill_executable_forbidden`); `compilePluginProfile` checks the rest of
 * a Skill's content from the bytes.
 */
export async function snapshotPluginBundle(
  root: string,
  options: { readonly trustDomain: PluginTrustDomain },
): Promise<PluginSnapshotResult> {
  if (!(PLUGIN_TRUST_DOMAINS as readonly unknown[]).includes(options?.trustDomain)) {
    throw new TypeError(`trustDomain must be one of ${PLUGIN_TRUST_DOMAINS.join(', ')}`);
  }
  const sink = new PluginIssueSink();
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(root);
    if (!(await fsp.stat(realRoot)).isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
  } catch (error) {
    sink.add('manifest_unresolved_reference', '', `the plugin folder cannot be opened (${errorCode(error)})`);
    return { ok: false, issues: sink.list() };
  }
  const capture = new Capture(realRoot, sink);

  const manifestFile = await resolveDeclared(capture, PLUGIN_MANIFEST_FILE, '');
  const manifestBytes = manifestFile?.stats.isFile()
    ? await readContained(capture, manifestFile.absolute, PLUGIN_MANIFEST_FILE, PLUGIN_MANIFEST_MAX_BYTES, '')
    : undefined;
  if (manifestFile !== undefined && !manifestFile.stats.isFile()) {
    sink.add('manifest_path_escape', '', `${PLUGIN_MANIFEST_FILE} is not a regular file`);
  }
  if (manifestBytes === undefined) return { ok: false, issues: sink.list() };
  const parsed = parseManifestBytes(manifestBytes, options.trustDomain);
  if (!parsed.ok) return parsed;
  const manifest = parsed.manifest;
  capture.add(PLUGIN_MANIFEST_FILE, manifestBytes, '');

  for (const [index, toolset] of (manifest.toolsets ?? []).entries()) {
    if (toolset.transport === 'stdio') await captureDeclaredFile(capture, toolset.entry, pointerOf('toolsets', index, 'entry'));
  }
  for (const [index, skill] of (manifest.skills ?? []).entries()) {
    await captureSkill(capture, skill.path, index);
  }
  if (manifest.ui?.surfacesPath !== undefined) {
    await captureDeclaredFile(capture, manifest.ui.surfacesPath, pointerOf('ui', 'surfacesPath'));
  }
  const fixtures = await resolveDeclared(capture, PLUGIN_TOOL_FIXTURES_DIR, '', true);
  if (fixtures !== undefined) {
    if (fixtures.stats.isDirectory()) await captureDirectory(capture, fixtures.absolute, fixtures.relative, FILE_LIMITS, '');
    else sink.add('manifest_path_escape', '', `${PLUGIN_TOOL_FIXTURES_DIR} is not a folder`);
  }
  if (!sink.empty) return { ok: false, issues: sink.list() };

  const files = Object.freeze([...capture.files.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, bytes]) => Object.freeze({ path: file, bytes })));
  return {
    ok: true,
    snapshot: Object.freeze({
      pluginId: manifest.id,
      trustDomain: options.trustDomain,
      contentDigest: pluginSnapshotDigest(files),
      files,
    }),
  };
}

/** Stage 1 over the manifest bytes of a snapshot. */
export function parseManifestBytes(
  bytes: Uint8Array, trustDomain: PluginTrustDomain,
): { readonly ok: true; readonly manifest: Readonly<ByokPluginManifest> } | { readonly ok: false; readonly issues: readonly PluginManifestIssue[] } {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    const sink = new PluginIssueSink();
    sink.add('manifest_invalid_schema', '', `${PLUGIN_MANIFEST_FILE} is not UTF-8 JSON`);
    return { ok: false, issues: sink.list() };
  }
  const parsed = parsePluginManifest(value, { trustDomain });
  return parsed.ok ? { ok: true, manifest: parsed.manifest } : { ok: false, issues: parsed.issues };
}
