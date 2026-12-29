# Headless Personal Host Operations

This guide covers deploying and operating one headless Personal Host: one person
with Bots on one device, without a window. It is made of `openPersonalHostDevice`
from `@byok-sdk/cli` and of `Turns`, `Routines`, `Dreaming` and `Views` from
`@byok-sdk/bot-collaboration`. For `DaemonConfig` fields, OS credential custody,
and CLI daemon commands (`byok-agent`), see [device setup](device-setup.md). For
Agent-home containment and retention, see the
[storage layout contract](host-local-storage-layout.md).

## Minimal assembly

`openPersonalHostDevice` opens the embedded Host (`openEmbeddedHost` of
`@byok-sdk/host/node`) on `127.0.0.1`, pairs the `@byok-sdk/device` daemon with it
through `daemon.pairEmbedded`, calls your `attach` function, starts the daemon,
and waits until it is connected. It does not depend on `@byok-sdk/bot-collaboration`: you attach the Bots.

[`examples/desktop-bot-app/src/host/personal-host.ts`](../examples/desktop-bot-app/src/host/personal-host.ts)
is the complete composition, `openPersonalHost`. It also takes connectors, and
tells your product about each turn that ended (`onEnded`). This is the shortest
form of it:

```ts
import { Dreaming, Ear, type Product, Routines, Turns, Views, botId, personId, threadId } from '@byok-sdk/bot-collaboration';
import { openPersonalHostDevice } from '@byok-sdk/cli';
import { createBotPersonaProjection } from '@byok-sdk/device';
import { Registry } from '@byok-sdk/host/extensions';
import type { ToolAuthorizationPolicy } from '@byok-sdk/runtime';
import { createRuntimeAdapters } from '@byok-sdk/worker';

const storageRoot = process.env.PERSONAL_HOST_ROOT!; // absolute, mode 0700
const DAY = 86_400_000n;
const keepMs = 30n * DAY; // at least 7 days
const onError = (error: unknown) => console.error(error);
const now = () => BigInt(Date.now());
const toolAuthorization: ToolAuthorizationPolicy = {
  default: 'auto',
  onAsk: 'refuse', // an unattended Host has nobody to ask
};

let deviceId: string | undefined;
const product: Product = myProduct({ deviceId: () => deviceId!, egress: myEgressPolicy });
const registry = new Registry(); // registry.addAction(...) for what a Bot may propose

const own = await openPersonalHostDevice({
  productId: 'acme-personal-host',
  productName: 'Acme Personal Host',
  releaseVersion: '1.0.0',
  storageRoot,
  adapters: createRuntimeAdapters({ runtimeAllowlist: ['pi', 'claude', 'codex'] }),
  agentEgress: { policy: myEgressPolicy },
  defaultAgentHomeProjection: createBotPersonaProjection(),
  daemon: { toolAuthorization },
  host: {
    keepMs,
    onError,
    healthz: true,
    follower: new Ear({ product, registry }),
    agentMessage: { consume: async () => ({ outcome: 'accepted' }) },
  },
}, async (device) => {
  deviceId = device.deviceId;
  const { runs } = device.host;
  const turns = new Turns({ runs, clock: { now: () => new Date() }, keepMs, signal: device.shutdownSignal });
  return { turns, routines: new Routines(turns.bots), dreaming: new Dreaming(turns.bots), views: new Views(runs.store) };
});

const { host, turns, routines, dreaming } = own;
for (const source of [turns.waking(onError), turns.actions, routines, dreaming]) host.wake(source);

const owner = personId('owner');
await turns.create(host.tenant, { bot: botId('main'), owner, name: 'Ada', instructions: 'Be short.' }, threadId('main'), 'Main', now());

const shutdown = async () => {
  await own.close();
  process.exit(0);
};
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
```

What you have to know about it:

- **The order.** The `Ear` has to exist when the Host opens. `attach` runs after the
  pairing and before the daemon starts, so everything that a device can report to is
  there. Wake the Bots only after `openPersonalHostDevice` has returned: it waits
  until the device has told the Host what it can do. A turn that starts before that
  is blocked, and stays so until `turns.retry`.
- **`Product` decides where a turn runs.** `place()` names the device, the model, the
  tools and the egress policy. The `runtime` of the `attach` context says what the
  daemon knows: `turnAdmitted({ deviceId, payload: { target } })`, accounts and quotas.
  When something changed that a waiting turn depends on, such as a login, call
  `turns.retry`.
- **The Bots need the memory of the daemon.** `daemon.status().agentMemoryMcp` must be
  `admitted`: Linux has what it needs, macOS and Windows x64 need the native helper
  that ships with the SDK. With `agentMemoryMcp: 'off'` the device refuses every turn
  of a Bot.
- **Read with `Views`.** Messages, answers, questions and cards stay for good. To
  hear of changes, call `host.runs.store.listenTenant(host.tenant)`, then read, then wait.
- **`agentEgress` is required.** It has no default. Pass an explicit
  `AgentEgressConfig` whose policy revision is the one of `Place.egress`.
- **Set `daemon.toolAuthorization` explicitly.** `DaemonConfig.toolAuthorization`
  supports `'auto'` or `'all'`; on an unattended headless Host with no
  interactive prompt, prefer `{ default: 'auto', onAsk: 'refuse' }` (plus
  explicit `rules` where needed) rather than leaving authorization unset.
- **Credential custody (`deviceCredentials`).** `openPersonalHostDevice` accepts an
  optional `options.deviceCredentials?: DeviceCredentialBackend` and
  `options.daemon?.deviceCredentials?: DeviceCredentialConfig`:
  - On Linux, when neither `options.deviceCredentials` nor
    `options.daemon?.deviceCredentials` is supplied, `openPersonalHostDevice` defaults
    to `daemon: { deviceCredentials: { filePath: paths.deviceCredentials } }`
    (`<storageRoot>/host/device-credentials.json`, mode `0600`). On macOS and
    Windows, omitting both uses the OS credential store.
  - Any platform may opt into `0600` private file custody via
    `daemon: { deviceCredentials: { filePath: '<abs-path>' } }` (kept outside
    `<storageRoot>/agents/` and `scratchRoot`).
  - Linux operators who explicitly want OS keyring (Secret Service) custody
    instead of `paths.deviceCredentials` — including keeping keyring custody on
    an existing Secret Service setup — pass `daemon: { deviceCredentials: {} }`
    (or inject `options.deviceCredentials`). When an OS keyring is selected and
    locked or unavailable, the daemon fails closed with no silent fallback to a
    file.

  See [device setup](device-setup.md) and [pairing boundary](#pairing-boundary)
  for custody rules.
- **Graceful shutdown.** `close()` is idempotent and closes in a fixed order: it
  aborts `shutdownSignal`, so no action starts any more, waits for what
  `registerCloseBeforeDevice` got, then runs `daemon.stop()`, `listener.close()` and
  `host.close()`. Close your own stores after it. `listener.close()` returns `503`
  for undispatched requests and waits for every already-dispatched handler to
  settle with no timeout, so custom route handlers must not wait on resources
  closed after `listener.close()`. A hook must not wait for `close()` itself. In the desktop template a call of
  `close()` inside `onEnded` only begins the close, so end the process and close your stores elsewhere.
- **Adapter options.** Pass `runtimeAllowlist`, `runtimes`,
  `runtimeInstallRoot`, `codexSandbox`, `runtimeEnvironment`, `nativeAssetRoot`,
  `sdkHelperHost`, and `piByokLauncher` to `createRuntimeAdapters`, not to
  `daemon` (the `createDaemonWithAdapters` config rejects `runtimes`,
  `runtimeInstallRoot`, `codexSandbox`, and `runtimeEnvironment`).
- **Agents that run without asking.** Pass `runWithoutAsking` to `daemon`: a
  boolean, or a function that reads the user's own setting for each offer. It is
  off by default, and agy, Grok and OpenCode are not used while it is off.

## Directory layout

`personalHostPaths(storageRoot)` lays out three directories under `storageRoot`:

| Path | Owner | Contents |
| --- | --- | --- |
| `<storageRoot>/host/` (`0700` on POSIX) | SDK | `host.sqlite` (WAL, `locking_mode = EXCLUSIVE`; runs, devices and everything about the Bots), `loopback-port` (atomic temp + `fsync` + hard-link claim), `device-credentials.json` (`0600` private device credential file; default on Linux when no credential backend or `daemon.deviceCredentials` is supplied). |
| `<storageRoot>/sdk/` | Daemon (`storeDir`) | `daemon.db` (WAL), `device.json` (`0600` non-secret enrollment projection), `audit.jsonl` (`0600`), `owned-processes/`, `tmp/`, `service-logs/`. |
| `<storageRoot>/agents/` | Daemon (`agentHome.hostStorageRoot = storageRoot`) | One directory per Bot Agent (`MEMORY.md`, `notes/`, opaque files, `.byok/`). |

## Linux `systemd` supervision

Run the Host as a dedicated non-root user with restrictive umask and a graceful
stop window so `SIGTERM` triggers `close()` before `SIGKILL`:

```ini
[Unit]
Description=Headless Personal Host
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=personal-host
Group=personal-host
WorkingDirectory=/var/lib/personal-host
Environment=PERSONAL_HOST_ROOT=/var/lib/personal-host/data
ExecStart=/usr/bin/node /opt/personal-host/main.mjs
UMask=0077
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

For user-scoped `systemd --user` services (which require
`loginctl enable-linger <user>` on headless hosts without an active login
session), `createService` (platform-dispatched) and
`generateSystemdUnit` in `@byok-sdk/platform` produce
`~/.config/systemd/user/<name>.service` with `Restart=always`,
`RestartPreventExitStatus=0`, and `RestartSec=10`, matching the `byok-agent`
exit-code contract (exit `0` stays stopped; non-zero restarts).

### Logs

- **`journalctl`:** inspect unit stdout/stderr and lifecycle transitions with
  `journalctl -u personal-host.service -n 200` (or
  `journalctl --user -u <name>.service` for user units).
- **`<storeDir>/service-logs/`:** when running `byok-agent start --service`,
  the daemon routes stdout/stderr into rotated `daemon.log` (`10 MiB`, `5`
  files, `0600`), while `service-stdout.log` and `service-stderr.log` retain
  pre-log startup errors and fatal Node output (rotated at `1 MiB`, `2` files
  at start). `byok-agent service-status` and `byok-agent doctor` report file
  sizes in `service-logs/`.

## Loopback `/healthz` and remote access boundary

`host: { healthz: true }` answers `GET /healthz` with `{ ok, uptimeMs }`: the process
is up. It says nothing about the device or the runtimes.

For routes of your own, `routes` receives `serverUrl` and returns a handler that sees
each request first. Returning `undefined` forwards the request to the Host. A health
route of your own must stay free of content: never include tokens, paths, prompts,
or tool output.

`listenLoopback` binds `127.0.0.1` only, validates an exact `Host` header,
refuses `Cookie`, disables CORS unless `allowedOrigins` is explicitly set,
limits request bodies to `2 MiB`, and supports optional `sameUidOnly` socket
owner checks.

Do **not** expose the embedded `listenLoopback` port on a public interface or
behind a bare unauthenticated reverse proxy: it has no external user
authentication or public E2EE framing. For remote phone or web access:

- Use a dedicated remote listener (never the embedded `listenLoopback` port)
  behind Tailscale (`tailscale serve --bg --https=443 http://127.0.0.1:<remote-port>`;
  see [mobile remote access setup](mobile-remote-access.md)).
- Or connect through an authenticated E2EE relay (`remote-bridge-v1`; see the
  [W11 live relay runbook](researches/2026-12-15-3167-w11-live-relay-runbook.md)).

## Backup and restore

### What to back up

1. **`<storageRoot>/host/`:** `host.sqlite`, `loopback-port`
   (keeping `loopback-port` preserves the device's loopback `serverUrl` across
   restores), and `device-credentials.json` (`0600`) when using the default
   Linux file custody.
2. **`<storageRoot>/sdk/`:** `daemon.db`, `device.json` (`0600`), and
   `audit.jsonl`. Do not carry stale runtime scratch (`tmp/exec/`) or live
   process records (`owned-processes/`) into a restore; a stale
   `owned-processes/` record blocks `daemon.start()` until verified gone and
   removed (see [storage layout](host-local-storage-layout.md)).
3. **`<storageRoot>/agents/`:** each Bot's Agent home (`MEMORY.md`, `notes/`,
   opaque files, and `.byok/`).
4. **Device credential entry:** `host/device-credentials.json` (`0600`), a
   custom `daemon.deviceCredentials.filePath` (outside `<storageRoot>/agents/`
   and `scratchRoot`), or the enrollment entry in the configured
   `DeviceCredentialBackend` / OS credential store (see
   [device setup](device-setup.md)). On POSIX, preserve the owning UID and
   `0600` mode (`(mode & 0o077) === 0`).

### Consistent snapshots (`VACUUM INTO`)

Never copy a live WAL-mode SQLite file without its `-wal` and `-shm` siblings.
Use `VACUUM INTO` via `node:sqlite` `DatabaseSync` to produce a single
self-contained, consistent snapshot file:

```js
import { DatabaseSync } from 'node:sqlite';

function snapshotSqlite(sourcePath, destPath) {
  const db = new DatabaseSync(sourcePath);
  try {
    db.exec(`VACUUM INTO '${destPath.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}
```

- `sdk/daemon.db` runs WAL without `locking_mode = EXCLUSIVE`, so `VACUUM INTO` can
  snapshot it online while the Host runs.
- `host/host.sqlite` opens with `PRAGMA locking_mode = EXCLUSIVE`
  (`packages/store/src/sqlite-support.ts`), which holds an exclusive lock until
  `host.close()`. Stop the Host via `SIGTERM` before running `VACUUM INTO` on it and
  before capturing a cross-store backup, so `host/`, `sdk/`, `agents/`, and the
  credential entry correspond to one quiescent point in time.

### Restore procedure

1. Ensure the Host service is stopped.
2. Create a fresh `storageRoot` with `host/` (`0700`), `sdk/`, and `agents/`
   owned by the non-root service user.
3. Restore `host.sqlite`, `loopback-port`, `sdk/daemon.db`,
   `sdk/device.json` (`0600`), and `agents/` from the same backup generation.
4. Restore the matching enrollment credential from the same backup generation:
   for file mode, place `host/device-credentials.json` (or the custom
   `daemon.deviceCredentials.filePath`, outside `<storageRoot>/agents/` and
   `scratchRoot`) owned by the service UID with mode `0600`
   (`(mode & 0o077) === 0` on POSIX); otherwise ensure the matching entry is
   present in the configured `DeviceCredentialBackend` or OS credential store.
   (`assertStoreBound` matches `deviceId`, `tenantId`, and `devicePublicKey`
   between `sdk/device.json` and the credential entry, not the literal
   `storageRoot` path.) Copying only SQLite snapshots and `sdk/device.json`
   without the matching `0600` credential file fails closed with
   `PersonalHostPairingError` (`re_pair_required`), and restoring the
   credential file with group or world permissions (e.g., `0644`) is refused
   on POSIX.
5. Start the Host and confirm `/healthz` returns `200`, `deviceId` matches
   the pre-backup identity, and `Views` shows the threads, turns and routines.

`examples/desktop-bot-app/src/host/personal-host.test.ts` covers `VACUUM INTO`
backup and restore into a fresh `storageRoot` with file custody: it fails closed
with `PersonalHostPairingError` (`re_pair_required`) without
`device-credentials.json`, and with it keeps `deviceId` and the turns, and completes
a new turn.

### `PersonalHostPairingError` on restore divergence

If the restored stores and credential entry disagree, `openPersonalHostDevice` closes
everything it opened, leaves both stores unchanged, and throws
`PersonalHostPairingError` (re-export of `EmbeddedPairingError`):

| `reason` | Cause | Operator action |
| --- | --- | --- |
| `enrollment_missing` | `sdk/` is unpaired while `host/host.sqlite` already lists devices. | Restore the matching `sdk/` backup (or intentionally provision a fresh `storageRoot`). |
| `device_unknown` | `sdk/device.json` names a `deviceId` absent from `host/host.sqlite`. It is also what an upgrade from 0.57 meets, see [below](#upgrade-and-rollback). | Restore matching `host/` and `sdk/` snapshots from the same backup generation. |
| `re_pair_required` | `sdk/device.json` exists, but its credential entry is missing from the credential store. | Restore the matching credential entry, or intentionally start from a fresh `storageRoot`. |
| `store_not_bound` | The credential store entry belongs to a different enrollment (`deviceId`, `tenantId`, or `devicePublicKey` mismatch). | Restore the matching credential entry or `sdk/device.json` from the same enrollment. |

## Upgrade and rollback

**From 0.57 to this version.** The Host keeps everything in the new file
`host/host.sqlite`. It does not read `host/server.sqlite` and `host/k8.sqlite` of an
older version, and leaves them as they are. On an old `storageRoot`, the start
therefore stops with `PersonalHostPairingError` (`device_unknown`): the device in
`sdk/` is paired with a Host that is new. Start with a fresh `storageRoot`, and make
the Bots again. What the old Bots remembered stays in the files of the old
`agents/<bot id>/`. To go back, start the old version on the old `storageRoot`.

For `byok-agent`-packaged services, use `createServiceInstallation` from
`@byok-sdk/cli` (demonstrated in
[`examples/service-upgrade`](../examples/service-upgrade/README.md) and used by
`byok-agent install --payload`). It runs one version at a time: to replace it,
`uninstall`, then `install` the new payload. See
[device setup: Versioned installs](device-setup.md#versioned-installs) and the
[upgrade manifest](upgrade-manifest.md) for payload structure (`byok-payload.json`
with SHA-256 digests), what `uninstall` removes, and `ServiceInstallationError`:

- **`precheck` stores:** the precheck program reports
  `{ "stores": ServiceStoreVerdict[] }` listing every store the candidate
  rewrites (both SDK `daemon.db` and Host SQLite stores). The installation
  snapshots those stores before it starts the service and restores them when
  the install fails.
- **Multi-store services:** provide `daemonStores()` and `healthCheck` so the
  installation verifies no live owner holds any store before it installs.
- **Enrollment cleanup:** `uninstall` preserves stores and enrollment; use
  `clearDeviceEnrollment` explicitly when retiring a device.

For a custom binary not wrapped by `byok-agent`, follow the
same sequence: stop with `SIGTERM`, snapshot
`host.sqlite` and `sdk/daemon.db` with `VACUUM INTO`, switch
the binary, verify `/healthz` and `deviceId`, and on failure stop the new
binary and restore the previous binary plus matching store snapshots together.

## Pairing boundary

`openPersonalHostDevice` performs **self-pairing only** (`daemon.pairEmbedded`):
a fresh `storageRoot` pairs once against its own embedded loopback server, and
subsequent starts reconcile that identity without re-pairing. It does not expose
remote device pairing, multi-device enrollment, or external pairing UI routes.

- Run the Host as a dedicated non-root OS user (never `root` or `SYSTEM`). That
  user owns `<storageRoot>` (`0700`) and the device credential store entry.
- Keep device credentials outside `<storageRoot>/agents/` and `scratchRoot`.
- For CLI pairing (`byok-agent pair`), E2EE enrollment, and OS credential store
  details, follow [device setup](device-setup.md).
