// The next release, one file per change (#2928).
//
// Every PR writes its release notes into files of its own, so two PRs never
// edit the same lines and merging one never conflicts another:
//
// - `docs/changelog.d/<name>.<category>.md`: one or more `- ` CHANGELOG
//   entries. <category> is one of CATEGORIES.
// - `docs/releases/next/<name>.md`: Host upgrade steps, one or more `## `
//   sections.
// - `docs/releases/next/<name>.json`: an array of upgrade-manifest entries
//   (docs/upgrade-manifest.md). Their migration may point at a
//   `docs/releases/next/<name>.md#<anchor>` section.
//
// <name> is the issue number or a lowercase slug. CHANGELOG.md, the shipped
// upgrade-manifest.json and the Host upgrade checklist change only in the
// release preparation, where `assemble` writes them from these files and
// deletes the files. The same layout as repo-harness's docs/changelog.d (#2660).

import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const CHANGELOG = 'CHANGELOG.md';
export const CHANGELOG_DIR = 'docs/changelog.d';
export const NEXT_DIR = 'docs/releases/next';
/** The one file of each directory that is not a fragment; git keeps the directory through it. */
export const KEPT_FILE = 'README.md';
export const CATEGORIES = ['breaking', 'added', 'changed', 'fixed', 'removed'];
const NAME = '[a-z0-9][a-z0-9-]*';
const CHANGELOG_FRAGMENT = new RegExp(`^(${NAME})\\.([a-z]+)\\.md$`);
const NEXT_FRAGMENT = new RegExp(`^(${NAME})\\.(md|json)$`);
const RELEASE_HEADING = /^## \d+\.\d+\.\d+/m;

const byName = (left, right) => left.name.localeCompare(right.name, 'en', { numeric: true });

function names(root, dir) {
  const absolute = path.join(root, dir);
  return existsSync(absolute) ? readdirSync(absolute).filter((name) => name !== KEPT_FILE).sort() : [];
}

/**
 * Every fragment of the next release, parsed. `errors` names each file that
 * does not follow its form; a file with an error is left out of the lists.
 */
export function readNext(root) {
  const errors = [];
  const changelog = [];
  const host = [];
  const manifest = [];
  for (const file of names(root, CHANGELOG_DIR)) {
    const relative = `${CHANGELOG_DIR}/${file}`;
    const match = CHANGELOG_FRAGMENT.exec(file);
    if (!match || !CATEGORIES.includes(match[2])) {
      errors.push(`${relative}: a CHANGELOG fragment is ${CHANGELOG_DIR}/<issue or slug>.<category>.md, <category> one of ${CATEGORIES.join(', ')}`);
      continue;
    }
    const block = readFileSync(path.join(root, relative), 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const other = block.split('\n').find((line) => !line.startsWith('- '));
    if (block === '' || other !== undefined) {
      errors.push(`${relative}: holds only "- " entry lines${other === undefined ? '' : `, not ${JSON.stringify(other.slice(0, 80))}`}`);
      continue;
    }
    changelog.push({ path: relative, name: match[1], category: match[2], block });
  }
  for (const file of names(root, NEXT_DIR)) {
    const relative = `${NEXT_DIR}/${file}`;
    const match = NEXT_FRAGMENT.exec(file);
    if (!match) {
      errors.push(`${relative}: a next-release file is ${NEXT_DIR}/<issue or slug>.md (Host steps) or .json (manifest entries)`);
      continue;
    }
    const text = readFileSync(path.join(root, relative), 'utf8').replace(/\r\n/g, '\n');
    if (match[2] === 'md') {
      if (!text.startsWith('## ') || /^# /m.test(text)) {
        errors.push(`${relative}: Host steps start with a "## " section and have no "# " heading`);
        continue;
      }
      host.push({ path: relative, name: match[1], text: `${text.replace(/\n+$/, '')}\n` });
      continue;
    }
    let entries;
    try {
      entries = JSON.parse(text);
    } catch (error) {
      errors.push(`${relative}: not JSON (${error.message})`);
      continue;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      errors.push(`${relative}: holds a non-empty array of upgrade-manifest entries`);
      continue;
    }
    manifest.push({ path: relative, name: match[1], entries });
  }
  return { errors, changelog: changelog.sort(byName), host: host.sort(byName), manifest: manifest.sort(byName) };
}

/** The upgrade-manifest entries written for the next release, in file order. */
export function pendingEntries(root) {
  return readNext(root).manifest.flatMap((fragment) => fragment.entries);
}

/** True when the tree holds any fragment for the next release. */
export function hasFragments(root) {
  return names(root, CHANGELOG_DIR).length > 0 || names(root, NEXT_DIR).length > 0;
}

/**
 * Rules that hold between releases: every fragment parses, the Host steps
 * share no heading (one checklist holds them all), and CHANGELOG.md has no
 * section above the newest release, because entries live in fragments.
 */
export function checkNext(root, anchorsOf) {
  const { errors, host } = readNext(root);
  const owner = new Map();
  for (const fragment of host) {
    for (const anchor of anchorsOf(fragment.text)) {
      if (owner.has(anchor)) errors.push(`${fragment.path}: heading #${anchor} is also in ${owner.get(anchor)}; one Host upgrade checklist holds both`);
      else owner.set(anchor, fragment.path);
    }
  }
  const changelog = path.join(root, CHANGELOG);
  if (existsSync(changelog)) {
    const text = readFileSync(changelog, 'utf8');
    const first = RELEASE_HEADING.exec(text)?.index ?? text.length;
    if (/^## /m.test(text.slice(0, first))) {
      errors.push(`${CHANGELOG}: a section above the newest release; write the entry in ${CHANGELOG_DIR}/<issue or slug>.<category>.md`);
    }
  }
  return errors;
}

const NEXT_LINK = new RegExp(`${NEXT_DIR.replaceAll('/', '\\/')}\\/${NAME}\\.md#`, 'g');

// A code block or code span, which stays as it is, or the target of a link.
const CODE_OR_TARGET = /(```[\s\S]*?```|`[^`\n]*`)|\]\(([^()\s]+)/g;

/**
 * The links of a note as they read in the checklist, which is one directory
 * above the note. A link to a note points into the checklist, which holds all of
 * them.
 */
function relocateLinks(text, notes, anchorsOf) {
  return text.replace(CODE_OR_TARGET, (match, code, target) => {
    if (code !== undefined || /^(?:#|\/|[a-z][a-z0-9+.-]*:)/i.test(target)) return match;
    const [, file, anchor] = /^([^#]*)(#.*)?$/.exec(target);
    const linked = path.posix.join(NEXT_DIR, file);
    const note = notes.find((fragment) => fragment.path === linked);
    if (note) return `](${anchor ?? `#${[...anchorsOf(note.text)][0]}`}`;
    return `](${path.posix.relative(path.posix.dirname(NEXT_DIR), linked)}${anchor ?? ''}`;
  });
}

/**
 * Release preparation: writes the `## <version>` CHANGELOG section, the
 * `docs/releases/host-upgrade-<version>.md` checklist and the shipped
 * manifest's entries from the fragments, points every next-release link at the
 * checklist and every relative link of a note at its target from there, and
 * deletes the fragments. It reads no clock: the date is an input.
 */
export function assemble({ root, version, date, previous, manifestPath, anchorsOf }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`the version must be x.y.z, not ${JSON.stringify(version)}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`the date must be YYYY-MM-DD, not ${JSON.stringify(date)}`);
  const errors = checkNext(root, anchorsOf);
  if (errors.length > 0) throw new Error(errors.join('\n'));
  const { changelog, host, manifest } = readNext(root);
  const checklist = `docs/releases/host-upgrade-${version}.md`;
  const relink = (text) => text.replace(NEXT_LINK, `${checklist}#`);

  const changelogFile = path.join(root, CHANGELOG);
  const text = readFileSync(changelogFile, 'utf8');
  if (new RegExp(`^## ${version.replaceAll('.', '\\.')}\\b`, 'm').test(text)) throw new Error(`${CHANGELOG} already has a ${version} section`);
  const at = RELEASE_HEADING.exec(text)?.index;
  if (at === undefined) throw new Error(`${CHANGELOG} has no release section to put ${version} above`);
  const entries = CATEGORIES.flatMap((category) => changelog.filter((fragment) => fragment.category === category).map((fragment) => fragment.block));
  const section = `## ${version} — ${date}\n\n[Release notes](docs/releases/v${version}.md) · [Host upgrade checklist](${checklist})\n\n`
    + (entries.length > 0 ? `${relink(entries.join('\n'))}\n\n` : '');
  writeFileSync(changelogFile, `${text.slice(0, at)}${section}${text.slice(at)}`);

  const checklistFile = path.join(root, checklist);
  if (existsSync(checklistFile)) throw new Error(`${checklist} already exists`);
  writeFileSync(checklistFile, `# Host upgrade to ${version}\n\nThis checklist covers the upgrade from ${previous} to ${version}. Hosts on an earlier release first follow the\n[${previous} checklist](host-upgrade-${previous}.md) and its predecessors.\n`
    + host.map((fragment) => `\n${relink(relocateLinks(fragment.text, host, anchorsOf))}`).join(''));

  const manifestFile = path.join(root, manifestPath);
  const shipped = JSON.parse(readFileSync(manifestFile, 'utf8'));
  shipped.entries = [...shipped.entries, ...manifest.flatMap((fragment) => fragment.entries)]
    .map((entry) => (typeof entry.migration === 'string' ? { ...entry, migration: relink(entry.migration) } : entry));
  writeFileSync(manifestFile, `${JSON.stringify(shipped, null, 2)}\n`);

  const removed = [...changelog, ...host, ...manifest].map((fragment) => fragment.path);
  for (const relative of removed) unlinkSync(path.join(root, relative));
  return { checklist, removed };
}
