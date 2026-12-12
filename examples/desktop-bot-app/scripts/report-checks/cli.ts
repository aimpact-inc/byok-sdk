/**
 * The report-check runner (ADR-056 D14.4). `run.mjs` loads this file; see its header for the command line.
 *
 * It composes a real Host (`composeHost`: embedded server, daemon, K8, store, the widget toolset and the real runtime
 * adapters) in a new temporary data root, attaches the fixture data toolset, and checks the engine through the Host's
 * own detection. Without --execute it stops there. With --execute it runs every chosen scenario and locale as full
 * Turns in new Bots and writes one JSON record per run, a summary and the tools/list measurement to --out.
 *
 * The engine runs with the Host's runtime environment: the user's login-shell environment and the engine's own login,
 * as in the app. This runner reads no credential and sets none.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import manifest from '../../package.json' with { type: 'json' };
import { composeHost, type ComposedHost } from '../../src/host/compose.ts';
import { fixtureSnapshotSources } from './fixture-data.ts';
import { EFFECTS_RUNNER_COMMAND } from '../../src/effects/protocol.ts';
import {
  attachFixtureToolset, ENGINES, fixtureMcpToolRules, isEngine, LOCALES, preflight, runScenario, SCENARIOS, summarizeRuns, widgetServerCommand,
  type EngineId, type Locale, type RunRecord,
} from './harness.ts';
import { measureToolsList } from './tools-list.ts';
import { offlineFetch } from '../../src/host/effects/fake-tools.ts';

const USAGE = `Usage: node scripts/report-checks/run.mjs --engine <claude|codex|pi> [options]

Options:
  --scenario <id>        Repeatable; default every scenario (${SCENARIOS.map(({ id }) => id).join(', ')})
  --locale <en|zh-Hans>  Repeatable; default en
  --execute              Run the Turns. Without it the runner composes the Host, checks the engine and stops.
  --out <dir>            Where --execute writes its records (required with --execute)
  --turn-timeout-ms <n>  Cancel a Turn after this long (default 900000)
  --label <key=value>    Repeatable; recorded in every record, e.g. model=<the engine's default model>
  --keep-host            Keep the temporary Host data root
`;

class UsageError extends Error {}

interface Options {
  readonly engine: EngineId;
  readonly scenarios: typeof SCENARIOS;
  readonly locales: readonly Locale[];
  readonly execute: boolean;
  readonly out?: string;
  readonly turnTimeoutMs: number;
  readonly labels: Readonly<Record<string, string>>;
  readonly keepHost: boolean;
}

function parse(argv: readonly string[]): Options {
  const { values } = parseArgs({
    args: [...argv], strict: true, allowPositionals: false,
    options: {
      engine: { type: 'string' }, scenario: { type: 'string', multiple: true }, locale: { type: 'string', multiple: true },
      execute: { type: 'boolean', default: false }, out: { type: 'string' }, 'turn-timeout-ms': { type: 'string' },
      label: { type: 'string', multiple: true }, 'keep-host': { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
    },
  });
  if (values.help) throw new UsageError('');
  const engine = values.engine ?? '';
  if (!isEngine(engine)) throw new UsageError(`--engine must be one of ${Object.keys(ENGINES).join(', ')}`);
  const scenarios = values.scenario === undefined ? SCENARIOS : values.scenario.map(id => {
    const found = SCENARIOS.find(scenario => scenario.id === id);
    if (found === undefined) throw new UsageError(`Unknown scenario ${id}`);
    return found;
  });
  const locales = (values.locale ?? ['en']).map(locale => {
    if (!(LOCALES as readonly string[]).includes(locale)) throw new UsageError(`--locale must be one of ${LOCALES.join(', ')}`);
    return locale as Locale;
  });
  const timeout = Number(values['turn-timeout-ms'] ?? 900_000);
  if (!Number.isSafeInteger(timeout) || timeout < 1_000) throw new UsageError('--turn-timeout-ms must be an integer of at least 1000');
  if (values.execute && values.out === undefined) throw new UsageError('--execute needs --out');
  const labels = Object.fromEntries((values.label ?? []).map(label => {
    const at = label.indexOf('=');
    if (at < 1) throw new UsageError('--label takes key=value');
    return [label.slice(0, at), label.slice(at + 1)];
  }));
  return {
    engine, scenarios, locales, execute: values.execute, ...(values.out === undefined ? {} : { out: path.resolve(values.out) }),
    turnTimeoutMs: timeout, labels, keepHost: values['keep-host'],
  };
}

const log = (line: string) => process.stderr.write(`${line}\n`);

/** Exit codes: 0 done, 1 a failure, 2 usage, 3 the engine is not ready (missing binary, credential or version). */
export async function main(argv: readonly string[]): Promise<number> {
  let options: Options;
  try {
    options = parse(argv);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof TypeError)) throw error;
    if (error.message !== '') log(error.message);
    log(USAGE);
    return 2;
  }
  // Short and real: the daemon's mutex socket path must fit the platform limit.
  const root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-rc-')));
  let host: ComposedHost | undefined;
  try {
    log(`Host data root: ${root}`);
    host = await composeHost({
      productId: 'byok-report-checks', productName: 'BYOK Report Checks', releaseVersion: manifest.version,
      storeDir: path.join(root, 'store'), hostStorageRoot: path.join(root, 'home'),
      // The Host pairs only with its own embedded server; in-memory custody keeps this throwaway enrollment out of the OS store.
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      widgetServer: widgetServerCommand(),
      mcpToolRules: fixtureMcpToolRules,
      snapshotSources: fixtureSnapshotSources,
      effectsToolsFetch: offlineFetch,
      effectsRunner: { command: process.execPath, args: [fileURLToPath(new URL('../../src/host/supervise.ts', import.meta.url)), EFFECTS_RUNNER_COMMAND] },
      onChanged: () => {},
    });
    await host.daemon.whenOpen({ signal: AbortSignal.timeout(60_000) });
    const { handlers } = host.domains;

    const measured = await measureToolsList(widgetServerCommand());
    for (const tool of measured.tools) log(`tools/list ${tool.name}: ${tool.toolBytes} bytes (inputSchema ${tool.inputSchemaBytes}, description ${tool.descriptionBytes})`);

    const toolsetsRevision = await attachFixtureToolset(handlers);
    const checked = await preflight(handlers, options.engine);
    const runtime = checked.runtime;
    log(`Engine ${options.engine}: ${runtime?.present ? `present, version ${runtime.version ?? 'unknown'}, verdict ${runtime.verdict ?? 'none'}, login ${runtime.authPresent === undefined ? 'not probed' : runtime.authPresent ? 'present' : 'absent'}` : 'absent'}`);
    for (const note of checked.unverified) log(`Unverified: ${note}`);
    if (!checked.ok) {
      for (const problem of checked.problems) log(`Not ready: ${problem}`);
      return 3;
    }
    const plan = options.scenarios.flatMap(scenario => options.locales.map(locale => ({ scenario, locale })));
    log(`Plan: ${plan.length} run(s), ${plan.reduce((sum, { scenario }) => sum + scenario.turns.length, 0)} Turn(s): ${plan.map(({ scenario, locale }) => `${scenario.id}/${locale}`).join(', ')}`);
    if (!options.execute || options.out === undefined) {
      log('Dry plan only: pass --execute --out <dir> to run the Turns. Each Turn makes real model requests on the engine\'s own account.');
      return 0;
    }

    await mkdir(options.out, { recursive: true });
    await writeFile(path.join(options.out, 'tools-list.json'), `${JSON.stringify(measured, null, 2)}\n`);
    const runs: RunRecord[] = [];
    for (const { scenario, locale } of plan) {
      log(`Run ${scenario.id}/${locale}`);
      const run = await runScenario({
        handlers, daemon: host.daemon, engine: options.engine, ...(runtime === undefined ? {} : { runtime }), toolsetsRevision, scenario, locale,
        timeoutMs: options.turnTimeoutMs, labels: options.labels,
        onTurn: turn => log(`  Turn ${turn.turn}: ${turn.conclusion}${turn.reason === undefined ? '' : ` (${turn.reason})`}, ${turn.mcpCalls.length} MCP call(s), ${turn.reports.length} report(s), ${turn.refusals.length} refusal(s), ${Math.round(turn.elapsedMs / 1000)} s`),
      });
      runs.push(run);
      await writeFile(path.join(options.out, `${options.engine}-${scenario.id}-${locale}.json`), `${JSON.stringify(run, null, 2)}\n`);
      const first = run.turns[0];
      if (first !== undefined && first.mcpCalls.length === 0 && first.conclusion !== 'replied') {
        log(`The engine ended its first Turn without a tool call: ${first.conclusion}${first.reason === undefined ? '' : `: ${first.reason}`}. Check ${ENGINES[options.engine].credential}.`);
        break;
      }
    }
    const summary = summarizeRuns(options.engine, runs, measured);
    await writeFile(path.join(options.out, `${options.engine}-summary.json`), `${JSON.stringify(summary, null, 2)}\n`);
    log(`Summary: ${JSON.stringify(summary)}`);
    return runs.some(run => run.turns.some(turn => turn.mcpCalls.length > 0)) ? 0 : 1;
  } finally {
    await host?.close();
    if (!options.keepHost) await rm(root, { recursive: true, force: true });
  }
}
