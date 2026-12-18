// Kept free of Host runtime imports: catalog.ts imports this, and the renderer typechecks catalog.ts.

/**
 * The owner's likely next message, written by the Bot at the end of a reply (owner 2026-12-18): the composer shows it in
 * grey while empty, and Tab or → takes it. The Bot writes one only when the next step is obvious, never to fill space.
 * The marker is an HTML comment, so a markdown surface that never strips it still shows nothing.
 */
export const NEXT_PROMPT_GUIDANCE = [
  'Next message: when the owner\'s next message to you is obvious from what you just delivered (a natural follow-up they would very likely type),',
  'end your reply with one last line `<!-- next: that message -->`, written as the owner would type it to you, in their language, under 60 characters.',
  'Leave it out for small talk, when you asked them a question, when the work is done, or when you are unsure. Never mention it.',
].join(' ');

/** How many code points of a suggestion the composer takes; a longer one is not a next message. */
export const NEXT_PROMPT_MAX_CHARS = 200;

const MARKER = /\n?[ \t]*<!--[ \t]*next:([^\n]*?)-->\s*$/;
const OPEN = '<!--';

/**
 * A reply body as the owner reads it, and the suggestion its last line carries. Only a trailing marker counts; one that
 * is empty, spans lines or runs past {@link NEXT_PROMPT_MAX_CHARS} is dropped from the text and gives no suggestion.
 */
export function splitReply(body: string): { readonly text: string; readonly suggestion?: string } {
  const match = MARKER.exec(body);
  if (match === null) return { text: body };
  const text = body.slice(0, match.index).trimEnd();
  const suggestion = match[1]!.trim();
  return suggestion === '' || [...suggestion].length > NEXT_PROMPT_MAX_CHARS ? { text } : { text, suggestion };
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
