import { formatNumber, t } from "../../i18n.ts";
import type { ActivityCard } from "../../../../src/host/activity/cards.ts";

type TimelineItem = NonNullable<ActivityCard["timeline"]>["items"][number];
type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

/** What a tool does, in the words of the work card and the approval card (#2697 D4). */
export type StepKind = "command" | "read" | "write" | "edit" | "search" | "web" | "webSearch" | "other";

/** Tool names the agents use (Pi, Claude Code, Codex, Antigravity, Grok), lower-cased, by what they do; any other tool is `other`. */
const TOOL_KINDS: Readonly<Record<string, StepKind>> = {
  bash: "command", shell: "command", local_shell: "command", exec: "command", exec_command: "command", run: "command", run_command: "command",
  command_execution: "command", run_terminal_command: "command",
  read: "read", view: "read", cat: "read", read_file: "read", notebookread: "read",
  write: "write", write_file: "write", create: "write", create_file: "write",
  edit: "edit", multiedit: "edit", apply_patch: "edit", str_replace: "edit", notebookedit: "edit", edit_file: "edit", file_change: "edit", search_replace: "edit",
  grep: "search", glob: "search", find: "search", ls: "search", list: "search", search: "search",
  webfetch: "web", fetch: "web", web_fetch: "web",
  websearch: "webSearch", web_search: "webSearch",
};

export function stepKind(tool: string): StepKind {
  return TOOL_KINDS[tool.toLowerCase()] ?? "other";
}

/** A tool name fit for a sentence: an MCP tool (`mcp__server__tool`) by its own name, `_` and `-` as spaces. */
function toolWords(tool: string): string {
  const name = tool.startsWith("mcp__") ? tool.split("__").pop() ?? tool : tool;
  return name.replace(/[_-]+/g, " ").trim() || tool;
}

type Phase = "running" | "done" | "failed";

const PHASES: Readonly<Record<ToolItem["state"], { phase: Phase; glyph: string }>> = {
  "input-available": { phase: "running", glyph: "◐" },
  "output-available": { phase: "done", glyph: "✓" },
  "output-error": { phase: "failed", glyph: "✕" },
  "output-unknown": { phase: "done", glyph: "?" },
  "unpaired-use": { phase: "done", glyph: "?" },
  "unpaired-result": { phase: "done", glyph: "?" },
};

/** One line of the work card: a short phrase with its glyph; equal steps in a row fold into one with a count. */
export interface StepLine {
  readonly key: string;
  readonly glyph: string;
  readonly text: string;
  readonly count: number;
}

/** How many of the latest step lines the work card shows; the inspector's Activity card keeps the whole timeline. */
export const SHOWN_STEPS = 5;

function stepText(item: ToolItem, phase: Phase): string {
  const kind = stepKind(item.tool);
  return t(`conversation.step.${kind}.${phase}`, kind === "other" ? { tool: toolWords(item.tool) } : undefined);
}

/** The work card's latest step lines: the tools and errors of the timeline, as phrases (never the command text). */
export function stepLines(card: ActivityCard | undefined): StepLine[] {
  const lines: StepLine[] = [];
  for (const item of card?.timeline?.items ?? []) {
    let glyph: string;
    let text: string;
    if (item.kind === "tool") {
      const { phase, glyph: symbol } = PHASES[item.state];
      glyph = symbol;
      text = stepText(item, phase);
    } else if (item.kind === "error") {
      glyph = "✕";
      text = t("conversation.step.error");
    } else {
      continue;
    }
    const last = lines.at(-1);
    if (last !== undefined && last.glyph === glyph && last.text === text) {
      lines[lines.length - 1] = { ...last, count: last.count + 1 };
    } else {
      lines.push({ key: `${item.orderKey.revision}:${item.orderKey.offset}`, glyph, text, count: 1 });
    }
  }
  return lines.slice(-SHOWN_STEPS);
}

/** `×3` for a folded line; empty for a single step. */
export function stepCount(line: StepLine): string {
  return line.count > 1 ? t("conversation.step.count", { count: formatNumber(line.count) }) : "";
}
