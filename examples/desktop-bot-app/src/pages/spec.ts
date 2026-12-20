import { z } from 'zod';
import { PAGE_LIMITS } from './limits.ts';
import { refusePage, type PageFailure, type PageIssue, type PageOutcome } from './types.ts';

/** Lone UTF-16 surrogates cannot round-trip cleanly through UTF-8 files or SQLite TEXT. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const noLoneSurrogates = (value: string) => !LONE_SURROGATE.test(value);

export const pageIdSchema = z.int().min(1);

export const pageEditSchema = z.strictObject({
  find: z.string().min(1).refine(noLoneSurrogates, 'find must be valid Unicode'),
  replace: z.string().refine(noLoneSurrogates, 'replace must be valid Unicode'),
});

const htmlSchema = z.string().min(1).refine(noLoneSurrogates, 'html must be valid Unicode');

export const createPageInputSchema = z.strictObject({
  title: z.string().min(1).max(PAGE_LIMITS.titleMaxChars)
    .refine(value => value.trim().length > 0, 'Title must not be blank')
    .refine(noLoneSurrogates, 'title must be valid Unicode'),
  html: htmlSchema,
});

export const updatePageInputSchema = z.strictObject({
  pageId: pageIdSchema,
  baseVersion: pageIdSchema,
  edits: z.array(pageEditSchema).min(1).max(PAGE_LIMITS.editsMaxCount).optional(),
  html: htmlSchema.optional(),
  note: z.string().min(1).max(PAGE_LIMITS.noteMaxChars)
    .refine(value => value.trim().length > 0, 'note must not be blank')
    .refine(noLoneSurrogates, 'note must be valid Unicode')
    .optional(),
}).refine(
  value => (value.edits === undefined) !== (value.html === undefined),
  'Provide either edits or html, not both and not neither',
);

export const readPageInputSchema = z.strictObject({
  pageId: pageIdSchema.optional(),
});

export type PageEdit = z.infer<typeof pageEditSchema>;
export type CreatePageInput = z.infer<typeof createPageInputSchema>;
export type UpdatePageInput = z.infer<typeof updatePageInputSchema>;
export type ReadPageInput = z.infer<typeof readPageInputSchema>;

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function pointerOf(path: readonly PropertyKey[]): string {
  return path.map(segment => `/${String(segment).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

function zodFailure(error: z.ZodError): { readonly ok: false; readonly failure: PageFailure } {
  const issues: PageIssue[] = error.issues.slice(0, 20).map(issue => ({
    pointer: pointerOf(issue.path),
    keyword: issue.code,
    message: issue.message,
  }));
  return {
    ok: false,
    failure: {
      error: 'PAGE_INVALID',
      reason: 'schema',
      issues,
    },
  };
}

/** The page shell blocks every external script, so a page that loads one would be broken in the local library. */
const EXTERNAL_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i;

export function checkSelfContainedScripts(html: string): PageOutcome<undefined> {
  return EXTERNAL_SCRIPT.test(html)
    ? refusePage('PAGE_INVALID', 'external-script', '/html', 'The page loads an external script; put that script inline in the HTML')
    : { ok: true, value: undefined };
}

export function checkPageHtmlBytes(html: string, pointer = '/html'): PageOutcome<number> {
  const bytes = utf8ByteLength(html);
  if (bytes > PAGE_LIMITS.htmlMaxBytes) {
    return refusePage(
      'PAGE_TOO_LARGE',
      'html-max-bytes',
      pointer,
      `Page HTML is ${bytes} UTF-8 bytes, exceeding the ${PAGE_LIMITS.htmlMaxBytes}-byte limit`,
    );
  }
  const jsonBytes = utf8ByteLength(JSON.stringify(html));
  if (jsonBytes > PAGE_LIMITS.htmlMaxJsonBytes) {
    return refusePage(
      'PAGE_TOO_LARGE',
      'html-max-json-bytes',
      pointer,
      `Page HTML serializes to ${jsonBytes} JSON bytes, exceeding the ${PAGE_LIMITS.htmlMaxJsonBytes}-byte MCP frame budget`,
    );
  }
  return { ok: true, value: bytes };
}

export function validateCreatePageInput(args: unknown): PageOutcome<CreatePageInput> {
  const parsed = createPageInputSchema.safeParse(args);
  if (!parsed.success) return zodFailure(parsed.error);
  const size = checkPageHtmlBytes(parsed.data.html, '/html');
  if (!size.ok) return size;
  return { ok: true, value: parsed.data };
}

export function validateUpdatePageInput(args: unknown): PageOutcome<UpdatePageInput> {
  const parsed = updatePageInputSchema.safeParse(args);
  if (!parsed.success) return zodFailure(parsed.error);
  if (parsed.data.html !== undefined) {
    const size = checkPageHtmlBytes(parsed.data.html, '/html');
    if (!size.ok) return size;
  }
  return { ok: true, value: parsed.data };
}

export function validateReadPageInput(args: unknown): PageOutcome<ReadPageInput> {
  const parsed = readPageInputSchema.safeParse(args);
  if (!parsed.success) return zodFailure(parsed.error);
  return { ok: true, value: parsed.data };
}

/**
 * Resolves all edits against the immutable base version, then replaces disjoint ranges in their original order.
 */
export function applyPageEdits(baseHtml: string, edits: readonly PageEdit[]): PageOutcome<string> {
  const ranges: { start: number; end: number; replace: string; index: number }[] = [];
  for (const [index, { find, replace }] of edits.entries()) {
    const first = baseHtml.indexOf(find);
    if (first === -1) {
      return refusePage(
        'PAGE_EDIT_NOT_FOUND',
        'edit-not-found',
        `/edits/${index}/find`,
        'Edit target string was not found in the page HTML; call read_page to inspect the current version',
      );
    }
    if (baseHtml.indexOf(find, first + 1) !== -1) {
      return refusePage(
        'PAGE_EDIT_AMBIGUOUS',
        'edit-ambiguous',
        `/edits/${index}/find`,
        'Edit target string occurs more than once; provide more surrounding context so it matches exactly once',
      );
    }
    ranges.push({ start: first, end: first + find.length, replace, index });
  }
  const result: string[] = [];
  let end = 0;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (range.start < end) {
      return refusePage('PAGE_EDIT_AMBIGUOUS', 'edits-overlap', `/edits/${range.index}/find`, 'Edit targets must not overlap in the base version');
    }
    result.push(baseHtml.slice(end, range.start), range.replace);
    end = range.end;
  }
  result.push(baseHtml.slice(end));
  const html = result.join('');
  const size = checkPageHtmlBytes(html, '/edits');
  if (!size.ok) return size;
  return { ok: true, value: html };
}
