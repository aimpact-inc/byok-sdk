# @byok-sdk/worker

Concrete agent brain adapters (`./pi`, `./claude`, `./codex`, `./opencode`, `./agy`, `./grok`, `./dsh`), Pi brain host and todo worker bundles, brain environment builders, and npm ACP child drivers.

```ts
import { PiAdapter } from '@byok-sdk/worker/pi';
import { buildBrainEnvironment, copyPiBrainAssets } from '@byok-sdk/worker';
```

Subpaths: `./agy`, `./claude`, `./codex`, `./dsh`, `./grok`, `./opencode`, `./pi`, `./pi-runtime-host`, `./testing`.

The daemon and the Pi adapter start helper scripts from `@byok-sdk/cli`. Install it in the same project, or set `sdkHelperHost` in a single-file product.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Brain dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
