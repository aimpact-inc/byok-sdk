# @byok-sdk/device

Device-side daemon runtime, long-poll session transport, task runner, Agent home storage, SQLite local task journal and provider profile custody, Agent memory service, assertion client, MCP server core, and local control channel.

```ts
import { createDaemonWithAdapters, AgentHomeManager, SqliteProviderProfileStore } from '@byok-sdk/device';
import { AgentMemoryService } from '@byok-sdk/device/agent-memory';
import { requestDeviceAssertion } from '@byok-sdk/device/assertion-client';
import { serveMcpOverStdio } from '@byok-sdk/device/mcp-server';
```

Subpaths: `./agent-memory`, `./assertion-client`, `./host-layout`, `./mcp-server`, `./mcp-server/http`, `./internal/cli-control`.

Apache-2.0 licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
