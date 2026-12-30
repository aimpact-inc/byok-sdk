/** A thread the composer can `@`: one of the Bot's other open threads, by its shown name. */
export interface MentionTarget {
  readonly threadId: string;
  readonly name: string;
}

/** The longest query an `@` takes: the Host's limit of a thread title (ADR-057, `THREAD_TITLE_MAX_LENGTH`). */
const QUERY_MAX = 80;

/** The last index of any of `marks` in `text`, or -1. */
function lastMark(text: string, marks: readonly string[]): number {
  return Math.max(...marks.map((mark) => text.lastIndexOf(mark)));
}

/**
 * The `@` query the text ends with (DESIGN.md §25): the last `@` at the start of a word (the text's start, or after a
 * space or an opening bracket), followed by up to 80 characters on the same line. Titles hold spaces, so the query
 * may too; `null` when the text ends with no such `@`. `start` is the position of the `@`. A Chinese input method can
 * type the full-width `＠`, which counts the same.
 */
export function threadQuery(text: string): { readonly start: number; readonly query: string } | null {
  const start = lastMark(text, ["@", "＠"]);
  if (start === -1) return null;
  if (start > 0 && !/\s|[(（]/u.test(text[start - 1]!)) return null;
  const query = text.slice(start + 1);
  if (query.length > QUERY_MAX || /[\r\n]/u.test(query)) return null;
  return { start, query };
}

/**
 * The targets a query names, case ignored: names that start with it first, then names that contain it, each in the
 * order given (the Host's, most recent first). An empty query names every target.
 */
export function matchThreads(targets: readonly MentionTarget[], query: string): MentionTarget[] {
  const needle = query.toLocaleLowerCase();
  const starts: MentionTarget[] = [];
  const contains: MentionTarget[] = [];
  for (const target of targets) {
    const name = target.name.toLocaleLowerCase();
    if (name.startsWith(needle)) starts.push(target);
    else if (name.includes(needle)) contains.push(target);
  }
  return [...starts, ...contains];
}

/**
 * The `/` query the text ends with (board P-ComposerSlash): a `/` at the start of a word followed by the characters up to
 * the end, with no space or line break, so `/` picks a skill and a path or a fraction typed mid-word does not. A
 * Chinese input method types the `/` key as `、` (or the full-width `／`); at the start of a word those count the same.
 */
export function slashQuery(text: string): { readonly start: number; readonly query: string } | null {
  const start = lastMark(text, ["/", "／", "、"]);
  if (start === -1) return null;
  if (start > 0 && !/\s/u.test(text[start - 1]!)) return null;
  const query = text.slice(start + 1);
  if (query.length > QUERY_MAX || /\s/u.test(query)) return null;
  return { start, query };
}

/** The skills a `/` query names, case ignored, by name then description, in the order given. */
export function matchSkills<S extends { readonly name: string; readonly description: string }>(skills: readonly S[], query: string): S[] {
  const needle = query.toLocaleLowerCase();
  const byName: S[] = [];
  const byDescription: S[] = [];
  for (const skill of skills) {
    if (skill.name.toLocaleLowerCase().includes(needle)) byName.push(skill);
    else if (skill.description.toLocaleLowerCase().includes(needle)) byDescription.push(skill);
  }
  return [...byName, ...byDescription];
}
