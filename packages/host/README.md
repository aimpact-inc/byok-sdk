# @byok-sdk/host

Environment-neutral BYOK coordination kernel (`createByokCloud`), Host execution core, and Node-only embedded loopback server (`@byok-sdk/host/node`).

```ts
import { createByokCloud, createWebCrypto, createHmacTokenSigner } from '@byok-sdk/host';
import { createByokServer, HostLedger, listenLoopback } from '@byok-sdk/host/node';
```

Subpaths: root (Worker-safe, zero Node built-ins), `./node` (Node-only embedded server and SQLite Host ledger), `./experimental/saas-host`.

Apache-2.0 licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
