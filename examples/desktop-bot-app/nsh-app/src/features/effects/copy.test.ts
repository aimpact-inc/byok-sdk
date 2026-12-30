import { expect, test } from "nsh/test";
import { actionReasonText, cardErrorText, cardTitle, lookText, phaseText } from "./copy.ts";

test("a card command's refusal reads the Host's leading code; any other failure reads its bridge code (#2714)", () => {
  expect(cardErrorText({ code: "invalid_params", message: "card_expired: Card expired" })).toBe("This card expired before your answer.");
  expect(cardErrorText({ code: "invalid_params", message: "card_decided: Card already confirmed" })).toBe("This card was already answered.");
  expect(cardErrorText({ code: "invalid_params", message: "card_not_found: no card c9" })).toBe("This card is gone.");
  expect(cardErrorText({ code: "invalid_params", message: "card_not_running: the run ended" })).toBe("This operation is no longer running.");
  expect(cardErrorText({ code: "invalid_params", message: "card_action_unknown: unknown" })).toBe("This action is not registered and cannot be confirmed.");
  expect(cardErrorText({ code: "invalid_params", message: "card_undisclosed_params: hidden" })).toBe("This card has unshown parameters and cannot be confirmed.");
  expect(cardErrorText({ code: "invalid_params", message: "report_revision_changed: rev 1 -> 2" })).toBe("The report changed since this card was created.");
  expect(cardErrorText({ code: "invalid_params", message: "standing_rule_action_not_allowed: nope" })).toBe("Standing auto-confirm rules are not allowed for this action.");
  expect(cardErrorText({ code: "invalid_params", message: "decision must be confirmed or rejected" })).toBe("The request wasn't accepted.");
  expect(cardErrorText({ code: "host_exited", message: "card_expired: stale" })).toBe("The app has stopped running.");
});

test("a thread running a confirmed card says what runs (ADR-058 D2)", () => {
  expect(actionReasonText({ kind: "action", subject: "watch", target: "EUR/USD" })).toBe("Running: watch “EUR/USD”");
  expect(actionReasonText({ kind: "action", subject: "secret", target: "FX_KEY" })).toBe("Running: writing FX_KEY");
  expect(actionReasonText({ kind: "action", subject: "bot", target: "Researcher" })).toBe("Running: creating “Researcher”");
  expect(actionReasonText({ kind: "action", subject: "extension", target: "r1-rev2.md" })).toBe("Running: r1-rev2.md");
  expect(actionReasonText({ kind: "action", subject: "unknown", target: "legacy/action" })).toBe("Running: legacy/action");
  expect(cardTitle({
    kind: "bot", name: "Researcher", role: "Reads", persona: "Short.",
    model: { id: "pi", label: "Pi" }, tools: [], skills: [], autonomy: "observe",
  })).toBe("Create a Bot");
  expect(cardTitle({
    kind: "extension", extensionId: "example-renewals", action: "example-renewals/save_local_report",
    title: "Save renewal report locally", target: "r1-rev2.md", fields: [], risk: "medium",
  })).toBe("Save renewal report locally");
  expect(cardTitle({ kind: "unknown", action: "removed/action" })).toBe("Unsupported action (removed/action)");
  expect(cardTitle({ kind: "plugin_install", name: "demo", skills: ["a"], servers: [{ name: "api", host: "mcp.example.com" }] })).toBe("Install a plugin");
  expect(actionReasonText({ kind: "action", subject: "plugin_install", target: "demo" })).toBe("Running: installing “demo”");
});

test("a failed card says why in words, and never shows the code or the text of the Host", () => {
  const failed = (error?: string) => phaseText({ phase: "failed", error });
  expect(failed("plugin_changed: Plugin folder changed")).toBe("The plugin’s folder changed. Ask the Bot to try again.");
  expect(failed("watch_limit: This Bot has 8 watches already.")).toBe("There are too many watches. Remove one, then ask the Bot again.");
  expect(failed("watch_push_fanout_limit: Too many")).toBe(failed("watch_limit: Too many"));
  expect(failed("watch_test_failed: The test read did not work (http_500).")).toBe("The data source couldn’t be read. Try again later.");
  expect(failed("rule_revoked: The rule does not hold")).toBe("The rule that allowed this no longer applies. Ask the Bot to try again.");
  expect(failed("never_heard_of: Something")).toBe("Failed: nothing ran");
  expect(failed("constructor: Something")).toBe("Failed: nothing ran");
  expect(failed("Text without a code")).toBe("Failed: nothing ran");
  expect(failed()).toBe("Failed: nothing ran");
});

test("a card with an unknown end says where to look", () => {
  const report = {
    kind: "extension", extensionId: "x", action: "x/save", title: "Save", target: "r1.md", fields: [], risk: "low",
    report: { reportId: "r1", rev: 1 },
  } as const;
  expect(phaseText({ phase: "unknown", runEnd: "deadline" })).toBe("Not sure if it worked");
  expect(phaseText({ phase: "unknown", runEnd: "cancelled" })).toBe("Stopped by you; the outcome is unknown");
  expect(lookText({ phase: "unknown", subject: { kind: "secret", name: "FX_KEY" } })).toBe("Check in Settings › Connections.");
  expect(lookText({ phase: "unknown", subject: { kind: "remote_setup", operation: "enable" } })).toBe("Check in Settings › Connections.");
  expect(lookText({ phase: "unknown", subject: { kind: "plugin_install", gone: true } })).toBe("Check in Settings › Tools.");
  expect(lookText({ phase: "unknown", subject: report })).toBe("Check the folder for the file.");
  expect(lookText({ phase: "succeeded", subject: report })).toBe(undefined);
});
