# @byok-sdk/runtime

Runtime adapter contracts, provider profile validation and routing, tool authorization gates, prepared-prompt frames, and runtime environment policies.

```ts
import { parseModelProviderProfile, exactProviderProfileBinding } from '@byok-sdk/runtime';
import { isPortableSecretValue, providerAuthModesForAdapter } from '@byok-sdk/runtime/provider-profile';
```

Subpaths: `./provider-profile` (runtime-neutral, zero Node built-ins, QuickJS-safe), `./testing`.

Apache-2.0 licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
