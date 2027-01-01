# @byok-sdk/kernel

Zero-dependency coordination kernel primitives: branded tenant identifiers, core error classes, approval/attempt/run state-machine rules, and retention bounds. Brain-neutral across QuickJS, Cloudflare Workers, browsers, and Node.js.

```ts
import { tenantId, ByokCoreError, isCoreError } from '@byok-sdk/kernel';
```

Subpaths: `./approval`, `./attempt`, `./run`.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Brain dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
