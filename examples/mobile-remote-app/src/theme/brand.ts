import { setTheme, type Theme } from "nsh";
import { setControlDefaults } from "nsh-design";
import { designTheme, type DesignTokens } from "nsh-design/themes";

export const MOBILE_FONT_STACK_SANS =
  "Geist, PingFang SC, Microsoft YaHei UI, Noto Sans CJK SC, -apple-system, sans-serif";
export const MOBILE_FONT_STACK_MONO =
  "JetBrains Mono, SF Mono, Menlo, monospace";

/**
 * Single brand theme file for BYOK Mobile Remote.
 * Uses shadcn/ui semantic tokens only, with the values of the desktop palette
 * (`theme.cssVars` in `examples/desktop-bot-app/nsh-app/nsh.json`): `primary` is ink for
 * filled controls, and clay is `link` and the tokens that follow it. `info` and `brand-text`
 * are named here because nsh-design defaults them to `primary`.
 */
export const MOBILE_BRAND_TOKENS: DesignTokens = {
  theme: {
    radius: "0.625rem",
    "font-sans": "Geist",
    "font-mono": "JetBrains Mono",
  },
  light: {
    background: "#ffffff",
    foreground: "#141413",
    card: "#ffffff",
    "card-foreground": "var(--foreground)",
    popover: "#ffffff",
    "popover-foreground": "var(--foreground)",
    primary: "#1a1a19",
    "primary-foreground": "#ffffff",
    link: "#b5532f",
    progress: "#b5532f",
    secondary: "#f1f1ef",
    "secondary-foreground": "var(--foreground)",
    muted: "#f1f1ef",
    "muted-foreground": "#5c5c58",
    accent: "#e8e8e5",
    "accent-foreground": "var(--foreground)",
    destructive: "#ce2c31",
    "destructive-foreground": "#ffffff",
    border: "#e2e2df",
    input: "#d4d4d0",
    ring: "var(--link)",
    "brand-text": "var(--link)",
    info: "var(--link)",
    success: "#22712f",
    warning: "#975700",
    "status-review": "#2a7e3b",
    "status-attention": "#ab6400",
    "status-working": "var(--muted-foreground)",
    "status-idle": "var(--muted-foreground)",
    "status-unread": "var(--link)",
    "bubble-user": "#f8ece6",
    "bubble-user-foreground": "var(--foreground)",
  },
  dark: {
    background: "#0e0e0e",
    foreground: "#f4f4f2",
    card: "#1a1a19",
    "card-foreground": "var(--foreground)",
    popover: "#1a1a19",
    "popover-foreground": "var(--foreground)",
    primary: "#f4f4f2",
    "primary-foreground": "#141413",
    link: "#d97757",
    progress: "#d97757",
    secondary: "#232322",
    "secondary-foreground": "var(--foreground)",
    muted: "#232322",
    "muted-foreground": "#b4b4b0",
    accent: "#2e2e2c",
    "accent-foreground": "var(--foreground)",
    destructive: "#ec5d5e",
    "destructive-foreground": "#ffffff",
    border: "#3a3a37",
    input: "#474744",
    ring: "var(--link)",
    "brand-text": "var(--link)",
    info: "var(--link)",
    success: "#71d083",
    warning: "#ffca16",
    "status-review": "#71d083",
    "status-attention": "#ffca16",
    "status-working": "var(--muted-foreground)",
    "status-idle": "var(--muted-foreground)",
    "status-unread": "var(--link)",
    "bubble-user": "#2c1f19",
    "bubble-user-foreground": "var(--foreground)",
  },
};

export const MOBILE_BRAND_THEME: Theme = designTheme("soft", MOBILE_BRAND_TOKENS);

let applied = false;

/** Applies the single brand theme and font stacks once per engine lifecycle. */
export function applyMobileBrandTheme(): void {
  if (applied) return;
  applied = true;
  setTheme(MOBILE_BRAND_THEME);
  setControlDefaults({
    cardRadius: "xl",
    progressColor: "progress",
    fontStacks: {
      sans: MOBILE_FONT_STACK_SANS,
      mono: MOBILE_FONT_STACK_MONO,
    },
  });
}
