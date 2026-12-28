// Kept free of Host runtime imports: catalog.ts imports this, and the renderer typechecks catalog.ts.

/**
 * The owner's likely next messages, written by the Bot at the end of a reply (owner 2026-12-18): the app lists them under
 * the reply and a press sends one as it stands (owner 2026-12-28). The Bot writes them only when the reply leaves real
 * ways to go on, never to fill space. The marker is an HTML comment on one line, so a markdown surface that never strips
 * it still shows nothing.
 */
export const NEXT_PROMPT_GUIDANCE = [
  'Next messages: when your reply leaves the owner clear ways to go on (a choice you put to them, or natural follow-ups they would very likely ask for),',
  'end it with one last line `<!-- next: first message | second message | third message -->`: 2 or 3 different messages, the most likely one first.',
  'The app shows them as buttons and a press sends that message to you unchanged, so write each as the owner would type it to you, complete on its own,',
  'in their language, under 60 characters and without `|`.',
  'Leave the line out for small talk, when nothing is left to do, or when you are unsure. Never mention it.',
].join(' ');

/** How many code points of a suggestion the app takes; a longer one is not a next message. */
export const NEXT_PROMPT_MAX_CHARS = 200;

/** How many suggestions a reply offers; further ones are dropped. */
export const NEXT_PROMPT_MAX_COUNT = 3;

const MARKER = /\n?[ \t]*<!--[ \t]*next:([^\n]*?)-->\s*$/;
const OPEN = '<!--';

/**
 * A reply body as the owner reads it, and the suggestions its last line carries, in the Bot's order. Only a trailing
 * marker on one line counts, and it always leaves the text. A suggestion that is empty, repeated or longer than
 * {@link NEXT_PROMPT_MAX_CHARS} is dropped.
 */
export function splitReply(body: string): { readonly text: string; readonly suggestions?: readonly string[] } {
  const match = MARKER.exec(body);
  if (match === null) return { text: body };
  const text = body.slice(0, match.index).trimEnd();
  const messages = match[1]!.split('|').map(message => message.trim())
    .filter(message => message !== '' && [...message].length <= NEXT_PROMPT_MAX_CHARS);
  const suggestions = [...new Set(messages)].slice(0, NEXT_PROMPT_MAX_COUNT);
  return suggestions.length === 0 ? { text } : { text, suggestions };
}

/**
 * A live draft without the marker it may be writing: a complete trailing marker, an unclosed comment at the end, or the
 * first characters of one (`<`, `<!`, `<!-`). Earlier text is never touched.
 */
export function draftWithoutNextPrompt(draft: string): string {
  const { text } = splitReply(draft);
  if (text !== draft) return text;
  const open = draft.lastIndexOf(OPEN);
  if (open !== -1 && !draft.includes('-->', open)) return draft.slice(0, open).trimEnd();
  for (let size = OPEN.length - 1; size > 0; size -= 1) {
    if (draft.endsWith(OPEN.slice(0, size))) return draft.slice(0, -size).trimEnd();
  }
  return draft;
}
