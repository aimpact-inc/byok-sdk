# @byok-sdk/platform

OS platform primitives for device daemons and operator tooling: OS keychain/credential custody, process-group lifecycle and Windows Job Objects (via optional `koffi`), managed service wrappers (launchd, systemd user, WinSW), login shell environment capture, and native Agent memory filesystem helper bindings.

```ts
import { createService, resolveSdkReservedHelperBin } from '@byok-sdk/platform';
```

Subpaths: `./testing`.

`resolveSdkReservedHelperBin` finds the helper scripts of `@byok-sdk/cli`, an optional peer. Install it in the same project, or pass a `SdkHelperHostConfig`.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
