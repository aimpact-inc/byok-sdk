# @byok-sdk/kernel

Zero-dependency coordination kernel primitives: branded tenant identifiers, core error classes, approval/attempt/run state-machine rules, and retention bounds. Runtime-neutral across QuickJS, Cloudflare Workers, browsers, and Node.js.

```ts
import { tenantId, ByokCoreError, isCoreError } from '@byok-sdk/kernel';
```

Subpaths: `./approval`, `./attempt`, `./run`.

Apache-2.0 licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
