/**
 * Creator drafts (#3409, PRD §6.2 steps 1–2). Each conversation has its own workspace,
 * `<data root>/creator-staging/<session>/`, with one folder per draft named by its plugin ID. The agent writes only
 * inside a draft folder, through the path rules below. The Host keeps each draft's lineage ID beside those folders in
 * `lineage.json`, a name no plugin ID can take, so no draft write reaches it. After every change the Host checks the
 * whole draft with Stages 1–4 of the plugin loader and computes both digests itself, then tells the session preview
 * (#3410). The workspace goes when its conversation's thread closes ({@link CreatorDrafts.discard}).
 *
 * The counts-only metrics (#3412) count a conversation's first draft, its first draft that passes the checks and each
 * draft's first preview. `counted.json`, beside the lineage record, notes which of these this conversation already
 * counted, so a restart never counts one twice; it holds flags and lineage IDs, never content.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fsp, type Dirent, type Stats } from 'node:fs';
import path from 'node:path';
import { SKILL_PACK_FILE_MAX_BYTES } from '@byok-sdk/core';
import {
  compilePluginProfile, PLUGIN_BUNDLE_FILE_MAX_BYTES, PLUGIN_BUNDLE_MAX_BYTES, PLUGIN_BUNDLE_MAX_FILES, PLUGIN_MANIFEST_FILE,
  PLUGIN_TOOL_FIXTURES_DIR, pluginCapabilityDigest, snapshotPluginBundle, unsafePathSegment,
  type HostPluginPolicy, type PluginBundleSnapshot,
} from '@byok-sdk/client/plugin-profile';
import { redactSecrets } from '@byok-sdk/protocol';
import {
  parsePluginManifest, PLUGIN_LOCAL_CREATOR_ID_PREFIX,
  type ByokPluginManifest, type PluginManifestErrorCode, type PluginManifestIssue,
} from '@byok-sdk/protocol/plugin-manifest';
import type { CreatorMetric } from '../plugins/service.ts';
import { manifestSchemaDefinition } from './inspect.ts';
import { DRAFT_PATH_MAX_LENGTH, type CreatorFailureCode, type CreatorOutcome } from './protocol.ts';

/** The folder under the Host data root that holds every conversation's Creator workspace. */
export const CREATOR_STAGING_DIR = 'creator-staging';
/** Where a draft keeps its A2UI surfaces (PRD §6.2). */
const DRAFT_SURFACES_FILE = 'ui/surfaces.a2ui.json';
/** Where a draft keeps its Skills (PRD §6.2). */
const DRAFT_SKILLS_DIR = 'skills';
/** The Host's record of each draft's lineage ID in one workspace. Every plugin ID starts with `local.creator.`. */
const LINEAGE_FILE = 'lineage.json';
/** The Host's record of the metrics one workspace counted, beside {@link LINEAGE_FILE}. */
const COUNTED_FILE = 'counted.json';
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The workspace name of one conversation: a digest of its Bot and thread, so the folder name is always safe and two
 * conversations never share one.
 */
export function creatorSessionId(botId: string, threadId: string): string {
  return createHash('sha256').update('byok-creator-session-v1\0').update(JSON.stringify([botId, threadId])).digest('hex').slice(0, 32);
}

// --- What the agent may name ------------------------------------------------------------

const PLUGIN_ID = manifestSchemaDefinition('PluginId');
const PLUGIN_ID_PATTERN = new RegExp(String(PLUGIN_ID.pattern), 'u');
const PLUGIN_ID_MAX_LENGTH = Number(PLUGIN_ID.maxLength);
const PLUGIN_ID_RULE = `pluginId must be ${PLUGIN_LOCAL_CREATOR_ID_PREFIX}<name>, in lowercase letters, digits, - and _, `
  + `at most ${PLUGIN_ID_MAX_LENGTH} characters`;

/** A Creator draft's plugin ID: the manifest's `PluginId` in the `local.creator.` namespace, and a safe folder name. */
function draftPluginId(value: unknown): string | undefined {
  return typeof value === 'string' && value.startsWith(PLUGIN_LOCAL_CREATOR_ID_PREFIX) && value.length <= PLUGIN_ID_MAX_LENGTH
    && PLUGIN_ID_PATTERN.test(value) && unsafePathSegment(value) === undefined ? value : undefined;
}

/** One file the agent names inside a draft, with the loader's own Stage 3 size cap for its kind. */
interface DraftPath {
  readonly relative: string;
  readonly segments: readonly string[];
  readonly maxBytes: number;
}

const PATH_RULE = `The path must be ${PLUGIN_MANIFEST_FILE}, ${DRAFT_SURFACES_FILE}, a file under ${DRAFT_SKILLS_DIR}/, `
  + `or ${PLUGIN_TOOL_FIXTURES_DIR}/<toolset>/<tool>.json`;
const SURFACES_SEGMENTS = DRAFT_SURFACES_FILE.split('/');
const FIXTURE_SEGMENTS = PLUGIN_TOOL_FIXTURES_DIR.split('/');
const startsWithSegments = (segments: readonly string[], prefix: readonly string[]) => prefix.every((segment, index) => segments[index] === segment);

/** The largest file of each kind a draft holds: Skill files keep the daemon's Skill limit, as `snapshotPluginBundle` does. */
function maxBytesOf(segments: readonly string[]): number | undefined {
  const last = segments.at(-1) ?? '';
  if (segments.length === 1 && last === PLUGIN_MANIFEST_FILE) return PLUGIN_BUNDLE_FILE_MAX_BYTES;
  if (segments.length === SURFACES_SEGMENTS.length && startsWithSegments(segments, SURFACES_SEGMENTS)) return PLUGIN_BUNDLE_FILE_MAX_BYTES;
  if (segments.length >= 2 && segments[0] === DRAFT_SKILLS_DIR) return SKILL_PACK_FILE_MAX_BYTES;
  if (segments.length === FIXTURE_SEGMENTS.length + 2 && startsWithSegments(segments, FIXTURE_SEGMENTS) && last.endsWith('.json')) {
    return PLUGIN_BUNDLE_FILE_MAX_BYTES;
  }
  return undefined;
}

/** A relative path whose every segment passes the same rule `snapshotPluginBundle` applies, in one of the draft's areas. */
function draftPath(value: unknown): DraftPath | string {
  if (typeof value !== 'string' || value.length === 0 || value.length > DRAFT_PATH_MAX_LENGTH) return PATH_RULE;
  const segments = value.split('/');
  for (const segment of segments) {
    const unsafe = unsafePathSegment(segment);
    if (unsafe !== undefined) return `${unsafe}; give a relative path of plain file and folder names joined by /`;
  }
  const maxBytes = maxBytesOf(segments);
  return maxBytes === undefined ? PATH_RULE : { relative: value, segments, maxBytes };
}

// --- Answers ------------------------------------------------------------------------------

/** One problem the loader found, with credential shapes removed from everything the agent reads. */
export interface DraftDiagnostic {
  readonly code: PluginManifestErrorCode;
  /** JSON Pointer into the manifest; empty for the draft as a whole. */
  readonly pointer: string;
  readonly reason: string;
}

export interface DraftFile {
  readonly path: string;
  readonly bytes: number;
}

/** A draft as the Host sees it now. Nothing in it is taken from the agent's own files but the files themselves. */
export interface DraftAnswer {
  readonly pluginId: string;
  /** Made by the Host on the draft's first write and kept across every edit. */
  readonly lineageId: string;
  /** `snapshotPluginBundle`'s digest of the bytes the plugin uses; present once the loader can capture the draft. */
  readonly contentDigest?: string;
  /** `pluginCapabilityDigest` of the manifest; present once the manifest passes Stage 1. */
  readonly capabilityDigest?: string;
  readonly files: readonly DraftFile[];
  /** Files no manifest entry uses; present once the loader can capture the draft. */
  readonly unusedFiles?: readonly string[];
  /** Empty when the draft passes Stages 1–4. */
  readonly diagnostics: readonly DraftDiagnostic[];
}

export interface DraftFileText {
  readonly path: string;
  readonly content: string;
}

export interface DraftList {
  readonly drafts: readonly { readonly pluginId: string; readonly lineageId: string }[];
}

const diagnosticOf = (issue: PluginManifestIssue): DraftDiagnostic =>
  ({ code: issue.code, pointer: redactSecrets(issue.pointer), reason: redactSecrets(issue.detail) });

/** A refusal the agent can act on; its message never carries a credential shape. */
class DraftRefusal extends Error {
  constructor(readonly code: CreatorFailureCode, message: string) {
    super(redactSecrets(message));
  }
}

// --- Files, never through a link ---------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

async function lstatOrMissing(target: string): Promise<Stats | undefined> {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** Makes `directory` when it is absent. Whether a real folder, not a link or a file, stands there now. */
async function ensureFolder(directory: string): Promise<boolean> {
  try {
    await fsp.mkdir(directory, { mode: 0o700 });
    return true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  return (await fsp.lstat(directory)).isDirectory();
}

/** Writes `bytes` to a new private file beside `target`, then renames it over `target`, which a link never redirects. */
async function writeFileAtomically(target: string, bytes: Uint8Array): Promise<void> {
  const temporary = path.join(path.dirname(target), `.creator-${randomUUID()}.tmp`);
  try {
    const handle = await fsp.open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW, 0o600);
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    await fsp.rename(temporary, target);
  } catch (error) {
    await fsp.rm(temporary, { force: true });
    throw error;
  }
}

/** The bytes of a regular file, opened without following a link; `undefined` when nothing is there. */
async function readRegularFile(file: string, maxBytes: number, name: string): Promise<Uint8Array | undefined> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(file, fsConstants.O_RDONLY | NOFOLLOW);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    if (errorCode(error) === 'ELOOP') throw new DraftRefusal('invalid_arguments', `${name} is a symbolic link`);
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new DraftRefusal('invalid_arguments', `${name} is not a file`);
    if (stats.size > maxBytes) throw new DraftRefusal('limit_exceeded', `${name} is larger than ${maxBytes} bytes`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * The path of `segments` under `root` when each folder on the way is a real folder; `undefined` when one is missing.
 * A link or a file in a folder's place is refused, so nothing read or deleted lies outside the draft.
 */
async function containedPath(root: string, segments: readonly string[]): Promise<string | undefined> {
  let directory = root;
  for (const [index, segment] of segments.slice(0, -1).entries()) {
    directory = path.join(directory, segment);
    const stats = await lstatOrMissing(directory);
    if (stats === undefined) return undefined;
    if (!stats.isDirectory()) throw new DraftRefusal('invalid_arguments', `${segments.slice(0, index + 1).join('/')} is not a folder`);
  }
  return path.join(directory, segments.at(-1) ?? '');
}

/** Every regular file in a draft, sorted, without following a link. Hidden entries are the Host's unfinished writes. */
async function draftFiles(root: string): Promise<DraftFile[]> {
  const files: DraftFile[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), relative);
      else if (entry.isFile()) files.push({ path: relative, bytes: (await fsp.lstat(path.join(directory, entry.name))).size });
    }
  };
  await walk(root, '');
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Stage 1 over the draft's manifest as it stands on disk; `undefined` until it passes. */
async function parsedManifest(root: string): Promise<ByokPluginManifest | undefined> {
  const bytes = await readRegularFile(path.join(root, PLUGIN_MANIFEST_FILE), PLUGIN_BUNDLE_FILE_MAX_BYTES, PLUGIN_MANIFEST_FILE)
    .catch((error: unknown) => {
      if (error instanceof DraftRefusal) return undefined;
      throw error;
    });
  if (bytes === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(bytes));
  } catch {
    return undefined;
  }
  const parsed = parsePluginManifest(value, { trustDomain: 'local-creator' });
  return parsed.ok ? parsed.manifest : undefined;
}

// --- Arguments --------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `args` when it holds exactly `keys`. */
function argumentsOf<K extends string>(args: unknown, keys: readonly K[]): Readonly<Record<K, unknown>> {
  if (!isRecord(args) || Object.keys(args).length !== keys.length || !keys.every(key => Object.hasOwn(args, key))) {
    throw new DraftRefusal('invalid_arguments', keys.length === 0 ? 'This tool takes no arguments' : `This tool takes ${keys.join(', ')}`);
  }
  return args as Readonly<Record<K, unknown>>;
}

function pluginIdOf(value: unknown): string {
  const pluginId = draftPluginId(value);
  if (pluginId === undefined) throw new DraftRefusal('invalid_arguments', PLUGIN_ID_RULE);
  return pluginId;
}

function pathOf(value: unknown): DraftPath {
  const file = draftPath(value);
  if (typeof file === 'string') throw new DraftRefusal('invalid_arguments', file);
  return file;
}

// --- The drafts of every conversation --------------------------------------------------------------

/** One draft of one conversation as the Host captures it from disk. */
export interface DraftState {
  readonly session: string;
  readonly pluginId: string;
  readonly lineageId: string;
  /** Absent while the loader cannot capture the draft. */
  readonly snapshot?: PluginBundleSnapshot;
  /** `pluginCapabilityDigest` of the manifest; absent while the manifest fails Stage 1. */
  readonly capabilityDigest?: string;
}

export interface CreatorDraftsOptions {
  /** Absolute Host data folder. */
  readonly hostStorageRoot: string;
  /** The desktop plugin policy as it stands at the call, with the Host's GenUI checks. */
  readonly policy: () => HostPluginPolicy;
  /**
   * Told of each draft after a write or a delete, inside the conversation's queue and before the agent's answer, so a
   * preview never answers from a draft older than the one the agent just wrote. It must not call back into the drafts.
   */
  readonly changed?: (draft: DraftState) => void;
  /** Counts a Creator step in the counts-only metrics (#3412); it never throws. */
  readonly count: (metric: CreatorMetric) => Promise<void>;
}

/**
 * The Creator workspaces: one per conversation, each touched by one call at a time. A conversation reaches only its
 * own workspace, because the Host derives the workspace from the calling task's Turn.
 */
export class CreatorDrafts {
  readonly #options: CreatorDraftsOptions;
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: CreatorDraftsOptions) {
    this.#options = options;
  }

  /** Answers one drafts tool for the conversation `session` (see {@link creatorSessionId}). */
  call(session: string, tool: string, args: unknown): Promise<CreatorOutcome> {
    return this.exclusive(session, async () => {
      try {
        return { ok: true, value: await this.#run(session, tool, args) };
      } catch (error) {
        if (!(error instanceof DraftRefusal)) throw error;
        return { ok: false, failure: { code: error.code, message: error.message } };
      }
    });
  }

  /** Runs `run` between the conversation's other draft calls, so no write lands while it reads the drafts. */
  exclusive<T>(session: string, run: () => Promise<T>): Promise<T> {
    const result = (this.#queues.get(session) ?? Promise.resolve()).then(run);
    const settled = result.then(() => undefined, () => undefined);
    this.#queues.set(session, settled);
    void settled.then(() => {
      if (this.#queues.get(session) === settled) this.#queues.delete(session);
    });
    return result;
  }

  async #run(session: string, tool: string, args: unknown): Promise<DraftAnswer | DraftFileText | DraftList> {
    switch (tool) {
      case 'write_draft_file': {
        const { pluginId, path: file, content } = argumentsOf(args, ['pluginId', 'path', 'content']);
        if (typeof content !== 'string') throw new DraftRefusal('invalid_arguments', 'content must be the whole file as text');
        return this.#write(session, pluginIdOf(pluginId), pathOf(file), content);
      }
      case 'delete_draft_file': {
        const { pluginId, path: file } = argumentsOf(args, ['pluginId', 'path']);
        return this.#delete(session, pluginIdOf(pluginId), pathOf(file));
      }
      case 'read_draft_file': {
        const { pluginId, path: file } = argumentsOf(args, ['pluginId', 'path']);
        return this.#read(session, pluginIdOf(pluginId), pathOf(file));
      }
      case 'check_draft': {
        const { pluginId } = argumentsOf(args, ['pluginId']);
        const draft = await this.#draft(session, pluginIdOf(pluginId));
        return (await this.#check(draft.root, draft.pluginId, draft.lineageId)).answer;
      }
      case 'list_drafts': {
        argumentsOf(args, []);
        const workspace = await this.#workspace(session, false);
        const lineage = workspace === undefined ? new Map<string, string>() : await readLineage(workspace);
        return {
          drafts: [...lineage].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([pluginId, lineageId]) => ({ pluginId, lineageId })),
        };
      }
      default:
        throw new Error(`The Creator drafts role has no tool ${tool}`);
    }
  }

  async #write(session: string, pluginId: string, file: DraftPath, content: string): Promise<DraftAnswer> {
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.byteLength > file.maxBytes) throw new DraftRefusal('limit_exceeded', `This file is larger than ${file.maxBytes} bytes`);
    const workspace = await this.#workspace(session, true);
    if (workspace === undefined) throw new Error('The Creator workspace was not created');
    const root = path.join(workspace, pluginId);
    // The draft's totals stay within what the loader captures, counted over every file the draft holds.
    const existing = await draftFiles(root);
    const previous = existing.find(entry => entry.path === file.relative);
    const folded = existing.find(entry => entry.path !== file.relative && entry.path.toLowerCase() === file.relative.toLowerCase());
    if (folded !== undefined) throw new DraftRefusal('invalid_arguments', `${file.relative} differs from ${folded.path} only in letter case`);
    if (previous === undefined && existing.length + 1 > PLUGIN_BUNDLE_MAX_FILES) {
      throw new DraftRefusal('limit_exceeded', `A draft holds at most ${PLUGIN_BUNDLE_MAX_FILES} files`);
    }
    const total = existing.reduce((sum, entry) => sum + entry.bytes, 0) - (previous?.bytes ?? 0) + bytes.byteLength;
    if (total > PLUGIN_BUNDLE_MAX_BYTES) throw new DraftRefusal('limit_exceeded', `A draft holds at most ${PLUGIN_BUNDLE_MAX_BYTES} bytes`);

    if (!await ensureFolder(root)) throw new Error('A Creator draft folder is not a folder');
    let directory = root;
    for (const [index, segment] of file.segments.slice(0, -1).entries()) {
      directory = path.join(directory, segment);
      if (!await ensureFolder(directory)) {
        throw new DraftRefusal('invalid_arguments', `${file.segments.slice(0, index + 1).join('/')} is not a folder`);
      }
    }
    const target = path.join(directory, file.segments.at(-1) ?? '');
    const current = await lstatOrMissing(target);
    if (current !== undefined && !current.isFile()) throw new DraftRefusal('invalid_arguments', `${file.relative} is not a file`);
    const lineageId = await this.#lineage(workspace, pluginId);
    await writeFileAtomically(target, bytes);
    return this.#changed(session, root, pluginId, lineageId);
  }

  async #delete(session: string, pluginId: string, file: DraftPath): Promise<DraftAnswer> {
    const draft = await this.#draft(session, pluginId);
    const target = await containedPath(draft.root, file.segments);
    const stats = target === undefined ? undefined : await lstatOrMissing(target);
    if (target === undefined || stats === undefined) throw new DraftRefusal('not_found', `The draft has no file ${file.relative}`);
    if (!stats.isFile()) throw new DraftRefusal('invalid_arguments', `${file.relative} is not a file`);
    await fsp.unlink(target);
    // Folders the deletion emptied go too, so a removed Skill leaves no empty folder for the loader to read.
    for (let depth = file.segments.length - 1; depth > 0; depth -= 1) {
      try {
        await fsp.rmdir(path.join(draft.root, ...file.segments.slice(0, depth)));
      } catch (error) {
        if (errorCode(error) === 'ENOTEMPTY' || errorCode(error) === 'EEXIST') break;
        throw error;
      }
    }
    return this.#changed(session, draft.root, pluginId, draft.lineageId);
  }

  /** Checks a draft the agent just changed, tells the preview what it is now, and counts the conversation's steps. */
  async #changed(session: string, root: string, pluginId: string, lineageId: string): Promise<DraftAnswer> {
    const { answer, snapshot, capabilityDigest } = await this.#check(root, pluginId, lineageId);
    this.#options.changed?.({
      session, pluginId, lineageId,
      ...(snapshot === undefined ? {} : { snapshot }),
      ...(capabilityDigest === undefined ? {} : { capabilityDigest }),
    });
    const workspace = path.dirname(root);
    await this.#countOnce(workspace, counted => (counted.conversation ? undefined : { ...counted, conversation: true }), 'conversations');
    if (answer.contentDigest !== undefined && answer.diagnostics.length === 0) {
      await this.#countOnce(workspace, counted => (counted.previewable ? undefined : { ...counted, previewable: true }), 'previewable');
    }
    return answer;
  }

  /**
   * Notes that a draft of this conversation started a preview, and counts its first. Call it inside {@link exclusive}
   * with a draft the conversation has.
   */
  async notePreviewed(session: string, lineageId: string): Promise<void> {
    const workspace = await this.#workspace(session, false);
    if (workspace === undefined) throw new Error('A previewed draft has no workspace');
    await this.#countOnce(workspace, counted => (counted.previewed.includes(lineageId)
      ? undefined
      : { ...counted, previewed: [...counted.previewed, lineageId] }), 'previews');
  }

  /**
   * Whether a draft of this conversation has ever started a preview. Call it inside {@link exclusive}. A record that
   * cannot be read counts as not previewed: a count never fails a step.
   */
  async previewed(session: string, lineageId: string): Promise<boolean> {
    const workspace = await this.#workspace(session, false);
    if (workspace === undefined) return false;
    try {
      return (await readCounted(workspace)).previewed.includes(lineageId);
    } catch {
      return false;
    }
  }

  /**
   * Notes a step in the workspace's record, then counts it; `step` returns `undefined` when the step was counted before.
   * The note is saved first, so a count may be lost but is never made twice. A failure to count never fails the draft.
   */
  async #countOnce(workspace: string, step: (counted: Counted) => Counted | undefined, metric: CreatorMetric): Promise<void> {
    try {
      const next = step(await readCounted(workspace));
      if (next === undefined) return;
      await writeFileAtomically(path.join(workspace, COUNTED_FILE), Buffer.from(JSON.stringify(next)));
    } catch (error) {
      console.error(`Creator could not note a counted step: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    await this.#options.count(metric);
  }

  async #read(session: string, pluginId: string, file: DraftPath): Promise<DraftFileText> {
    const draft = await this.#draft(session, pluginId);
    const target = await containedPath(draft.root, file.segments);
    const bytes = target === undefined ? undefined : await readRegularFile(target, file.maxBytes, file.relative);
    if (bytes === undefined) throw new DraftRefusal('not_found', `The draft has no file ${file.relative}`);
    try {
      return { path: file.relative, content: utf8.decode(bytes) };
    } catch {
      throw new DraftRefusal('invalid_arguments', `${file.relative} is not UTF-8 text`);
    }
  }

  /** Stages 1–4 over the draft as it stands; Stage 5 (the person's approval) is for install, not a draft. */
  async #check(root: string, pluginId: string, lineageId: string): Promise<{
    readonly answer: DraftAnswer; readonly snapshot?: PluginBundleSnapshot; readonly capabilityDigest?: string;
  }> {
    const files = await draftFiles(root);
    const manifest = await parsedManifest(root);
    const captured = await snapshotPluginBundle(root, { trustDomain: 'local-creator' });
    const issues: PluginManifestIssue[] = [];
    if (manifest !== undefined && manifest.id !== pluginId) {
      issues.push({ code: 'manifest_snapshot_mismatch', pointer: '/id', detail: `must be ${pluginId}, the draft this manifest is in` });
    }
    if (captured.ok) issues.push(...this.#compileIssues(captured.snapshot));
    else issues.push(...captured.issues);
    const used = captured.ok ? new Set(captured.snapshot.files.map(entry => entry.path)) : undefined;
    const capabilityDigest = manifest === undefined ? undefined : pluginCapabilityDigest(manifest);
    return {
      answer: {
        pluginId,
        lineageId,
        ...(captured.ok ? { contentDigest: captured.snapshot.contentDigest } : {}),
        ...(capabilityDigest === undefined ? {} : { capabilityDigest }),
        files,
        ...(used === undefined ? {} : { unusedFiles: files.map(entry => entry.path).filter(entry => !used.has(entry)) }),
        diagnostics: issues.map(diagnosticOf),
      },
      ...(captured.ok ? { snapshot: captured.snapshot } : {}),
      ...(capabilityDigest === undefined ? {} : { capabilityDigest }),
    };
  }

  /**
   * The draft as it stands on disk now, captured as the loader would; `undefined` when this conversation has no draft by
   * that ID. Call it inside {@link exclusive}, so no write lands between the capture and its use.
   */
  async capture(session: string, pluginId: string): Promise<DraftState | undefined> {
    if (draftPluginId(pluginId) === undefined) return undefined;
    const workspace = await this.#workspace(session, false);
    const lineageId = workspace === undefined ? undefined : (await readLineage(workspace)).get(pluginId);
    if (workspace === undefined || lineageId === undefined) return undefined;
    const root = path.join(workspace, pluginId);
    const manifest = await parsedManifest(root);
    const captured = await snapshotPluginBundle(root, { trustDomain: 'local-creator' });
    return {
      session, pluginId, lineageId,
      ...(captured.ok ? { snapshot: captured.snapshot } : {}),
      ...(manifest === undefined ? {} : { capabilityDigest: pluginCapabilityDigest(manifest) }),
    };
  }

  /**
   * Removes the conversation's workspace with every draft in it: its session has ended. Safe to repeat. A link in the
   * workspace's place is removed, never followed.
   */
  discard(session: string): Promise<void> {
    return this.exclusive(session, () => fsp.rm(path.join(this.#options.hostStorageRoot, CREATOR_STAGING_DIR, session), { recursive: true, force: true }));
  }

  #compileIssues(snapshot: PluginBundleSnapshot): readonly PluginManifestIssue[] {
    const compiled = compilePluginProfile([{ snapshot, priority: 0 }], this.#options.policy());
    // No one approves a draft: reaching Stage 5 means Stages 1–4 found nothing.
    return compiled.ok || compiled.status === 'needs_approval' ? [] : compiled.issues;
  }

  /** A draft this conversation has written; refused when it has none by that ID. */
  async #draft(session: string, pluginId: string): Promise<{ root: string; pluginId: string; lineageId: string }> {
    const workspace = await this.#workspace(session, false);
    const lineageId = workspace === undefined ? undefined : (await readLineage(workspace)).get(pluginId);
    if (workspace === undefined || lineageId === undefined) throw new DraftRefusal('not_found', `This conversation has no draft ${pluginId}`);
    return { root: path.join(workspace, pluginId), pluginId, lineageId };
  }

  /** The conversation's workspace folder, made when `create` is set; `undefined` when absent. */
  async #workspace(session: string, create: boolean): Promise<string | undefined> {
    const staging = path.join(this.#options.hostStorageRoot, CREATOR_STAGING_DIR);
    const workspace = path.join(staging, session);
    if (create) {
      if (!await ensureFolder(staging) || !await ensureFolder(workspace)) throw new Error('A Creator workspace is not a folder');
      return workspace;
    }
    for (const folder of [staging, workspace]) {
      const stats = await lstatOrMissing(folder);
      if (stats === undefined) return undefined;
      if (!stats.isDirectory()) throw new Error('A Creator workspace is not a folder');
    }
    return workspace;
  }

  /** The draft's lineage ID, made on its first write. */
  async #lineage(workspace: string, pluginId: string): Promise<string> {
    const lineage = await readLineage(workspace);
    const known = lineage.get(pluginId);
    if (known !== undefined) return known;
    const lineageId = randomUUID();
    await writeFileAtomically(path.join(workspace, LINEAGE_FILE), Buffer.from(JSON.stringify(Object.fromEntries([...lineage, [pluginId, lineageId]]))));
    return lineageId;
  }
}

/** What one workspace has counted (see {@link COUNTED_FILE}). */
interface Counted {
  readonly conversation: boolean;
  readonly previewable: boolean;
  /** Lineage IDs of the drafts that started a preview. */
  readonly previewed: readonly string[];
}

/** The workspace's counted steps; none before its first count. */
async function readCounted(workspace: string): Promise<Counted> {
  const bytes = await readRegularFile(path.join(workspace, COUNTED_FILE), PLUGIN_BUNDLE_FILE_MAX_BYTES, COUNTED_FILE)
    .catch((error: unknown) => {
      throw error instanceof DraftRefusal ? new Error('The Creator counted record is damaged') : error;
    });
  if (bytes === undefined) return { conversation: false, previewable: false, previewed: [] };
  const value: unknown = JSON.parse(utf8.decode(bytes));
  if (!isRecord(value) || typeof value.conversation !== 'boolean' || typeof value.previewable !== 'boolean'
    || !Array.isArray(value.previewed) || !value.previewed.every(entry => typeof entry === 'string') || Object.keys(value).length !== 3) {
    throw new Error('The Creator counted record is damaged');
  }
  return { conversation: value.conversation, previewable: value.previewable, previewed: value.previewed as string[] };
}

/** The lineage IDs of one workspace by plugin ID. */
async function readLineage(workspace: string): Promise<ReadonlyMap<string, string>> {
  const bytes = await readRegularFile(path.join(workspace, LINEAGE_FILE), PLUGIN_BUNDLE_FILE_MAX_BYTES, LINEAGE_FILE)
    .catch((error: unknown) => {
      // Only the Host writes this file: anything but a plain file there is a Host fault, not the agent's.
      throw error instanceof DraftRefusal ? new Error('The Creator lineage record is damaged') : error;
    });
  if (bytes === undefined) return new Map();
  const value: unknown = JSON.parse(utf8.decode(bytes));
  const entries = isRecord(value) ? Object.entries(value) : [];
  const lineage = new Map(entries.flatMap(([pluginId, lineageId]) =>
    draftPluginId(pluginId) === pluginId && typeof lineageId === 'string' ? [[pluginId, lineageId] as const] : []));
  if (!isRecord(value) || lineage.size !== entries.length) throw new Error('The Creator lineage record is damaged');
  return lineage;
}
