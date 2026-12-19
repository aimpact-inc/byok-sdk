## Split @byok-sdk/bot-collaboration/testing/host from ./testing

`@byok-sdk/bot-collaboration/testing` now exports only pure conformance vectors and K4 fixtures (`policy`, `template`), matching the Worker-loadable `@byok-sdk/bot-collaboration/host-kit` closure (`724 KB` normalized bytes, no `@byok-sdk/client`, `@hono/node-server`, or Node process/filesystem builtins).

The local L test Host helpers have moved to the new `@byok-sdk/bot-collaboration/testing/host` subpath with no compatibility re-export on `./testing`:

- `openLTestHost`
- `ResultStubAdapter`
- `ResultStubSession`
- `type LTestHost`

Update local-Host test imports to:

```ts
import { openLTestHost, ResultStubAdapter, type LTestHost, type ResultStubSession } from '@byok-sdk/bot-collaboration/testing/host';
```

Keep vector and fixture imports (`commitVectors`, `seedCollaboration`, `SYNC_OPTIONS`, `policy`, `template`, etc.) on `@byok-sdk/bot-collaboration/testing`.
