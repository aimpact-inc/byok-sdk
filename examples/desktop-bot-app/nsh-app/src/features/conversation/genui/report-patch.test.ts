import { expect, test } from "nsh/test";

import { applyReportSpecPatch, REPORT_LAYOUT_SCHEMA_VERSION, reportLayoutSpec } from "../../../../../src/reports/layout/report-layout.ts";

test("applies a report patch without mutating the source or the operation value", () => {
  const base = reportLayoutSpec.parse({
    schemaVersion: REPORT_LAYOUT_SCHEMA_VERSION, root: "report",
    elements: [
      { id: "report", type: "report_root", props: { title: "A", layout: "report" }, children: ["data"] },
      { id: "data", type: "data_block", props: { sourceId: "s_data", emphasis: "primary" } },
    ],
    sources: [{ sourceId: "s_data", kind: "table", binding: {} }],
  });
  const props = { title: "B", layout: "report" as const };
  const result = applyReportSpecPatch(base, [
    { op: "update_element", elementId: "report", props },
    { op: "update_element", elementId: "report", props: { title: "C" } },
  ]);
  expect(result.ok).toBe(true);
  if (result.ok) expect(reportLayoutSpec.parse(result.value).elements[0]!.props).toEqual({ ...props, title: "C" });
  expect(base.elements[0]!.props).toEqual({ ...props, title: "A" });
  expect(props.title).toBe("B");
});
