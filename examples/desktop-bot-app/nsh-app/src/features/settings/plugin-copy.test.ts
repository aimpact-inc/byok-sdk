import { expect, test } from "nsh/test";
import { slotConflictText } from "./plugin-copy.ts";

test("a slot conflict names both plugins by their names (#3406)", () => {
  expect(slotConflictText({
    first: { name: "Contract renewals" },
    second: { name: "Renewal tracker" },
  })).toBe("Renewal tracker can't be added: Contract renewals already shows the same results.");
});
