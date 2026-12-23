import { expect, test } from "nsh/test";
import { actionReasonText, cardErrorText, cardTitle, phaseText } from "./copy.ts";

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
  expect(phaseText({ phase: "failed", subject: { kind: "plugin_install", gone: true }, error: "plugin_changed: changed" })).toBe("Failed: folder changed");
  expect(phaseText({ phase: "failed", subject: { kind: "plugin_install", gone: true }, error: "plugin_gone: gone" })).toBe("Failed: folder is gone");
});
