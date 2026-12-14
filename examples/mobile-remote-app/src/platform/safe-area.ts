import { keyboardFrame } from "nsh";

/**
 * Thin safe-area layout helpers isolated under `src/platform/` so feature screens stay portable.
 * Pages inside `NavStack` already sit below their native header; standalone screens and bottom
 * bars use `env(safe-area-inset-*)` classes.
 */
export const SAFE_AREA_TOP_CLASS = "pt-[env(safe-area-inset-top)]";
export const SAFE_AREA_BOTTOM_CLASS = "pb-[env(safe-area-inset-bottom)]";
export const SAFE_AREA_TAB_CONTENT_BOTTOM_CLASS = "pb-[calc(env(safe-area-inset-bottom)+76px)]";

/** For a bar below the page's `Scroll`: the keyboard's height already covers the bottom safe area. */
export const bottomBarInsetClass = (): string =>
  keyboardFrame().height > 0 ? "pb-[env(keyboard-inset-height)]" : SAFE_AREA_BOTTOM_CLASS;
