// Route A glue: binds the shared core to Node inside the Runner SEA. The OS sandbox is the barrier on
// this route; nothing here limits what the plugin's own `import 'node:...'` can reach.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const readline = require('node:readline');
const v8 = require('node:v8');
const vm = require('node:vm');

const MAX_ENTRY_BYTES = 4 * 1024 * 1024;

function readSnapshot(root, entry) {
  const relative = path.posix.normalize(entry);
  if (path.isAbsolute(relative) || relative.startsWith('..') || !relative.endsWith('.mjs')) throw new Error('entry must be a relative .mjs path inside the snapshot');
  const bytes = fs.readFileSync(path.join(root, relative));
  if (bytes.length > MAX_ENTRY_BYTES) throw new Error('entry is larger than the engine limit');
  return { text: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex') };
}

let exiting = false;
const core = createRunnerCore({
  global: globalThis,
  engine: { name: 'node-sea', version: process.version, v8: process.versions.v8 },
  send: line => process.stdout.write(`${line}\n`),
  readSnapshot,
  // A SEA's own import() loads built-ins only (Node 26); a vm.Script using the main context's default loader
  // imports the entry as a data: URL, off any file path. The plugin may still import Node built-ins.
  loadPlugin(text) {
    const url = `data:text/javascript;base64,${Buffer.from(text, 'utf8').toString('base64')}`;
    return new vm.Script(`import(${JSON.stringify(url)})`, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInThisContext();
  },
  // SEA execArgv carries --disallow-code-generation-from-strings; intrinsics stay unfrozen for Node's own code.
  harden: () => {},
  // The Host enforces call deadlines on this route by closing the instance.
  callState: () => {},
  effectiveLimits: requested => ({ ...requested, memoryAccounting: 'os' }),
  exit(code) {
    if (exiting) return;
    exiting = true;
    // getrusage and V8's own counters: process.memoryUsage() reads /proc, which the Landlock backend denies.
    const stats = { maxRssKb: process.resourceUsage().maxRSS, heapUsedBytes: v8.getHeapStatistics().used_heap_size };
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'byok/exitStats', params: stats })}\n`, () => process.exit(code));
  },
});

readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on('line', line => core.onLine(line))
  .on('close', () => core.onClose());
