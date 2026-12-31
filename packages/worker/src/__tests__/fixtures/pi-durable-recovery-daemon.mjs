import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { InMemoryDeviceCredentialBackend } from '../../../../platform/dist/testing/device-credentials.js';
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const LEASE_WRITER = config.leaseWriter;
// The parent's test identity for Agent-home lease writers (fixtures/runtime-env.ts),
// so no process of the test reads this machine's identifier. This child is ended
// before another process judges its markers, so its own start time is a constant.
globalThis[Symbol.for('@byok-sdk/client:agent-home-lease-writer')] = { probe: {
  platform: process.platform,
  pid: process.pid,
  host: async () => LEASE_WRITER.host,
  boot: async () => LEASE_WRITER.boot,
  pidNamespace: async () => LEASE_WRITER.pidNamespace,
  processStart: async () => '1',
  signal: (pid) => {
    try { process.kill(pid, 0); return 'exists'; } catch (error) { return error.code === 'ESRCH' ? 'gone' : 'denied'; }
  },
} };
await import(pathToFileURL(config.clientEntry).href);
const { openDevice } = await import('../../../../device/dist/index.js');
const { buildRuntimes, resolvePiByokLauncher } = await import('../../../../worker/dist/internal.js');
const { InMemoryKeyStore } = await import('../../../../platform/dist/index.js');
const enrollment = await new Promise(resolve => process.once('message', resolve));
const credentials = new InMemoryDeviceCredentialBackend();
if (enrollment.record) await credentials.replace(enrollment.record);
const piByokLauncher = {command:process.execPath,args:[config.launcherEntry],profileDbPath:config.profilePath,sessionDir:config.sessionDir};
const engine = {
  localAgentRelease:{version:'0.0.0-durable-recovery-test'},productName:'Durable recovery',deviceName:'ci-smoke',productId:config.productId,serverUrl:config.serverUrl,
  storage:{scratchRoot:config.scratchRoot},storeDir:config.storeDir, runtimeAllowlist:['pi'],runtimes:{pi:{durableLane:true}},
  runWithoutAsking: true,
  agentHome:{hostStorageRoot:config.homeRoot},agentEgress:{policy:config.egressPolicy},
  piByokLauncher,
};
const runtimes = buildRuntimes(engine, resolvePiByokLauncher(engine));
const daemon = await openDevice({
  rootPath: config.storeDir,
  settings: { serverUrl: config.serverUrl, productId: config.productId, deviceName: 'ci-smoke' },
  runtimes: runtimes.map((runtime) => ({ runtime })),
  providerSecrets: new InMemoryKeyStore(),
  credentials,
  engine,
  engineOverrides: { deviceCredentials: credentials },
});
if (!enrollment.record) await daemon.pair('pairing-code');
await daemon.start();
// #391: start() is local startup only; "ready" means the server accepted this run's hello.
for (const deadline = Date.now() + 10_000; !(daemon.status().lifecycle.phase === 'running' && daemon.status().lifecycle.connection === 'open');) {
  if (daemon.status().lifecycle.phase === 'halted' || Date.now() >= deadline) throw new Error(`daemon did not open: ${JSON.stringify(daemon.status().lifecycle)}`);
  await new Promise(resolve => setTimeout(resolve, 10));
}
process.send({record:await credentials.read()}); // Device authority only, never a provider key; test controller holds it in memory.
console.log(JSON.stringify({ready:true,pid:process.pid}));
const lines = createInterface({input:process.stdin});
lines.on('line', line => { void (async () => {
  if (JSON.parse(line).command !== 'stop') throw new Error('unexpected fixture command');
  await daemon.close(); console.log(JSON.stringify({stopped:true})); lines.close(); process.disconnect();
})().catch(error => { console.error(error); process.exitCode=1; }); });
