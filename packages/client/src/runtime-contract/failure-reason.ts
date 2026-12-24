/**
 * Runtime-contract failure-reason bounding (credential redaction + UTF-8 byte
 * cap). Pinned to match the wire's `boundFailureReason` so runtime adapters
 * bound provider diagnostics without importing `@byok-sdk/protocol`.
 */

const RUNTIME_FAIL_REASON_MAX_BYTES = 2048;
const REDACTED = '[redacted]';

const VALUE = String.raw`(?:"(?:\\[^\n]|[^"\\\n])*(?:\\)?"?|'(?:\\[^\n]|[^'\\\n])*(?:\\)?'?|[^\s"'\[\u2026,;&|][^\s"',;&|]*)`;
const GAP = '[ \\t]{0,16}';

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(String.raw`\b((?:proxy-)?authorization)(["']?${GAP}[:=]${GAP})(?:(?:bearer|basic|token|digest)[ \t]{1,16})?${VALUE}`, 'gi'), `$1$2${REDACTED}`],
  [/\b(bearer)[ \t]{1,16}[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [new RegExp(String.raw`(key|token|secret|passw(?:or)?d[\w.-]{0,64})(["']?${GAP}[:=]${GAP})${VALUE}`, 'gi'), `$1$2${REDACTED}`],
  [/:\/\/[^\s/?#@]{1,256}@/g, `://${REDACTED}@`],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, REDACTED],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bxai-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*){0,2}/g, REDACTED],
];

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

function redactArmor(text: string): string {
  const begin = /-----BEGIN ([A-Z0-9 ]{1,64})-----/g;
  let result = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = begin.exec(text)) !== null) {
    result += text.slice(cursor, match.index) + REDACTED;
    const endMarker = `-----END ${match[1]}-----`;
    let pos = begin.lastIndex;
    let headers = false;
    let body = false;
    let end = text.length;
    if (text[pos] === '\r') pos++;
    if (text[pos] === '\n') {
      pos++;
      while (pos < text.length) {
        const newline = text.indexOf('\n', pos);
        const lineEnd = newline === -1 ? text.length : newline;
        const line = text.slice(pos, lineEnd).replace(/\r$/, '');
        if (!body) {
          if (line === '') { body = true; pos = lineEnd + 1; continue; }
          if (/^[A-Za-z][A-Za-z0-9-]*:/.test(line)) { headers = true; pos = lineEnd + 1; continue; }
          if (headers) break;
          body = true;
        }
        if (line.startsWith(endMarker)) { end = pos + endMarker.length; break; }
        pos = lineEnd + 1;
      }
    }
    cursor = end;
    begin.lastIndex = end;
  }
  return result + text.slice(cursor);
}

function redactSecrets(text: string): string {
  let out = redactArmor(text);
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

const marker = (droppedBytes: number): string => `\u2026[truncated ${droppedBytes} bytes]`;

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

function wellFormed(text: string): string {
  return decoder.decode(encoder.encode(text));
}

function truncateUtf8(text: string, maxBytes: number): string {
  const total = utf8Bytes(text);
  if (total <= maxBytes) return text;
  const room = maxBytes - utf8Bytes(marker(total));
  if (room <= 0) return marker(total);
  const points = Array.from(text);
  let start = 0;
  let kept = 0;
  for (; start < points.length; start += 1) {
    const size = utf8Bytes(points[start]!);
    if (kept + size > room) break;
    kept += size;
  }
  const head = wellFormed(points.slice(0, start).join(''));
  return `${head}${marker(total - kept)}`;
}

/** Redact credentials and cap UTF-8 length on a code-point boundary. */
export function boundRuntimeFailureReason(reason: string): string {
  return truncateUtf8(redactSecrets(reason), RUNTIME_FAIL_REASON_MAX_BYTES);
}
