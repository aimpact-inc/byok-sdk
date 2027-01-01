# @byok-sdk/wire

Frozen BYOK wire protocol contracts: envelope schemas, message payloads, HTTP route constants, canonical device/task proof signing, sealed payloads, direct-channel framing, and Agent memory wire codecs. Brain-neutral across Cloudflare Workers, browsers, and Node.js. In QuickJS, use the subpaths: the root needs `Intl.Segmenter`.

```ts
import { encodeEnvelope, decodeEnvelope, VERSION } from '@byok-sdk/wire';
import { Opener, Sealer } from '@byok-sdk/wire/sealed-payload';
```

Subpaths: `./constants`, `./crypto`, `./sealed-payload`, `./direct-channel`, `./agent-memory`.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Brain dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
