/**
 * Node-free card display text and local-path sanitization helpers (#3217).
 * Shared by Host card projection (`cards.ts`), phone/remote projection (`phone-sanitize.ts`), and local-save connector
 * without pulling any Node-only modules into the QuickJS-portable `phone-contract` bundle closure.
 */
import type { ExtensionCardRisk } from './card-types.ts';

export const EXTENSION_CARD_RISKS: ReadonlySet<ExtensionCardRisk> = new Set(['low', 'medium', 'high']);
export const EXTENSION_CARD_MAX_TITLE = 120;
export const EXTENSION_CARD_MAX_TARGET = 160;
export const EXTENSION_CARD_MAX_FIELDS = 8;
export const EXTENSION_CARD_MAX_FIELD_LABEL = 48;
export const EXTENSION_CARD_MAX_FIELD_VALUE = 200;
export const EXTENSION_CARD_MAX_RESULT_SUMMARY = 240;
export const REPORT_ID_PATTERN = /^r[1-9]\d*$/;

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const FILE_URI_PATTERN = /file:\/\//i;
const WINDOWS_DRIVE_PATH = /(?:^|[\s"'(=:,])[A-Za-z]:[\\/]/u;
const UNC_PATH = /(?:^|[\s"'(=:,])\\\\[^\s\\]+\\[^\s\\]+/u;
const HOME_PATH = /(?:^|[\s"'(=:,])~\/[^\s]+/u;
const POSIX_ABS_PATH = /(?:^|[\s"'(=:,])\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]*/u;
const POSIX_ROOT_DIR = /(?:^|[\s"'(=:,])\/(?:Users|home|tmp|var|etc|private|opt|root|Volumes|mnt)(?:\/|$)/u;

/** Detects raw local filesystem paths or `file://` URIs that must never appear in sanitized card previews or remote views. */
export function containsLocalFilesystemPath(text: string): boolean {
  return FILE_URI_PATTERN.test(text)
    || WINDOWS_DRIVE_PATH.test(text)
    || UNC_PATH.test(text)
    || HOME_PATH.test(text)
    || POSIX_ABS_PATH.test(text)
    || POSIX_ROOT_DIR.test(text);
}

const REDACT_LOCAL_PATH_PATTERNS = [
  /file:\/\/[^\s"'`<>]+/giu,
  /(?<=^|[\s"'(=:,])[A-Za-z]:[\\/][^\s"'`<>]*/gu,
  /(?<=^|[\s"'(=:,])\\\\[^\s\\"'`<>]+\\[^\s"'`<>]*/gu,
  /(?<=^|[\s"'(=:,])~\/[^\s"'`<>]+/gu,
  /(?<=^|[\s"'(=:,])\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]*/gu,
  /(?<=^|[\s"'(=:,])\/(?:Users|home|tmp|var|etc|private|opt|root|Volumes|mnt)(?:\/[^\s"'`<>]*)?/gu,
] as const;

/** Scrubs local filesystem paths and `file://` URIs from an error or diagnostic line without changing error code prefixes. */
export function redactLocalFilesystemPaths(raw: string, maxLength = 500): string {
  let out = raw;
  for (const pattern of REDACT_LOCAL_PATH_PATTERNS) {
    out = out.replace(pattern, '<local-path>');
  }
  return out.replace(CONTROL_CHARS, ' ').slice(0, maxLength);
}

/** Validates and normalizes one display text field: single-line, non-empty, bounded, zero control chars or local paths. */
export function sanitizeCardDisplayText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (CONTROL_CHARS.test(raw)) return undefined;
  const collapsed = raw.replace(/\s+/gu, ' ').trim();
  if (collapsed.length === 0 || collapsed.length > maxLength) return undefined;
  if (containsLocalFilesystemPath(collapsed)) return undefined;
  return collapsed;
}
