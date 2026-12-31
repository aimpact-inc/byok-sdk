// Issue #392 e2e child: does what `byok-agent start [--service]` does, in the
// same order — adopt the login-shell environment first, then build, pair and
// start a daemon — with an explicitly injected test credential backend.
// BYOK_TEST_ENV_MARKER is only an inert capture/strip marker.
// Prints one JSON line once started; stops on SIGTERM.
import { readFileSync } from 'node:fs';
import { applyLoginShellEnvironment } from '../../../../platform/dist/index.js';
import { createDaemonWithAdapters } from '../../../../device/dist/internal.js';
import { buildRuntimes, resolvePiByokLauncher } from '../../../../worker/dist/internal.js';
import { InMemoryDeviceCredentialBackend } from '../../../../platform/dist/testing/device-credentials.js';

const [configPath, flag] = process.argv.slice(2);
if (flag === '--service') await applyLoginShellEnvironment();
const config = { deviceName: 'ci-smoke', ...JSON.parse(readFileSync(configPath, 'utf8')), localAgentRelease: { version: '0.0.0-test' } };
const adapters = buildRuntimes(config, resolvePiByokLauncher(config)).map((runtime) => ({
  get descriptor() { return runtime.driverDescriptor; },
  detect: (signal) => runtime.detect(signal),
  prepare: (input) => runtime.prepare(input),
  runtimeEnvironment: () => runtime.runtimeEnvironment(),
}));
const daemon = createDaemonWithAdapters(
  config,
  adapters,
  { deviceCredentials: new InMemoryDeviceCredentialBackend() },
);
let detected = [];
daemon.subscribe((event) => {
  if (event.kind === 'runtimes-detected') detected = event.runtimes.filter((runtime) => runtime.outcome === 'available').map((runtime) => runtime.id);
});
await daemon.pair('pairing-code');
await daemon.start();
process.stdout.write(`${JSON.stringify({
  ready: true,
  environment: daemon.status().environment,
  runtimes: daemon.status().runtimes,
  detected,
  byokNames: Object.keys(process.env).filter((name) => name.startsWith('BYOK_')).sort(),
  pathHasFakeBin: (process.env.PATH ?? '').split(':').some((entry) => entry.endsWith('/fakebin')),
})}\n`);
process.on('SIGTERM', () => {
  void daemon.stop().then(() => process.exit(0), () => process.exit(1));
});
