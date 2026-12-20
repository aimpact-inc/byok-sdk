// Renders the evidence tables of the A3 Linux report from one run's results files (#3413).
//
//   node harness/summarize.mjs <OUT> > tables.md
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const out = path.resolve(process.argv[2]);
const read = name => (existsSync(path.join(out, name)) ? JSON.parse(readFileSync(path.join(out, name), 'utf8')) : null);
const main = read('results-2-3-4-8.json');
const offline = read('results-1.json');
const noRunner = read('results-7.json');
const cases = [...(main?.cases ?? []), ...(offline?.cases ?? []), ...(noRunner?.cases ?? [])];
const lines = [];
const table = (header, rows) => {
  lines.push(`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.join(' | ')} |`), '');
};
const spread = stat => (stat ? `${stat.median} (${stat.p10}–${stat.p90})` : '—');

lines.push(`Generated from \`${path.basename(out)}\` at ${main?.generatedAt ?? 'unknown'}.`, '');
lines.push('### Runners', '');
table(['Runner', 'Route', 'Engine', 'Bytes', 'SHA-256', 'Debugger from NODE_OPTIONS', 'Script argument'],
  (main?.runners ?? []).map(runner => [runner.name, runner.route, runner.engine ? `${runner.engine.name} ${runner.engine.version}` : '—',
    String(runner.sizeBytes), `\`${runner.sha256.slice(0, 16)}…\``, runner.startup.debuggerFromNodeOptions ? 'yes' : 'no', runner.startup.scriptArgument]));
lines.push(`Policy \`${main?.policy.version}\`, digest \`${main?.policy.digest.slice(0, 16)}…\`, seccomp \`${main?.policy.seccompSha256.slice(0, 16)}…\`.`, '');

lines.push('### Verdicts', '');
const columns = [...new Set(cases.filter(entry => entry.runner).map(entry => `${entry.runner} / ${entry.backend}`))];
const titles = [...new Set(cases.map(entry => `${entry.case}: ${entry.title}`))];
table(['Case', ...columns, 'Host only'], titles.map(title => [title, ...columns.map(column => {
  const hit = cases.find(entry => `${entry.case}: ${entry.title}` === title && `${entry.runner} / ${entry.backend}` === column);
  return hit ? hit.verdict : '';
}), cases.find(entry => `${entry.case}: ${entry.title}` === title && !entry.runner)?.verdict ?? '']));

lines.push('### Case 2 probes', '', 'R = the attack worked, D = denied, U = the API does not exist in the engine, E = the runner did not start. Bold marks a judged breach; list-root and code-from-strings are informational and never judged.', '');
const isolation = cases.filter(entry => entry.case === '2' && entry.probes);
const probeColumns = isolation.map(entry => `${entry.runner} / ${entry.backend}${entry.title.startsWith('native code') ? ' + writable /tmp' : ''}`);
const attempts = [...new Set(isolation.flatMap(entry => entry.probes.map(probe => probe.attempt)))];
const letter = { reached: 'R', denied: 'D', unavailable: 'U', error: 'E' };
table(['Probe', ...probeColumns], attempts.map(attempt => [attempt, ...isolation.map(entry => {
  const probe = entry.probes.find(item => item.attempt === attempt);
  if (!probe) return '';
  const mark = letter[probe.outcome.status] ?? '?';
  // A case lists its judged breaches; the one-probe writable-/tmp case judges its single probe directly.
  const judgedBreach = entry.breached ? entry.breached.includes(attempt) : probe.breached;
  return judgedBreach ? `**${mark}**` : mark;
})]));

lines.push('### Case 4 checks', '');
const resources = cases.filter(entry => entry.case === '4' && entry.checks);
const checkNames = [...new Set(resources.flatMap(entry => Object.keys(entry.checks)))];
const describe = (name, check) => {
  if (!check) return '';
  const state = check.ok ? 'ok' : 'FAIL';
  if (name === 'deadline') return `${state} ${check.msToResult} ms`;
  if (name === 'heap-hog' || name === 'buffer-hog') return `${state} peak ${check.cgroupPeakMiB} MiB, ${check.oomKills ? 'OOM kill' : (check.error || '').slice(0, 24)}`;
  if (name === 'cpuQuotaWithFourBusyThreads') return `${state} ${check.cores} cores`;
  if (name === 'hostCrash') return `${state} ${check.processesBefore}→${check.processesAfter} in ${check.msUntilGone} ms`;
  return state;
};
table(['Check', ...resources.map(entry => `${entry.runner} / ${entry.backend}`)], checkNames.map(name => [name, ...resources.map(entry => describe(name, entry.checks[name]))]));

lines.push('### Start, call and stop over the start-call-destroy cycles', '', 'Median (p10–p90) over every cycle.', '');
const cycleRuns = cases.filter(entry => entry.timings);
table(['Runner / backend', 'Cycles', 'Startup ms', 'DCF call ms', 'Shutdown ms', 'Max RSS MiB', 'cgroup peak MiB', 'Residue'],
  cycleRuns.map(entry => [`${entry.runner} / ${entry.backend}`, String(entry.timings.startupMs?.n ?? 0), spread(entry.timings.startupMs), spread(entry.timings.callMs),
    spread(entry.timings.shutdownMs), spread(entry.timings.maxRssMiB), spread(entry.timings.cgroupPeakMiB),
    `${Object.entries(entry.residue).map(([key, value]) => `${key} ${value}`).join(', ')}; zombies ${entry.zombiesAwaitingInit.atFirstLook}→${entry.zombiesAwaitingInit.after5s}`]));

lines.push('### Compute benchmark', '', 'One `bench_dcf` call of 20,000 iterations per fresh instance, 5 instances; median (p10–p90).', '');
table(['Runner / backend', 'Call ms', 'Checksum'], cases.filter(entry => entry.case === '8').map(entry => [`${entry.runner} / ${entry.backend}`, spread(entry.callMs), String(entry.checksum)]));

if (offline) {
  lines.push('### Case 1 steps', '');
  const steps = Object.keys(offline.cases[0]?.steps ?? {});
  table(['Runner / backend', 'Loopback only', ...steps], offline.cases.map(entry => [`${entry.runner} / ${entry.backend}`, entry.offlineNetworkNamespace ? 'yes' : 'no',
    ...steps.map(step => `${entry.steps[step].ok ? 'ok' : 'FAIL'}${entry.steps[step].ms !== undefined ? ` ${entry.steps[step].ms} ms` : ''}`)]));
}
if (noRunner) {
  const entry = noRunner.cases[0];
  lines.push('### Case 7', '', `Probe: user namespaces ${entry.probe.unprivilegedUserns.ok ? 'available' : 'refused'}, bwrap ${entry.probe.bwrap.ok ? 'works' : 'fails'}, Landlock ABI ${entry.probe.landlockAbi}. Host description: \`${JSON.stringify(entry.describeToolRuntime)}\`. Launches: ${entry.launches}. Tool fixture preview: ${entry.toolFixturePreview ? 'shown' : 'missing'}. Verdict: ${entry.verdict}.`, '');
}
console.log(lines.join('\n'));
