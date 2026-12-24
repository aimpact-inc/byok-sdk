import { expect, test } from "nsh/test";
import { stepKind } from "./steps.ts";

test("each AI's own tool names read as what they do", () => {
  for (const name of ["Bash", "run_command", "command_execution", "run_terminal_command"]) expect(stepKind(name)).toBe("command");
  for (const name of ["Edit", "file_change", "search_replace"]) expect(stepKind(name)).toBe("edit");
  expect(stepKind("read_file")).toBe("read");
  expect(stepKind("mcp__docs__lookup")).toBe("other");
});
