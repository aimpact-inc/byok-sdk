/**
 * The rules of a skill folder: safe relative paths, size limits, the content
 * hash and the `SKILL.md` frontmatter. The local skill library of the daemon
 * and a Host that reads skill folders apply the same ones. Core has no `node:`
 * import and no crypto here, so a caller supplies the hash it observed.
 */
import type { ContentHash } from '@byok-sdk/kernel';
import { ByokCoreError } from '@byok-sdk/kernel';

/** Domain of the content hash. It is part of every stored `contentHash`, so it keeps its name. */
const SKILL_CONTENT_HASH_DOMAIN = 'byok-skill-pack-v1';

/** Skill names: lowercase, starting alphanumeric, no separator and nothing that needs escaping. */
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

/** The entry file every skill must have, spelled as `agentskills.io` spells it. */
export const SKILL_PACK_ENTRY_PATH = 'SKILL.md';

/** Per-file ceiling, measured in BYTES over the observed content — never in characters. */
export const SKILL_PACK_FILE_MAX_BYTES = 262_144;
/**
 * Whole-skill ceiling, over the sum of the observed file sizes. 4 MiB and 128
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
 * The exact bytes a skill's content hash is the sha256 of. Newline-delimited
 * and terminated so no field's content can be shifted into the next field's
 * position; the file rows are sorted by path, so the order in which a caller
 * lists a directory does not matter.
 */
export function skillPackContentHashInput(skill: {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly files: readonly SkillPackFile[];
}): string {
  const rows = [...skill.files]
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((file) => `${file.path}\n${file.contentHash as string}\n${file.byteSize}\n`);
  return [
    `${SKILL_CONTENT_HASH_DOMAIN}\n`,
    `${skill.name}\n`,
    `${skill.version}\n`,
    `${skill.description.length}\n`,
    `${skill.description}\n`,
    `${skill.files.length}\n`,
    ...rows,
  ].join('');
}

/** Outcome of a check. A rejection names which limit fired. */
export type SkillPackCheck =
  | { readonly ok: true; readonly bytes: number }
  | {
      readonly ok: false;
      readonly reason: 'path-unsafe' | 'file-over-cap' | 'size-mismatch' | 'hash-mismatch';
      readonly detail: string;
    };

/** Non-throwing path-safety predicate — the one authority on what a skill may name. */
export function isSkillPackPathSafe(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= SKILL_PACK_FILE_PATH_MAX_LENGTH &&
    SKILL_PACK_FILE_PATH_PATTERN.test(path)
  );
}

/** What a reader measured for one file, as opposed to what was recorded for it. */
export interface ObservedSkillPackFile {
  readonly byteSize: number;
  readonly contentHash: ContentHash;
}

/** The byte-level limits. The cap applies to the observed size, never to the declared one. */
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
 * `description`, both required, and an optional `license`, which only names
 * the terms and asks nothing of a runtime.
 */
export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly license?: string;
}

/** The frontmatter keys that reach a runtime. */
export const SKILL_FRONTMATTER_FIELDS = ['name', 'description', 'license'] as const;

/** Only `description` and `license` accept bounded YAML 1.2 block scalars (`>`, `>-`, `>+`, `|`, `|-`, `|+`). */
const BLOCK_SCALAR_FIELDS = new Set<string>(['description', 'license']);
const BLOCK_SCALAR_HEADERS = new Set<string>(['>', '>-', '>+', '|', '|-', '|+']);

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

function parseBlockScalar(
  key: string,
  header: string,
  lines: readonly string[],
  startIndex: number,
  closing: number,
  reject: (message: string) => never,
): { readonly value: string; readonly endIndex: number } {
  if (!BLOCK_SCALAR_HEADERS.has(header)) {
    reject(`Frontmatter key ${JSON.stringify(key)} has unsupported block scalar header ${JSON.stringify(header)}.`);
  }
  const folded = header.startsWith('>');
  const chomp = header.length === 2 ? header[1] : '';

  let blockIndent: number | undefined;
  const items: (string | null)[] = [];
  let pendingBlanks = 0;
  let lastContentEnd = startIndex;
  let index = startIndex;

  while (index < closing) {
    const raw = lines[index]!;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.includes('\r') || line.includes('\0')) {
      reject(`Frontmatter key ${JSON.stringify(key)} block scalar contains an invalid control character.`);
    }
    if (line.startsWith('\t')) {
      reject(`Frontmatter key ${JSON.stringify(key)} block scalar must not be indented with tabs.`);
    }
    if (line.trim().length === 0) {
      pendingBlanks += 1;
      index += 1;
      continue;
    }
    let indent = 0;
    while (indent < line.length && line[indent] === ' ') indent += 1;
    if (indent === 0) break;
    if (blockIndent === undefined) blockIndent = indent;
    else if (indent < blockIndent) {
      reject(`Frontmatter key ${JSON.stringify(key)} block scalar has inconsistent indentation.`);
    }
    for (let b = 0; b < pendingBlanks; b += 1) items.push(null);
    pendingBlanks = 0;
    items.push(line.slice(blockIndent));
    index += 1;
    lastContentEnd = index;
  }

  if (items.length === 0) {
    reject(`Frontmatter key ${JSON.stringify(key)} block scalar must not be empty.`);
  }

  let out = '';
  if (folded) {
    let blanks = 0;
    let prevMore: boolean | undefined;
    for (const item of items) {
      if (item === null) {
        blanks += 1;
        continue;
      }
      const nextMore = item.startsWith(' ') || item.startsWith('\t');
      if (prevMore !== undefined) {
        if (blanks === 0) out += !prevMore && !nextMore ? ' ' : '\n';
        else out += '\n'.repeat(!prevMore && !nextMore ? blanks : blanks + 1);
      }
      out += item;
      prevMore = nextMore;
      blanks = 0;
    }
  } else {
    for (let i = 0; i < items.length; i += 1) {
      if (i > 0) out += '\n';
      const item = items[i];
      if (item !== null) out += item;
    }
  }

  let endIndex = lastContentEnd;
  if (chomp === '') out += '\n';
  else if (chomp === '+') {
    out += '\n'.repeat(1 + pendingBlanks);
    endIndex = lastContentEnd + pendingBlanks;
  }

  if (out.trim().length === 0) {
    reject(`Frontmatter key ${JSON.stringify(key)} block scalar must not be empty.`);
  }
  return { value: out, endIndex };
}

/**
 * Parses and validates the `SKILL.md` of a skill folder on the user's device.
 *
 * Deliberately not a YAML engine: this closed grammar accepts single-line
 * scalars plus strictly bounded YAML 1.2 folded/literal block scalars (`>`,
 * `>-`, `>+`, `|`, `|-`, `|+`) for `description` and `license`. Anchors,
 * aliases, tags, nested maps, and multi-document streams remain rejected
 * rather than skipped. The three other public fields (`compatibility`,
 * `metadata`, `allowed-tools`) may be declared; a runtime reads `SKILL.md`
 * itself and would act on `allowed-tools`, so a caller hands on `entryText`,
 * which has none of them, never the original.
 *
 * @throws {ByokCoreError} code `skill_pack_frontmatter_invalid`.
 */
export function parseLocalSkillEntry(text: string): LocalSkillEntry {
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
  let index = 1;
  while (index < closing) {
    const line = lines[index]!;
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    // The nested lines of a removed field go with it.
    if (removing && /^[ \t]/.test(line)) {
      index += 1;
      continue;
    }
    const match = FRONTMATTER_LINE_PATTERN.exec(line);
    if (match === null) reject(`Frontmatter line ${JSON.stringify(line)} is not a \`key: value\` pair.`);
    const key = match![1]!;
    removing = REMOVED_LOCAL_FIELDS.includes(key);
    if (removing) {
      if (removed.has(key)) reject(`Frontmatter key ${JSON.stringify(key)} is declared twice.`);
      removed.add(key);
      index += 1;
      continue;
    }
    if (!(SKILL_FRONTMATTER_FIELDS as readonly string[]).includes(key)) {
      reject(
        `Frontmatter key ${JSON.stringify(key)} is not one of ${SKILL_FRONTMATTER_FIELDS.join(', ')}; a skill declares no tools, hooks, or environment.`,
      );
    }
    if (fields.has(key)) reject(`Frontmatter key ${JSON.stringify(key)} is declared twice.`);
    const rawValue = match![2]!;
    const trimmedValue = rawValue.trim();
    if (trimmedValue.startsWith('>') || trimmedValue.startsWith('|')) {
      if (!BLOCK_SCALAR_FIELDS.has(key)) {
        reject(`Frontmatter key ${JSON.stringify(key)} does not allow block scalars.`);
      }
      const scalar = parseBlockScalar(key, trimmedValue, lines, index + 1, closing, reject);
      fields.set(key, scalar.value);
      kept.push(...lines.slice(index, scalar.endIndex));
      index = scalar.endIndex;
      continue;
    }
    const value = unquote(rawValue);
    if (value === undefined || value.length === 0) {
      reject(`Frontmatter key ${JSON.stringify(key)} has no usable value.`);
    }
    fields.set(key, value!);
    kept.push(line);
    index += 1;
  }

  const name = fields.get('name');
  const description = fields.get('description');
  if (name === undefined) reject('Frontmatter is missing `name`.');
  if (description === undefined || description.trim().length === 0) reject('Frontmatter is missing `description`.');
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
