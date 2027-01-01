# @byok-sdk/cli

Operator CLI (`byok-agent`), SDK-reserved helper binaries (`byok-agent-memory-mcp`, `byok-agent-message-mcp`, `byok-agent-result-mcp`, `byok-pi-rpc`, `byok-pi-prepared`, `byok-pi-durable`, `byok-pi-provider-launcher`), service lifecycle management, diagnostics, support bundles, and single-file packaging helpers (`./packaging`).

Installs and runs cleanly without `@byok-sdk/bot-collaboration`.

```ts
import { createDaemon, diagnoseDevice, inspectDaemonStores } from '@byok-sdk/cli';
import { byokSdkPackaging } from '@byok-sdk/cli/packaging';
```

See the [diagnostics and recovery guide](../../docs/agent-diagnostics-integration.md) and [device setup guide](../../docs/device-setup.md).

Subpaths: `./packaging`.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Brain dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
