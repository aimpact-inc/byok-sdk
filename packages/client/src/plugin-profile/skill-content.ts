import path from 'node:path';
import {
  isSkillPackPathSafe, parseSkillFrontmatter, SKILL_FRONTMATTER_FIELDS, SKILL_PACK_ENTRY_PATH,
} from '@byok-sdk/core';
import type { PluginSkillDeclaration } from '@byok-sdk/protocol/plugin-manifest';
import { pointerOf, type PluginIssueSink } from './issues.js';

/**
 * A plugin Skill is plain text (manifest proposal D4). A coding runtime would
 * run a script shipped beside `SKILL.md` with its own command tools, outside
 * the plugin runner's isolation, so work that needs code belongs in a toolset
 * operation.
 */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.txt', '.csv', '.json']);
const FRONTMATTER_FIELDS: ReadonlySet<string> = new Set(SKILL_FRONTMATTER_FIELDS);
/** A `key:` line as `parseSkillFrontmatter` reads one. */
const FRONTMATTER_KEY = /^([A-Za-z][A-Za-z0-9_-]*):/u;
const FRONTMATTER_DELIMITER = '---';
// Decodes as the daemon's Skill registry does, so both accept the same SKILL.md.
const decoder = new TextDecoder('utf-8', { fatal: true });

function hasShebang(bytes: Uint8Array): boolean {
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  return bytes[start] === 0x23 && bytes[start + 1] === 0x21;
}

/** Keys outside {@link SKILL_FRONTMATTER_FIELDS}; only names why `parseSkillFrontmatter` refused the text. */
function forbiddenFields(text: string): string[] {
  const lines = text.split('\n');
  if (lines[0]?.trimEnd() !== FRONTMATTER_DELIMITER) return [];
  const closing = lines.findIndex((line, index) => index > 0 && line.trimEnd() === FRONTMATTER_DELIMITER);
  if (closing < 0) return [];
  return lines.slice(1, closing)
    .map(line => FRONTMATTER_KEY.exec(line)?.[1])
    .filter((key): key is string => key !== undefined && !FRONTMATTER_FIELDS.has(key));
}

/**
 * Check one declared Skill in a snapshot. A folder Skill is every snapshot
 * file under the folder, whatever else declared it, because the daemon loads
 * the whole folder. Each file must be a `.md`, `.txt`, `.csv` or `.json`
 * file that does not start with `#!`, at a path the daemon's Skill registry
 * accepts. `SKILL.md` must exist, and `parseSkillFrontmatter` must accept it:
 * a key outside {@link SKILL_FRONTMATTER_FIELDS} is reported as
 * `skill_frontmatter_forbidden_field`, any other refusal, like other plugin
 * files whose content has the wrong shape, as `manifest_invalid_schema`.
 */
export function checkPluginSkill(
  sink: PluginIssueSink, files: ReadonlyMap<string, Uint8Array>, skill: PluginSkillDeclaration, index: number,
): void {
  const pointer = pointerOf('skills', index);
  const pathPointer = pointerOf('skills', index, 'path');
  const declared = skill.path.slice(2);
  const single = files.has(declared);
  if (single && path.posix.basename(declared) !== SKILL_PACK_ENTRY_PATH) {
    sink.add('manifest_unresolved_reference', pathPointer, `must name a ${SKILL_PACK_ENTRY_PATH} file or a Skill folder`);
    return;
  }
  const root = single ? path.posix.dirname(declared) : declared;
  const entry = single ? declared : `${declared}/${SKILL_PACK_ENTRY_PATH}`;
  const members = single ? [declared] : [...files.keys()].filter(file => file.startsWith(`${declared}/`));
  for (const file of members) {
    if (!isSkillPackPathSafe(path.posix.relative(root, file))) {
      sink.add('manifest_path_escape', pathPointer, `${file} is not a path a Skill can hold`);
    } else if (!TEXT_EXTENSIONS.has(path.posix.extname(file))) {
      sink.add('skill_executable_forbidden', pointer, `${file} is not a .md, .txt, .csv or .json file`);
    } else if (hasShebang(files.get(file)!)) {
      sink.add('skill_executable_forbidden', pointer, `${file} starts with #!`);
    }
  }

  const bytes = files.get(entry);
  if (bytes === undefined) {
    sink.add('manifest_unresolved_reference', pathPointer, `${declared} has no ${SKILL_PACK_ENTRY_PATH}`);
    return;
  }
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    sink.add('manifest_invalid_schema', pointer, `${entry} is not UTF-8 text`);
    return;
  }
  try {
    parseSkillFrontmatter(text);
  } catch (error) {
    const forbidden = forbiddenFields(text);
    for (const field of forbidden) {
      sink.add('skill_frontmatter_forbidden_field', pointer,
        `${entry} declares "${field}"; Skill frontmatter holds only ${SKILL_FRONTMATTER_FIELDS.join(', ')}`);
    }
    if (forbidden.length === 0) sink.add('manifest_invalid_schema', pointer, `${entry}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
