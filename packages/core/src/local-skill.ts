/**
 * The rules of a skill folder: safe relative paths, size limits, the content
 * hash and the `SKILL.md` frontmatter. The local skill library of the daemon
 * and a Host that reads skill folders apply the same ones. Core has no `node:`
 * import and no crypto here, so a caller supplies the hash it observed.
 */
import type { ContentHash } from './blob.js';
import { ByokCoreError } from './errors.js';

export const SKILL_PACK_MANIFEST_SCHEMA_ID = 'byok-skill-pack-v1';

/**
 * Pack names: lowercase, starting alphanumeric — the same shape
 * `OBJECT_KEY_PREFIX_PATTERN` accepts per segment, for the same reason. A pack
 * name becomes a directory name on a real device filesystem, so the accepted
 * set is the one that reaches disk spelled exactly as declared: no case folding
 * to collide over, no separator, no leading dot, nothing needing escaping.
 */
export const SKILL_PACK_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const SKILL_PACK_NAME_MAX_LENGTH = 64;
export const SKILL_PACK_DESCRIPTION_MAX_LENGTH = 1024;

/**
 * Relative POSIX paths only: slash-joined segments of alphanumerics, `.`, `_`
 * and `-`, each STARTING with an alphanumeric or `_` (so Python's
 * `__init__.py` passes, #2896).
 *
 * That single "never starts with `.` or `-`" rule is what closes the traversal
 * class rather than a blocklist of spellings: `..` cannot match (a segment may
 * not begin with `.`), an option-like segment cannot match (no leading `-`), an absolute path cannot match (no leading slash), an
 * empty segment cannot match (`a//b`), a Windows drive or UNC path cannot match
 * (no `:`, no `\`), a home-relative path cannot match (no `~`), and a dotfile
 * cannot match either. A blocklist would have to anticipate every encoding of
 * the same idea; this allowlist has nothing to anticipate.
 */
export const SKILL_PACK_FILE_PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
export const SKILL_PACK_FILE_PATH_MAX_LENGTH = 200;

/** The entry file every pack must carry, spelled as `agentskills.io` spells it. */
export const SKILL_PACK_ENTRY_PATH = 'SKILL.md';

/** Per-file ceiling, measured in BYTES over the observed content — never in characters. */
export const SKILL_PACK_FILE_MAX_BYTES = 262_144;
/**
 * Whole-pack ceiling, over the sum of the observed file sizes. 4 MiB and 128
 * files hold Anthropic's published office skills (xlsx, docx, pptx: about
 * 1.2 MB and 53 to 61 files each, with their OOXML schemas) with room to spare
 * (owner decision 2026-12-08, #2896).
 */
export const SKILL_PACK_MAX_BYTES = 4_194_304;
export const SKILL_PACK_MAX_FILES = 128;

/** One file of a skill: where it goes, what it must hash to, and how big it is. */
export interface SkillPackFile {
  readonly path: string;
  readonly contentHash: ContentHash;
  readonly byteSize: number;
}

/**
 * The exact bytes `manifest.contentHash` is the sha256 of.
 *
 * Written out here, in core, because both ends have to agree on it and neither
 * end may derive its own version: the publisher hashes this string to mint the
 * address, the installer hashes it again to verify what it fetched, and a
 * disagreement between the two would make every install either falsely
 * accepted or unconditionally rejected. Newline-delimited and terminated so no
 * field's content can be shifted into the next field's position, and the file
 * rows are sorted by path so two publishers that enumerate a directory in
 * different orders still mint the same address.
 */
export function skillPackContentHashInput(manifest: {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly files: readonly SkillPackFile[];
}): string {
  const rows = [...manifest.files]
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((file) => `${file.path}\n${file.contentHash as string}\n${file.byteSize}\n`);
  return [
    `${SKILL_PACK_MANIFEST_SCHEMA_ID}\n`,
    `${manifest.name}\n`,
    `${manifest.version}\n`,
    `${manifest.description.length}\n`,
    `${manifest.description}\n`,
    `${manifest.files.length}\n`,
    ...rows,
  ].join('');
}

/** Every way a pack can be refused. One name per declared limit — see {@link SkillPackCheck}. */
export const SKILL_PACK_REJECTIONS = [
  'path-unsafe',
  'duplicate-path',
  'entry-missing',
  'file-count-over-cap',
  'file-over-cap',
  'pack-over-cap',
  'size-mismatch',
  'hash-mismatch',
  'name-mismatch',
] as const;
export type SkillPackRejection = (typeof SKILL_PACK_REJECTIONS)[number];

/**
 * Outcome of a check. `bytes` is the measured total on the accept path so a
 * caller can record what it admitted; a rejection always names WHICH limit
 * fired, because "the pack was rejected" is not an operable message.
 */
export type SkillPackCheck =
  | { readonly ok: true; readonly bytes: number }
  | { readonly ok: false; readonly reason: SkillPackRejection; readonly detail: string };

/** Non-throwing path-safety predicate — the one authority on what a pack may name. */
export function isSkillPackPathSafe(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= SKILL_PACK_FILE_PATH_MAX_LENGTH &&
    SKILL_PACK_FILE_PATH_PATTERN.test(path)
  );
}

/** What an installer actually measured for one file, as opposed to what the manifest declared. */
export interface ObservedSkillPackFile {
  readonly byteSize: number;
  readonly contentHash: ContentHash;
}

/**
 * The byte-level limits, evaluated against what was actually fetched.
 *
 * The asymmetry with {@link checkSkillPackManifest} is the point: the declared
 * size is a claim by the publisher and the observed size is a fact about the
 * bytes on the device, so the cap is enforced on the OBSERVED value. A check
 * that only ever measured the declaration would pass a 4 KiB manifest row
 * attached to a 40 MiB response.
 */
export function checkSkillPackFileContent(
  declared: SkillPackFile,
  observed: ObservedSkillPackFile,
): SkillPackCheck {
  if (!isSkillPackPathSafe(declared.path)) {
    return { ok: false, reason: 'path-unsafe', detail: `${JSON.stringify(declared.path)} is not a safe relative path.` };
  }
  if (observed.byteSize > SKILL_PACK_FILE_MAX_BYTES) {
    return {
      ok: false,
      reason: 'file-over-cap',
      detail: `${JSON.stringify(declared.path)} delivered ${observed.byteSize} bytes, over the ${SKILL_PACK_FILE_MAX_BYTES} byte per-file limit.`,
    };
  }
  if (observed.byteSize !== declared.byteSize) {
    return {
      ok: false,
      reason: 'size-mismatch',
      detail: `${JSON.stringify(declared.path)} declared ${declared.byteSize} bytes and delivered ${observed.byteSize}.`,
    };
  }
  if ((observed.contentHash as string) !== (declared.contentHash as string)) {
    return {
      ok: false,
      reason: 'hash-mismatch',
      detail: `${JSON.stringify(declared.path)} declared ${declared.contentHash as string} and delivered ${observed.contentHash as string}.`,
    };
  }
  return { ok: true, bytes: observed.byteSize };
}

/**
 * `SKILL.md` frontmatter, in the `agentskills.io` shape: `name` and
 * `description`, both required, and an optional `license`.
 *
 * The allowlist is the whole contract. `allowed-tools`, `hooks` and friends are
 * real fields in other skill dialects and every one of them widens what a pack
 * can ask a runtime to do; a parser that merely IGNORED them would still let a
 * pack ship them to a host that does not. `license` only names the terms the
 * pack is shared under (published skills such as Anthropic's carry it), so it
 * asks nothing of a runtime and is allowed (#2896).
 */
export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly license?: string;
}

/** The only frontmatter keys a pack may declare. */
export const SKILL_FRONTMATTER_FIELDS = ['name', 'description', 'license'] as const;

/** The other public `agentskills.io` fields: a local skill may have them, and they are cut out of its entry. */
const REMOVED_LOCAL_FIELDS: readonly string[] = ['compatibility', 'metadata', 'allowed-tools'];

/** A local skill's `SKILL.md` as a runtime may read it. */
export interface LocalSkillEntry {
  readonly frontmatter: SkillFrontmatter;
  /** The entry without the removed fields; the input itself when it has none. */
  readonly entryText: string;
}

const FRONTMATTER_DELIMITER = '---';
const FRONTMATTER_LINE_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/;

/**
 * A plain, single-quoted or double-quoted scalar on one line. Inside double
 * quotes only `\"` and `\\` are escapes (as YAML writes a quote or a
 * backslash there, #2896); inside single quotes `''` is a quote. Any other
 * escape, or a quote left unescaped, makes the value unusable.
 */
function unquote(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === "'" && last === "'") {
      const inner = trimmed.slice(1, -1);
      return inner.replaceAll("''", '').includes("'") ? undefined : inner.replaceAll("''", "'");
    }
    if (first === '"' && last === '"') {
      const inner = trimmed.slice(1, -1);
      let out = '';
      for (let index = 0; index < inner.length; index += 1) {
        const char = inner[index]!;
        if (char === '"') return undefined;
        if (char !== '\\') {
          out += char;
          continue;
        }
        const next = inner[index + 1];
        if (next !== '"' && next !== '\\') return undefined;
        out += next;
        index += 1;
      }
      return out;
    }
  }
  return trimmed;
}

/**
 * Parses and validates a `SKILL.md`'s frontmatter block.
 *
 * Deliberately not a YAML engine: this is a closed three-key grammar, and the
 * whole reason to hand-write it is that a general parser would happily accept
 * anchors, aliases, nested maps, multi-document streams and block scalars —
 * every one of which is a way to express something this format has decided not
 * to have. Anything outside the grammar is a rejection, never a skipped line.
 *
 * @throws {ByokCoreError} code `skill_pack_frontmatter_invalid`.
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  return parseEntry(text, []).frontmatter;
}

/**
 * {@link parseSkillFrontmatter} for a skill folder on the user's own device,
 * which may also declare `compatibility`, `metadata` and `allowed-tools`.
 * A runtime reads `SKILL.md` itself and would act on `allowed-tools`, so a
 * caller hands on `entryText`, which has none of them, never the original.
 *
 * @throws {ByokCoreError} code `skill_pack_frontmatter_invalid`.
 */
export function parseLocalSkillEntry(text: string): LocalSkillEntry {
  return parseEntry(text, REMOVED_LOCAL_FIELDS);
}

function parseEntry(text: string, removable: readonly string[]): LocalSkillEntry {
  const reject = (message: string): never => {
    throw new ByokCoreError('skill_pack_frontmatter_invalid', message);
  };

  const lines = text.split('\n');
  if (lines[0]?.trimEnd() !== FRONTMATTER_DELIMITER) {
    reject(`A skill file must open with a ${FRONTMATTER_DELIMITER} frontmatter delimiter.`);
  }
  const closing = lines.findIndex((line, index) => index > 0 && line.trimEnd() === FRONTMATTER_DELIMITER);
  if (closing < 0) reject(`The frontmatter block is not closed by a ${FRONTMATTER_DELIMITER} line.`);

  const fields = new Map<string, string>();
  const removed = new Set<string>();
  const kept: string[] = [];
  let removing = false;
  for (const line of lines.slice(1, closing)) {
    if (line.trim().length === 0) continue;
    // The nested lines of a removed field go with it.
    if (removing && /^[ \t]/.test(line)) continue;
    const match = FRONTMATTER_LINE_PATTERN.exec(line);
    if (match === null) reject(`Frontmatter line ${JSON.stringify(line)} is not a \`key: value\` pair.`);
    const key = match![1]!;
    removing = removable.includes(key);
    if (removing) {
      if (removed.has(key)) reject(`Frontmatter key ${JSON.stringify(key)} is declared twice.`);
      removed.add(key);
      continue;
    }
    if (!(SKILL_FRONTMATTER_FIELDS as readonly string[]).includes(key)) {
      reject(
        `Frontmatter key ${JSON.stringify(key)} is not one of ${SKILL_FRONTMATTER_FIELDS.join(', ')}; a skill declares no tools, hooks, or environment.`,
      );
    }
    if (fields.has(key)) reject(`Frontmatter key ${JSON.stringify(key)} is declared twice.`);
    const value = unquote(match![2]!);
    if (value === undefined || value.length === 0) {
      reject(`Frontmatter key ${JSON.stringify(key)} has no usable value.`);
    }
    fields.set(key, value!);
    kept.push(line);
  }

  const name = fields.get('name');
  const description = fields.get('description');
  if (name === undefined) reject('Frontmatter is missing `name`.');
  if (description === undefined) reject('Frontmatter is missing `description`.');
  if (name!.length > SKILL_PACK_NAME_MAX_LENGTH || !SKILL_PACK_NAME_PATTERN.test(name!)) {
    reject(
      `Frontmatter \`name\` must match ${SKILL_PACK_NAME_PATTERN.source} and be at most ${SKILL_PACK_NAME_MAX_LENGTH} characters.`,
    );
  }
  if (description!.length > SKILL_PACK_DESCRIPTION_MAX_LENGTH) {
    reject(`Frontmatter \`description\` exceeds ${SKILL_PACK_DESCRIPTION_MAX_LENGTH} characters.`);
  }
  const license = fields.get('license');
  return {
    frontmatter: { name: name!, description: description!, ...(license === undefined ? {} : { license }) },
    entryText: removed.size === 0 ? text : [lines[0], ...kept, ...lines.slice(closing)].join('\n'),
  };
}

