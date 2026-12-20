import { expect, test } from "nsh/test";
import { actionReasonText, cardErrorText, cardTitle, previewReadText } from "./copy.ts";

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
  expect(actionReasonText({ kind: "action", subject: "preview_read", target: "Contract renewals" })).toBe("Running: allowing live reads for “Contract renewals”");
  expect(cardTitle({
    kind: "bot", name: "Researcher", role: "Reads", persona: "Short.",
    model: { id: "pi", label: "Pi" }, tools: [], skills: [], autonomy: "observe",
  })).toBe("Create a Bot");
  expect(cardTitle({
    kind: "extension", extensionId: "example-renewals", action: "example-renewals/save_local_report",
    title: "Save renewal report locally", target: "r1-rev2.md", fields: [], risk: "medium",
  })).toBe("Save renewal report locally");
  expect(cardTitle({ kind: "unknown", action: "removed/action" })).toBe("Unsupported action (removed/action)");
});

test("a Creator preview's live-read card says in one sentence what, from where and how long (#3410)", () => {
  const subject = { kind: "preview_read", plugin: "Contract renewals", reads: ["List renewals"], host: "api.example.com", minutes: 1 } as const;
  expect(cardTitle(subject)).toBe("Read live data in a preview");
  expect(previewReadText(subject)).toBe("Let the “Contract renewals” preview read List renewals from api.example.com for 1 min.");
  expect(previewReadText({ ...subject, reads: ["List renewals", "Get renewal"], minutes: 60 }))
    .toBe("Let the “Contract renewals” preview read List renewals, Get renewal from api.example.com for 60 min.");
});
