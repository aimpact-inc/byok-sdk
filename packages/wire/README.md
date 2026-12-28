# @byok-sdk/wire

Frozen BYOK wire protocol contracts: envelope schemas, message payloads, HTTP route constants, canonical device/task proof signing, sealed payloads, direct-channel framing, and Agent memory wire codecs. Runtime-neutral across Cloudflare Workers, browsers, and Node.js. In QuickJS, use the subpaths: the root needs `Intl.Segmenter`.

```ts
import { encodeEnvelope, decodeEnvelope, VERSION } from '@byok-sdk/wire';
import { openSealedContent, sealContent } from '@byok-sdk/wire/sealed-payload';
```

Subpaths: `./constants`, `./crypto`, `./sealed-payload`, `./direct-channel`, `./agent-memory`.

Apache-2.0 licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
