import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { reportLayoutSpec, reportPatchInput } from './report-layout.ts';

// ADR-056 D2 / #3216: the provider-facing JSON Schema of `dynamic_report.v2` is a
// golden, so any schema change shows up in the same commit as the
// api-surface golden. Regenerate deliberately when L1 changes:
//   bun -e 'import { z } from "zod"; import { reportLayoutSpec, reportPatchInput } from "./src/report-layout.ts"; await Bun.write("src/__tests__/golden/report-layout.schema.json", JSON.stringify(z.toJSONSchema(reportLayoutSpec, { io: "input" }), null, 2) + "\n"); await Bun.write("src/__tests__/golden/report-patch.schema.json", JSON.stringify(z.toJSONSchema(reportPatchInput, { io: "input" }), null, 2) + "\n");'
describe('dynamic_report.v2 JSON Schema', () => {
  it.each([['report-layout', reportLayoutSpec], ['report-patch', reportPatchInput]] as const)('matches the %s golden', (name, schema) => {
    const golden = readFileSync(new URL(`./golden/${name}.schema.json`, import.meta.url), 'utf8');
    expect(`${JSON.stringify(z.toJSONSchema(schema, { io: 'input' }), null, 2)}\n`).toBe(golden);
  });
});
