# @byok-sdk/host

The Host gives the work of users to their devices. It pairs devices, serves the routes that the daemon calls, keeps the runs
and tells the product what became of them. Its rules are those of byok-rust
([ADR-0094](../../docs/adr/ADR-0094-align-with-rust.md)).

## In one process, on SQLite

```ts
import { openEmbeddedHost } from '@byok-sdk/host/node';
import { runId } from '@byok-sdk/kernel';
import { DEFAULT_RUN_RETRY } from '@byok-sdk/kernel/run';

const host = await openEmbeddedHost({ productId: 'my-product', path: './host.sqlite', keepMs: 90n * 86_400_000n });
// Serve `host.fetch`, and give the code of `host.createPairingCode()` to the daemon.

await host.runs.submit(host.tenant, {
  run: runId('summary-1'), // The same id with the same work is the same run.
  installation, // The device, from `host.app.listDevices(host.tenant)`.
  offer, // A `HostOfferPlainPayload` or `HostOfferSealedPayload` of `@byok-sdk/wire`.
  home: { access: 'writer' },
  wait: 3_600_000n,
  retry: DEFAULT_RUN_RETRY,
}, BigInt(Date.now()));
for await (const seen of (await host.app.watch(host.tenant, runId('summary-1')))!) console.log(seen);
```

`openEmbeddedHost` has the timer for runs, rows with a time and maintenance. [`examples/basic`](../../examples/basic/README.md)
is a whole Host with a page.

## As a service, on Postgres and R2

Compose `Runs` and `App` over the stores of `@byok-sdk/store/postgres`, in Node or on Cloudflare Workers. The service has a
timer of its own for `Runs.advance`, `Runs.clean`, `App.finishRevocations` and `App.runMaintenance`.
[`host.ts` of the Worker example](../../examples/hosted-bot-collaboration-worker/src/host.ts) has all of it, and the
[hosted Host contract](../../docs/hosted-host-contract.md) says what the service has to keep to.

## Entries

| Entry | Contents |
| --- | --- |
| `@byok-sdk/host` | `App`: routes, devices, members, `watch`, maintenance. `Runs`: submissions, cancellation, approvals, steers, messages and homes of Agents, `clean` and `redact`. `Schedule`: the next local time of a routine. Token signer and Web Crypto. Runs without Node |
| `@byok-sdk/host/extensions` | Tools of the product for an Agent, connectors with their credentials, and `Actions`: effects elsewhere that are never carried out twice. Runs without Node |
| `@byok-sdk/host/node` | `openEmbeddedHost`, `Alarm` and `listenLoopback` |

- [Host guide](../../docs/host-execution-core.md): queues, attempts, cancellation, what goes into one commit, routines
- [Security](../../docs/security.md#hosted-surface-threat-model): who can read what
- [Upgrade from 0.57](https://github.com/aimpact-inc/byok-sdk/issues/3611)

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Brain dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
