import { lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import type { ContentHash } from '@byok-sdk/kernel';
import { compareCodeUnits } from '@byok-sdk/runtime/internal';
import {
  CONFIGURED_SKILLS_MAX_ITEMS,
  SKILL_SELECTION_CAPABILITY,
  SkillIdSchema,
  type SkillId,
} from '@byok-sdk/wire';
import {
  SkillRegistry,
  SkillRegistryError,
  type ResolvedSkillSnapshot,
  type SkillRegistryErrorCode,
} from './daemon/skill-registry.js';

export { SKILL_SELECTION_CAPABILITY };

const MAX_SKILL_ENTRIES = 1024;
const MAX_SKILLS = CONFIGURED_SKILLS_MAX_ITEMS;

export type SkillErrorCode =
  | 'invalid_path'
  | 'symlink'
  | 'hardlink'
  | 'unsupported_file_type'
  | 'unsafe_path'
  | 'missing_entry'
  | 'frontmatter'
  | 'too_many_files'
  | 'file_too_large'
  | 'skill_too_large'
  | 'too_many_skills'
  | 'invalid_id'
  | 'changed'
  | 'io';

export interface PinnedSkill {
  readonly id: SkillId;
  readonly name: string;
  readonly description: string;
  readonly contentHash: ContentHash;
  readonly files: number;
  readonly bytes: number;
}

export class SkillError extends Error {
  readonly code: SkillErrorCode;
  readonly skillId: string | undefined;
  readonly file: string | undefined;

  constructor(
    code: SkillErrorCode,
    message: string,
    options: { readonly skillId?: string; readonly file?: string; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SkillError';
    this.code = code;
    this.skillId = options.skillId;
    this.file = options.file;
  }
}

interface PinnedRecord {
  readonly summary: PinnedSkill;
  readonly rootDir: string;
  readonly snapshot: ResolvedSkillSnapshot;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code;
}

function extractChangedFile(message: string): string | undefined {
  const match = /file changed (?:before|during) read:\s*(.+)$/u.exec(message);
  return match?.[1]?.trim() || undefined;
}

function extractQuotedPath(message: string): string | undefined {
  const matches = [...message.matchAll(/"([^"]+)"/gu)];
  const last = matches.at(-1)?.[1];
  return last && last.length > 0 ? last : undefined;
}

function mapRegistryError(error: SkillRegistryError, fallbackSkillId: string): SkillError {
  const skillId = error.skillId ?? fallbackSkillId;
  const codeMap: Record<SkillRegistryErrorCode, SkillErrorCode> = {
    invalid_config: 'invalid_path',
    invalid_skill_id: 'invalid_id',
    invalid_revision: 'io',
    path_not_absolute: 'invalid_path',
    path_not_found: 'io',
    path_unsafe: 'unsafe_path',
    symlink_forbidden: 'symlink',
    hardlink_forbidden: 'hardlink',
    unsupported_file_type: 'unsupported_file_type',
    entry_missing: 'missing_entry',
    frontmatter_invalid: 'frontmatter',
    file_count_over_cap: 'too_many_files',
    file_over_cap: 'file_too_large',
    pack_over_cap: 'skill_too_large',
    io_error: 'io',
  };

  if (error.code === 'io_error') {
    const changedFile = extractChangedFile(error.message);
    if (changedFile !== undefined) {
      return new SkillError('changed', error.message, { skillId, file: changedFile, cause: error });
    }
  }

  const mapped = codeMap[error.code];
  const needsFile =
    mapped === 'symlink'
    || mapped === 'hardlink'
    || mapped === 'unsupported_file_type'
    || mapped === 'unsafe_path'
    || mapped === 'file_too_large';
  const file = needsFile ? extractQuotedPath(error.message) : undefined;
  return new SkillError(mapped, error.message, {
    skillId,
    ...(file === undefined ? {} : { file }),
    cause: error,
  });
}

function parseSkillId(raw: string): SkillId {
  const parsed = SkillIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SkillError('invalid_id', `invalid skill id ${JSON.stringify(raw)}`, { skillId: raw });
  }
  return parsed.data;
}

function assertAbsoluteNonSymlinkDir(dirPath: string, skillId: string): string {
  if (dirPath.length === 0 || dirPath.includes('\0') || !path.isAbsolute(dirPath)) {
    throw new SkillError('invalid_path', `skill ${JSON.stringify(skillId)} path must be an absolute non-symlink directory`, {
      skillId,
      file: dirPath,
    });
  }
  // Resolve removes trailing separators so POSIX lstat does not dereference a symlinked directory path ending in "/".
  const resolved = path.resolve(dirPath);
  let stat: BigIntStats;
  try {
    stat = lstatSync(resolved, { bigint: true });
  } catch (cause) {
    throw new SkillError('io', `failed to stat skill ${JSON.stringify(skillId)} directory ${resolved}`, {
      skillId,
      file: resolved,
      cause,
    });
  }
  if (stat.isSymbolicLink()) {
    throw new SkillError('symlink', `skill ${JSON.stringify(skillId)} path must not be a symbolic link`, {
      skillId,
      file: resolved,
    });
  }
  if (!stat.isDirectory()) {
    throw new SkillError('invalid_path', `skill ${JSON.stringify(skillId)} path must be an absolute non-symlink directory`, {
      skillId,
      file: resolved,
    });
  }
  return resolved;
}

function pinSingleDirectory(id: SkillId, dirPath: string): PinnedRecord {
  const resolved = assertAbsoluteNonSymlinkDir(dirPath, id);
  let snapshot: ResolvedSkillSnapshot;
  try {
    const registry = new SkillRegistry({ [id]: { path: resolved } });
    const entry = registry.snapshot().skills.get(id);
    if (entry === undefined) {
      throw new SkillError('io', `skill ${JSON.stringify(id)} did not resolve`, { skillId: id });
    }
    snapshot = entry;
  } catch (error) {
    if (error instanceof SkillError) throw error;
    if (error instanceof SkillRegistryError) throw mapRegistryError(error, id);
    throw new SkillError('io', `failed to pin skill ${JSON.stringify(id)}`, { skillId: id, cause: error });
  }
  const bytes = snapshot.files.reduce((sum, file) => sum + file.bytes, 0);
  return Object.freeze({
    rootDir: snapshot.rootDir,
    snapshot,
    summary: Object.freeze({
      id: snapshot.id,
      name: snapshot.name,
      description: snapshot.description,
      contentHash: snapshot.contentHash,
      files: snapshot.files.length,
      bytes,
    }),
  });
}

/**
 * Device-local library of pinned `agentskills.io` skill directories.
 * Wraps `SkillRegistry` and `local-skill.ts` without changing the `0.57.1`
 * on-disk layout or `skillPackContentHashInput` digest format.
 */
export class Skills {
  private readonly records = new Map<string, PinnedRecord>();

  /** Scans immediate subdirectories of `root`, pinning each directory name as a `SkillId`. */
  static fromRoot(root: string): Skills {
    const resolvedRoot = assertAbsoluteNonSymlinkDir(root, root);
    let realRoot: string;
    let names: string[];
    try {
      realRoot = realpathSync.native(resolvedRoot);
      names = readdirSync(realRoot).sort(compareCodeUnits);
    } catch (cause) {
      throw new SkillError('io', `failed to read skills root ${resolvedRoot}`, {
        skillId: resolvedRoot,
        cause,
      });
    }
    if (names.length > MAX_SKILL_ENTRIES) {
      throw new SkillError('too_many_skills', `skill root exceeds ${MAX_SKILL_ENTRIES} entries`);
    }

    const skills = new Skills();
    for (const name of names) {
      const childPath = path.join(realRoot, name);
      let stat: BigIntStats;
      try {
        stat = lstatSync(childPath, { bigint: true });
      } catch (cause) {
        if (isErrno(cause, 'ENOENT')) {
          throw new SkillError('changed', `skill ${JSON.stringify(name)} changed while scanning root`, {
            skillId: name,
            file: name,
            cause,
          });
        }
        throw new SkillError('io', `failed to stat skill entry ${JSON.stringify(name)}`, {
          skillId: name,
          cause,
        });
      }
      if (stat.isSymbolicLink()) {
        throw new SkillError('symlink', `skill root contains symbolic link ${JSON.stringify(name)}`, {
          skillId: name,
          file: name,
        });
      }
      if (!stat.isDirectory()) {
        throw new SkillError('unsupported_file_type', `skill root contains non-directory entry ${JSON.stringify(name)}`, {
          skillId: name,
          file: name,
        });
      }
      const id = parseSkillId(name);
      skills.pin(id, childPath);
    }
    return skills;
  }

  /** Validates, hashes, and pins one local skill directory under `id`, replacing any prior pin with the same `id`. */
  pin(id: SkillId | string, dirPath: string): PinnedSkill {
    const validId = parseSkillId(id);
    const record = pinSingleDirectory(validId, dirPath);
    if (!this.records.has(validId) && this.records.size >= MAX_SKILLS) {
      throw new SkillError('too_many_skills', `skill library exceeds the limit of ${MAX_SKILLS} skills`);
    }
    this.records.set(validId, record);
    return record.summary;
  }

  /** Removes a pinned skill by `id`. Returns `true` when a pin existed. */
  remove(id: SkillId | string): boolean {
    return this.records.delete(id);
  }

  contains(id: SkillId | string): boolean {
    return this.records.has(id);
  }

  list(): readonly PinnedSkill[] {
    return [...this.records.keys()]
      .sort(compareCodeUnits)
      .map((key) => this.records.get(key)!.summary);
  }

  /** Returns the underlying `SkillRegistry` snapshot for existing `0.57.1` consumers. */
  snapshot(): ReadonlyMap<SkillId, ResolvedSkillSnapshot> {
    const map = new Map<SkillId, ResolvedSkillSnapshot>();
    for (const key of [...this.records.keys()].sort(compareCodeUnits)) {
      const record = this.records.get(key)!;
      map.set(record.snapshot.id, record.snapshot);
    }
    return map;
  }
}
