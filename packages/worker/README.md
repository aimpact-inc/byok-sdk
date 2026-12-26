# @byok-sdk/worker

Concrete agent runtime adapters (`./pi`, `./claude`, `./codex`, `./opencode`, `./agy`, `./grok`, `./dsh`), Pi runtime host and todo worker bundles, runtime environment builders, and npm ACP child drivers.

```ts
import { PiAdapter } from '@byok-sdk/worker/pi';
import { buildRuntimeEnvironment, copyPiRuntimeAssets } from '@byok-sdk/worker';
```

Subpaths: `./agy`, `./claude`, `./codex`, `./dsh`, `./grok`, `./opencode`, `./pi`, `./pi-runtime-host`, `./testing`.

Apache-2.0 licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
