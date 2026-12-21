// Renders one platform's A3 evidence (#3413) as markdown tables: facts, binaries, start-up timings, memory and
// budget probes, and the isolation matrix with a reached count per column.
//   node tabulate-platform.mjs <results/<platform>.json>
// The input is the array of records the macOS or Windows procedure writes, one per line, to evidence.jsonl.
import { readFileSync } from 'node:fs';

const records = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const out = [];
const escape = text => String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const table = (header, rows) => out.push(`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`,
  ...rows.map(row => `| ${row.map(escape).join(' | ')} |`), '');
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const spread = values => (values.length ? `${median(values)} (${Math.min(...values)}–${Math.max(...values)})` : '—');
const answered = result => Boolean(result?.call?.tsCode);

out.push('```json', JSON.stringify(records.find(record => record.experiment === 'facts')), '```', '');
table(['Binary', 'Bytes', 'SHA-256'], records.filter(record => record.experiment === 'binary')
  .map(record => [record.name, record.bytes, `\`${record.sha256.slice(0, 16)}…\``]));

// Start-up timings: five DCF runs per runner and boundary.
const runs = new Map();
for (const record of records.filter(record => /^(baseline|sandboxed|signed)-/.test(record.experiment ?? ''))) {
  const key = record.experiment.replace(/-\d+$/, '');
  runs.set(key, [...(runs.get(key) ?? []), record.result]);
}
table(['Runs', 'Start-up ms, median (min–max)', 'Call ms', 'Answered', 'Start error'], [...runs].map(([key, results]) => [key,
  spread(results.filter(answered).map(result => result.startupMs)), spread(results.filter(answered).map(result => result.callMs)),
  `${results.filter(answered).length}/${results.length}`, results.map(result => result?.startError).find(Boolean) ?? '']));

// Memory, process and CPU budgets.
const outcome = result => {
  if (!result || typeof result !== 'object') return 'no result';
  const parts = [];
  if (result.startError) parts.push(`start: ${result.startError}`);
  if (result.call !== undefined) parts.push(`call: ${JSON.stringify(result.call).slice(0, 140)}`);
  if (result.exit) parts.push(`exit ${[result.exit.code, result.exit.signal].filter(value => value !== null).join(' ')}`);
  if (result.exitStats) parts.push(`stats ${JSON.stringify(result.exitStats).slice(0, 120)}`);
  const watchdog = result.watchdog;
  if (watchdog) parts.push(`watchdog peak ${Math.round(watchdog.peakSeenKb / 1024)} MiB${watchdog.killedAtKb ? `, killed at ${Math.round(watchdog.killedAtKb / 1024)} MiB` : ''}`);
  if (result.stderr) parts.push(`stderr: ${result.stderr.slice(0, 160)}`);
  return parts.join('; ');
};
table(['Experiment', 'Outcome'], records.filter(record => /^(memory|processes|cpu)-/.test(record.experiment ?? ''))
  .map(record => [record.experiment, outcome(record.result)]));

// Isolation: one column per boundary and runner, one row per attempt.
const verdict = result => {
  if (!result || typeof result !== 'object') return 'no result';
  if (result.startError) return `no start (${result.startError}${result.exit ? `, exit ${result.exit.code ?? result.exit.signal}` : ''})`;
  const call = result.call;
  // The Host side has the last word where probe-once could see it, as in harness/run.mjs.
  if (call?.status === 'reached' && result.inspectorReachableFromHost === false) return 'denied: listening, but the Host could not connect';
  if (call?.status === 'reached' && result.udpDatagramsReceived === 0) return 'denied: sent, but no datagram arrived';
  if (call?.status) return `${call.status === 'reached' ? '**reached**' : call.status}: ${String(call.detail).slice(0, 60)}`;
  if (call?.exited) return 'runner exited during the call';
  if (call?.tsCode) return 'answered';
  return JSON.stringify(call ?? result.exit).slice(0, 80);
};
const columns = new Set();
const attempts = new Set();
const cells = new Map();
for (const record of records) {
  const match = (record.experiment ?? '').match(/^isolation-(.+?)-(byok-js-engine|byok-runner-node24)(?:\.exe)?-(.+)$/);
  if (!match) continue;
  const column = `${match[1]} / ${match[2]}`;
  columns.add(column);
  attempts.add(match[3]);
  cells.set(`${column}|${match[3]}`, verdict(record.result));
}
table(['Attempt', ...columns], [...attempts].map(attempt => [attempt, ...[...columns].map(column => cells.get(`${column}|${attempt}`) ?? '—')]));
for (const column of columns) {
  // A probe whose runner never started judges nothing.
  const judged = [...attempts].filter(attempt => attempt !== 'start' && cells.has(`${column}|${attempt}`)
    && !cells.get(`${column}|${attempt}`).startsWith('no start'));
  const reached = judged.filter(attempt => cells.get(`${column}|${attempt}`).startsWith('**reached'));
  out.push(`- ${column}: ${judged.length ? `${reached.length} reached of ${judged.length}${reached.length ? ` (${reached.join(', ')})` : ''}` : 'no runner started'}`);
}
console.log(out.join('\n'));
