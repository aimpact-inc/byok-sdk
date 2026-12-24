import brandUi, { type FontFile } from "../../brand/ui.ts";

/** Derives the title class (`SERIF`) from `brand/ui.ts` `fonts.serif`: `font-serif`, or empty when it is `null`. */
export function serifClass(serif: readonly FontFile[] | null): string {
  return serif !== null && serif.length > 0 ? "font-serif" : "";
}

// Reference `brandUi.fonts.sans` so every sans font file imported by `brand/ui.ts` stays registered before the first frame.
void brandUi.fonts.sans;

/**
 * Serif type for page, section, dialog and sheet titles (DESIGN.md § 4): `font-serif` when `brand/ui.ts` supplies
 * serif font files, empty (`font-sans`) when `fonts.serif` is `null`.
 */
export const SERIF = serifClass(brandUi.fonts.serif);

/**
 * The Bot's replies (`MarkdownView reading`): the UI's sans a step above body text, with room between lines. Never the
 * serif: an angular 宋体 clashes with the round message bubbles (owner 2026-12-12).
 */
export const READING = "text-[15px] leading-relaxed";

/**
 * The UI's type for the app's language, on the root view of a window: Geist, then the Chinese sans of that script
 * (`tailwind.fontFamily.ui-hans` / `ui-hant`: PingFang on macOS, Microsoft YaHei UI / JhengHei UI on Windows, Noto
 * Sans CJK on Linux). Every text, field and Markdown view inside inherits it, so one label never mixes two Chinese
 * faces. The theme's `font-sans` token is one list for every language, which would leave Chinese to the OS's
 * fallback: on a Traditional Chinese Windows that is JhengHei with YaHei filling the simplified characters it lacks.
 * English takes the Simplified list.
 */
export function uiFont(language: string): string {
  return language === "zh-Hant" ? "font-ui-hant" : "font-ui-hans";
}
