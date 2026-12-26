/** Maximum UTF-8 bytes of one RGI emoji grapheme reaction (#2751). */
export const REACTION_EMOJI_MAX_BYTES = 32;

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const RGI_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v');
const UTF8 = new TextEncoder();

/**
 * True when `emoji` is exactly one RGI emoji grapheme of at most {@link REACTION_EMOJI_MAX_BYTES} UTF-8 bytes.
 * Single source of truth shared by the `bot-turn-outcome.v4` contract rules and K8 (`@byok-sdk/bot-collaboration`).
 */
export function isReactionEmoji(emoji: unknown): emoji is string {
  if (typeof emoji !== 'string' || !emoji || UTF8.encode(emoji).byteLength > REACTION_EMOJI_MAX_BYTES) return false;
  let segments = 0;
  for (const _ of GRAPHEME_SEGMENTER.segment(emoji)) {
    segments += 1;
    if (segments > 1) return false;
  }
  return segments === 1 && RGI_EMOJI.test(emoji);
}
