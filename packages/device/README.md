# @byok-sdk/device

Device-side daemon brain, long-poll session transport, task runner, Agent home storage, SQLite local task journal and provider profile custody, Agent memory service, assertion client, MCP server core, and local control channel.

```ts
import { createDaemonWithAdapters, AgentHomeManager, SqliteProviderProfileStore } from '@byok-sdk/device';
import { AgentMemoryService } from '@byok-sdk/device/agent-memory';
import { requestDeviceAssertion } from '@byok-sdk/device/assertion-client';
import { serveMcpOverStdio } from '@byok-sdk/device/mcp-server';
```

Subpaths: `./agent-memory`, `./assertion-client`, `./host-layout`, `./mcp-server`, `./mcp-server/http`, `./internal/cli-control`.

The daemon and the Pi adapter start helper scripts from `@byok-sdk/cli`. Install it in the same project, or set `sdkHelperHost` in a single-file product.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Brain dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
