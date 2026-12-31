// M3-K packageability guarantee smoke.
//
// Decision-6 boundary: the SDK ships ONLY the npm library — this file is not
// a product, not a distribution artifact, and it is never signed, notarized,
// or auto-updated. Its only job is to be a minimal, realistic entry point
// that a single-file bundler (bun build --compile, Node SEA — see
// templates/packaging/{bun,sea}) can compile into one executable, so CI can
// prove a real packageability hazard is actually handled rather than merely
// asserted in prose.
//
// The hazard: `packages/worker/src/adapters/pi/resolve-bin.ts` calls
// `import.meta.resolve(PI_PACKAGE_NAME)` to find pi's required package
// install. tsup marks that package `external` (never bundled into
// @byok-sdk/worker's own dist), so a single-file product must inject its
// pi sidecar with BYOK_PI_BIN. Pi 1.9.1 declares Node >=22.19.0. `detect()` reports
// kind: 'probe-failed' for package resolution failure, or kind: 'not-found'
// when an explicit sidecar executable is missing. What's NOT
// exercised anywhere else is whether `import.meta.resolve` still behaves
// (throws catchably, degrades) once @byok-sdk/worker's own code is itself
// flattened into a single-file compiled binary, run somewhere with no
// node_modules of its own. That is what this launcher + the recipes in
// templates/packaging/ actually prove, empirically, in CI.
//
// claude/codex are deliberately NOT probed here: their resolve-bin.ts
// (adapters/claude, adapters/codex) only ever do a bare PATH lookup for the
// user's own already-installed, already-authenticated CLI -- never bundled,
// never a hazard, nothing for a packaging smoke to prove.
//
// Deliberately dry / no network:
//   - `openDevice(...)` + `device.connection.lifecycle()` only construct the object graph and
//     read local in-memory/on-disk state; `.start()` / `.pair()` (the only
//     calls that touch the network or require a paired device) are never
//     invoked. This is enough to force the bundler to pull in create-daemon,
//     connection-manager, task-runner, etc. alongside the adapters.
//   - `new PiAdapter().detect()` is the actual runtime probe: it calls the
//     same `resolveBin()` -> `resolvePiBin()` path the real adapter uses.
//     `BYOK_PI_BIN`, if set, short-circuits resolve-bin.ts straight to that
//     path (see resolve-bin.ts) -- so running this SAME compiled binary
//     twice, once with pi genuinely unreachable and once with `BYOK_PI_BIN`
//     pointing at a stub script, proves both halves of the guarantee:
//     observable missing-sidecar detection and correct pickup when present.
//
// Output contract: exactly one line to stdout on success, prefixed with
// `BYOK_PACKAGING_PROBE ` and followed by a JSON object -- this is what the
// bun/SEA recipe scripts (templates/packaging/{bun,sea}/run-smoke.sh) grep
// for. A thrown error prints the same marker to stderr with `ok: false` and
// exits non-zero, so a hard crash (the CRITICAL escalation case: pi
// resolution breaking module load instead of degrading) is unmistakable in
// CI output rather than silently swallowed.

import { openDevice, SqliteLocalTaskJournal } from '@byok-sdk/device';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { PiAdapter } from '@byok-sdk/worker/pi';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PROBE_MARKER = 'BYOK_PACKAGING_PROBE';

async function main(): Promise<void> {
  const scratchRoot = await realpath(await mkdtemp(path.join(
    process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-pkg-',
  )));
  try {
    const storeDir = path.join(os.tmpdir(), 'byok-packaging-smoke', String(process.pid));
    const device = await openDevice({
      rootPath: storeDir,
      settings: { productId: 'byok-packaging-smoke', deviceName: 'byok-packaging-smoke', serverUrl: 'http://127.0.0.1:0' },
      runtimes: [],
      providerSecrets: new InMemoryKeyStore(),
      // Dry packaging smoke: avoid probing an OS keyring or optional koffi backend when neither is provisioned.
      credentials: new InMemoryDeviceCredentialBackend(),
      engine: {
        localAgentRelease: { version: '0.0.0-packaging-probe' },
        productId: 'byok-packaging-smoke',
        productName: 'BYOK Packaging Smoke',
        // Deliberately unroutable (port 0) -- start()/pair() are never called,
        // so this is never dialed. Present only because DeviceEngineOptions requires it.
        serverUrl: 'http://127.0.0.1:0',
        // Hermetic: never touch a real ~/.byok on whatever machine/CI runner
        // this compiled binary happens to execute on.
        storeDir,
        storage: { scratchRoot },
      },
    });

    // Dry: no pairing on disk yet, so installation is undefined and lifecycle
    // is idle by construction -- the point is that openDevice constructs and
    // returns inside a bundled/compiled binary, not what it reports.
    const lifecycle = device.connection.lifecycle();
    const daemonStatus = {
      paired: device.installation !== undefined,
      connected: lifecycle.phase === 'running' && lifecycle.connection === 'open',
      lifecycle,
    };
    await device.close();

    // The actual hazard probe -- see file header.
    const piDetect = await new PiAdapter().detect();

    // The journal commits on a worker thread started from source the client
    // bundle inlines (#2332): an open, a read and a close prove that thread
    // runs inside the bundled/compiled binary. It is the daemon's own journal,
    // in the store this probe never deletes.
    const journal = new SqliteLocalTaskJournal({ storeDir });
    const journalEntries = (await journal.measureUsage()).journalEntries;
    await journal.close();

    const result = {
      ok: true as const,
      daemonStatus,
      piDetect,
      journalEntries,
      byokPiBinSet: process.env.BYOK_PI_BIN !== undefined,
    };
    console.log(`${PROBE_MARKER} ${JSON.stringify(result)}`);
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  const result = {
    ok: false as const,
    error: err instanceof Error ? (err.stack ?? err.message) : String(err),
  };
  console.error(`${PROBE_MARKER} ${JSON.stringify(result)}`);
  process.exitCode = 1;
});
