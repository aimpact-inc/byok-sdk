/** A Bot as the composer names it. */
export interface MentionBot {
  readonly id: string;
  readonly name: string;
}

/**
 * The Bots a post calls (ADR-0080): `@<name>` calls the Bot of that name, the longest name first so `@Ann Lee` is not
 * read as `@Ann`. Names match without case. A post that calls nobody goes to the Bots already on the topic, or else to
 * the Main Bot; the Host decides that.
 */
export function topicMentions(text: string, bots: readonly MentionBot[]): string[] {
  const lower = text.toLocaleLowerCase();
  const byLength = [...bots].sort((a, b) => b.name.length - a.name.length);
  const named = new Set<string>();
  for (let at = lower.indexOf("@"); at !== -1; at = lower.indexOf("@", at + 1)) {
    if (at > 0 && !/\s|[(（,，]/u.test(lower[at - 1]!)) continue;
    const rest = lower.slice(at + 1);
    const bot = byLength.find((candidate) => candidate.name !== "" && startsWord(rest, candidate.name.toLocaleLowerCase()));
    if (bot !== undefined) named.add(bot.id);
  }
  return bots.filter((bot) => named.has(bot.id)).map((bot) => bot.id);
}

/** `rest` starts with `word`, and the word ends there (a space, punctuation, or the end). */
function startsWord(rest: string, word: string): boolean {
  if (!rest.startsWith(word)) return false;
  const next = rest[word.length];
  return next === undefined || !/[\p{L}\p{N}_-]/u.test(next);
}

/** The text with `@name ` appended, for a Bot chip: on a new word, without doubling a trailing space. */
export function withMention(text: string, name: string): string {
  const lead = text === "" || /\s$/u.test(text) ? text : `${text} `;
  return `${lead}@${name} `;
}
