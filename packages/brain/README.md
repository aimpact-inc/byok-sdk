# @byok-sdk/brain

Brain adapter contracts, provider profile validation and routing, tool authorization gates, prepared-prompt frames, and brain environment policies.

```ts
import { parseModelProviderProfile, exactProviderProfileBinding } from '@byok-sdk/brain';
import { isPortableSecretValue, providerAuthModesForAdapter } from '@byok-sdk/brain/provider-profile';
```

Subpaths: `./provider-profile` (brain-neutral, zero Node built-ins, QuickJS-safe), `./testing`.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Brain dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
