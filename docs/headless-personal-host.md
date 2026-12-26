# Headless Personal Host Operations

This guide covers deploying and operating one headless Personal Host assembled
with `@byok-sdk/cli` (`openPersonalHostDevice`, `personalHostPaths`) and
`@byok-sdk/bot-collaboration/node` (`connectPersonalHostBot`, `lateServerConsumers`)
against current `origin/main` APIs. For `DaemonConfig` fields, OS credential custody,
and CLI daemon commands (`byok-agent`), see [device setup](device-setup.md). For
Agent-home containment and retention, see the
[storage layout contract](host-local-storage-layout.md).

## Minimal assembly

`openPersonalHostDevice` (`@byok-sdk/cli`) composes the embedded `@byok-sdk/host/node`
server on `127.0.0.1` and the `@byok-sdk/device` daemon paired to that server via
`daemon.pairEmbedded(server)`. `connectPersonalHostBot` (`@byok-sdk/bot-collaboration/node`)
attaches the K8 `BotCollaboration` Host on `HostLedger` (tenant `product:<productId>`),
keeping `@byok-sdk/cli` decoupled from `@byok-sdk/bot-collaboration`. It binds loopback only,
has no default `agentEgress`, and exposes extension ports for runtimes, daemon policy,
loopback routes, and K8 options.

```ts
import { openPersonalHostDevice, personalHostPaths } from '@byok-sdk/cli';
import { connectPersonalHostBot, lateServerConsumers } from '@byok-sdk/bot-collaboration/node';
import { createRuntimeAdapters } from '@byok-sdk/worker';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import type { ToolAuthorizationPolicy } from '@byok-sdk/runtime';

const storageRoot = process.env.PERSONAL_HOST_ROOT!; // absolute, mode 0700
const paths = personalHostPaths(storageRoot);
const agentEgressPolicy: AgentEgressPolicy = { /* your admitted policy */ };
const toolAuthorization: ToolAuthorizationPolicy = {
  default: 'auto',
  onAsk: 'refuse', // unattended Host has no interactive prompt
};

const adapters = createRuntimeAdapters({
  runtimeAllowlist: ['pi', 'claude', 'codex'],
});
const consumers = lateServerConsumers();

const deviceHost = await openPersonalHostDevice({
  productId: 'acme-personal-host',
  productName: 'Acme Personal Host',
  releaseVersion: '1.0.0',
  storageRoot,
  adapters,
  agentEgress: { policy: agentEgressPolicy },
  daemon: { toolAuthorization },
  serverOptions: { wake: consumers.wake, agentMessage: consumers.agentMessage },
  routes: () => (request) => {
    if (request.method === 'GET' && new URL(request.url).pathname === '/healthz') {
      return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    }
    return undefined; // fall through to server.hono.fetch(request)
  },
});

const botHost = await connectPersonalHostBot({
  productId: 'acme-personal-host',
  k8Ledger: paths.k8Ledger,
  server: deviceHost.server,
  deviceId: deviceHost.deviceId,
  runtime: deviceHost.runtime,
  consumers,
  bot: ({ deviceId, bot }) => ({
    providers: myProviders,
    botId: 'main',
    execution: myExecutionTemplate(deviceId),
    connector: myCardConnector(bot),
  }),
});

const shutdown = async () => {
  await botHost.close();
  await deviceHost.close();
  process.exit(0);
};
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
```

Key contract details on `origin/main`:

- **`agentEgress` is required.** `PersonalHostOptions.agentEgress` has no
  default; pass an explicit `AgentEgressConfig` matching the policy revision in
  your execution template.
- **Set `daemon.toolAuthorization` explicitly.** `DaemonConfig.toolAuthorization`
  supports `'auto'` or `'all'`; on an unattended headless Host with no
  interactive prompt, prefer `{ default: 'auto', onAsk: 'refuse' }` (plus
  explicit `rules` where needed) rather than leaving authorization unset.
- **Credential custody (`deviceCredentials`).** `openPersonalHost` accepts an
  optional `options.deviceCredentials?: DeviceCredentialBackend` and
  `options.daemon?.deviceCredentials?: DeviceCredentialConfig`:
  - On Linux, when neither `options.deviceCredentials` nor
    `options.daemon?.deviceCredentials` is supplied, `openPersonalHost` defaults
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
- **Graceful shutdown.** `host.close()` is idempotent and closes in fixed order:
  abort the shutdown signal, refuse unbound late server consumers,
  `bot.close()`, `daemon.stop()`, `listener.close()`, `server.close()`, and
  `ledger.close()`. `listener.close()` returns `503` for undispatched requests
  and waits for every already-dispatched handler to settle with no timeout, so
  custom route handlers must not wait on resources closed after
  `listener.close()`.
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
| `<storageRoot>/host/` (`0700` on POSIX) | SDK | `server.sqlite` (WAL, `locking_mode = EXCLUSIVE`), `k8.sqlite` (WAL, tenant `product:<productId>`), `loopback-port` (atomic temp + `fsync` + hard-link claim), `device-credentials.json` (`0600` private device credential file; default on Linux when no credential backend or `daemon.deviceCredentials` is supplied). |
| `<storageRoot>/sdk/` | Daemon (`storeDir`) | `daemon.db` (WAL), `device.json` (`0600` non-secret enrollment projection), `audit.jsonl` (`0600`), `owned-processes/`, `tmp/`, `service-logs/`. |
| `<storageRoot>/agents/` | Daemon (`agentHome.hostStorageRoot = storageRoot`) | One directory per Bot Agent (`MEMORY.md`, `notes/`, opaque files, `.byok/`). |

## Linux `systemd` supervision

Run the Host as a dedicated non-root user with restrictive umask and a graceful
stop window so `SIGTERM` triggers `host.close()` before `SIGKILL`:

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
session), `createServiceLifecycle` (platform-dispatched) and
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

`PersonalHostOptions.routes` receives `serverUrl` and returns a handler invoked
before `server.hono.fetch(request)`. Returning `undefined` forwards the request
to the SDK server. Keep `/healthz` responses content-free (`{ ok: true }`,
`Cache-Control: no-store`): never include tokens, paths, prompts, or tool output.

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

1. **`<storageRoot>/host/`:** `server.sqlite`, `k8.sqlite`, `loopback-port`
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

- `host/k8.sqlite` and `sdk/daemon.db` run WAL without `locking_mode = EXCLUSIVE`,
  so `VACUUM INTO` can snapshot them online while the Host runs.
- `host/server.sqlite` opens with `PRAGMA locking_mode = EXCLUSIVE`
  (`packages/store/src/sqlite-support.ts`), which holds an exclusive lock until
  `server.close()`. Stop the Host via `SIGTERM` (`host.close()`) before running
  `VACUUM INTO` on `server.sqlite` and before capturing a cross-store backup so
  `host/`, `sdk/`, `agents/`, and the credential entry correspond to one
  quiescent point in time.

### Restore procedure

1. Ensure the Host service is stopped.
2. Create a fresh `storageRoot` with `host/` (`0700`), `sdk/`, and `agents/`
   owned by the non-root service user.
3. Restore `server.sqlite`, `k8.sqlite`, `loopback-port`, `sdk/daemon.db`,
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
5. Start the Host and confirm `/healthz` returns `200`, `host.deviceId` matches
   the pre-backup identity, and threads/Turns/Routines read back cleanly.

`packages/bot-collaboration/src/personal-host-ops.test.ts` covers `VACUUM INTO`
backup and restore into a fresh `storageRoot`, preserving `deviceId`,
thread/Turn snapshots, and a single-occurrence Routine, as well as file-mode
`0600` `device-credentials.json` backup/restore verification (failing closed
with `PersonalHostPairingError` `re_pair_required` when omitted, then
reopening and completing a post-restore Turn once restored with mode `0600`).

### `PersonalHostPairingError` on restore divergence

If the restored stores and credential entry disagree, `openPersonalHost` closes
everything it opened, leaves both stores unchanged, and throws
`PersonalHostPairingError` (re-export of `EmbeddedPairingError`):

| `reason` | Cause | Operator action |
| --- | --- | --- |
| `enrollment_missing` | `sdk/` is unpaired while `host/server.sqlite` already lists devices. | Restore the matching `sdk/` backup (or intentionally provision a fresh `storageRoot`). |
| `device_unknown` | `sdk/device.json` names a `deviceId` absent from `host/server.sqlite`. | Restore matching `host/` and `sdk/` snapshots from the same backup generation. |
| `re_pair_required` | `sdk/device.json` exists, but its credential entry is missing from the credential store. | Restore the matching credential entry, or intentionally start from a fresh `storageRoot`. |
| `store_not_bound` | The credential store entry belongs to a different enrollment (`deviceId`, `tenantId`, or `devicePublicKey` mismatch). | Restore the matching credential entry or `sdk/device.json` from the same enrollment. |

## Upgrade and rollback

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

For a custom `openPersonalHost` binary not wrapped by `byok-agent`, follow the
same sequence: stop with `SIGTERM` (`host.close()`), snapshot
`server.sqlite`, `k8.sqlite`, and `sdk/daemon.db` with `VACUUM INTO`, switch
the binary, verify `/healthz` and `deviceId`, and on failure stop the new
binary and restore the previous binary plus matching store snapshots together.

## Pairing boundary

`openPersonalHost` performs **self-pairing only** (`daemon.pairEmbedded(server)`):
a fresh `storageRoot` pairs once against its own embedded loopback server, and
subsequent starts reconcile that identity without re-pairing. It does not expose
remote device pairing, multi-device enrollment, or external pairing UI routes.

- Run the Host as a dedicated non-root OS user (never `root` or `SYSTEM`). That
  user owns `<storageRoot>` (`0700`) and the device credential store entry.
- Keep device credentials outside `<storageRoot>/agents/` and `scratchRoot`.
- For CLI pairing (`byok-agent pair`), E2EE enrollment, and OS credential store
  details, follow [device setup](device-setup.md).
