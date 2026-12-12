// The report checks of ADR-056 D14.4: full Turns on a real Host with a real engine,
// over the canned fixture data. docs/researches/2026-12-04-d13-real-model-checks.md
// has the method and what each engine needs.
//
//   bun run build      # once: the workspace packages the Host imports
//   node scripts/report-checks/run.mjs --engine pi                      # compose the Host, check the engine, stop
//   node scripts/report-checks/run.mjs --engine claude --execute --out <dir> [--locale zh-Hans] [--scenario <id>]
//
// Node 24 or later. ts-hooks.mjs transforms the Host's .ts sources.
import './ts-hooks.mjs';

const { main } = await import('./cli.ts');
process.exitCode = await main(process.argv.slice(2));
