## Memory changes and projections of the Host removed (#3503)

A Host can no longer change, restore or read an Agent's memory through the SDK. Only the Agent's own tasks and the nights of its Bot change it. `agentMemoryCommit`, the memory tools, the `MEMORY.md` of a fresh task and the local export `DaemonConfig.agentMemoryExport` stay. There is no compatibility alias.

The packages below are the ones of 0.57.

- **Removed from `@byok-sdk/client`:** `DaemonConfig.agentMemory`, `DaemonConfig.agentMemoryIntents`, `AgentMemoryIntentNoticeError`, `AgentMemoryOutboxVersionUnsupportedError`, their types and constants, and the daemon event `agent-memory-intent-integrity`. The device no longer advertises `agent-memory-intent.v1`.
- **Removed from `@byok-sdk/server`:** `enqueueAgentMemoryIntentNotice`, and in `./execution-core` `HostMemoryPage`, `MemoryBlockedError`, `memoryRevision`, `EMPTY_MEMORY_REVISION`, `HostOptions.memory`, `HostLedger.retiredMemoryIntent`, `CompactionOptions.acknowledgedMemoryIntentIds` and the two memory counts of `CompactionResult`.
- **Removed from `@byok-sdk/cloud`, `@byok-sdk/cloud-dataplane` and `@byok-sdk/core`:** `enqueueAgentMemoryIntentNotice`, `eraseAgentMemoryProjection`, the options `agentMemoryProjectionStore` and `agentMemoryProjectionAuthorizer`, the capability `agent.memory.projection`, the route `POST /byok/agent-memory-projections`, the `agent_memory_projection_*` error codes, `PostgresAgentMemoryProjectionStore` and `agentMemoryIntentOperationDigest`.
- **Removed from `@byok-sdk/protocol`:** the HTTP schemas of the intent and the projection, `BYOK_AGENT_MEMORY_PROJECTIONS_PATH`, `AGENT_MEMORY_PROJECTION_CAPABILITY`, and the transport and projection ports of `./agent-memory`. Wire v9 does not change: the message type `agent.memory.intent.available`, the capability name `agent-memory-intent.v1` and the sealed category `memory-projection` stay.
- **Changed:** a macOS or Windows daemon whose memory helper fails verification now starts without `agent-memory-commit-on-success` in every case. Only a daemon with `agentMemoryIntents` refused to start before.

Upgrade the devices before the Host. If the Host goes first, a 0.57 device with an open memory notice cannot fetch the intent: its cursor stays at the notice, and the messages after it are handled but sent again until the device is upgraded.

**Before you upgrade a device:**

1. Let each pending memory intent and each restore of its Agents end on the 0.57 Host. An upgraded device acknowledges a waiting notice, does not change the file and sends no completion. The messages after the notice are delivered. An intent that was still open stays open on the 0.57 Host, and a restore in state `applying` keeps the queue of that Agent blocked there.
2. Delete `agentMemory` and `agentMemoryIntents` from the embedded daemon configuration. `createDaemon` refuses them with the issue `unknown_field`.

**Before you upgrade the Host.** The new Host reads neither the ledger nor the database of 0.57 ("New databases for a Host"). Let what is open there end first (steps 2 and 3 need devices that are still on 0.57, because an upgraded device sends no result for an intent):

1. The hosted snapshots stay in the old database, and nothing takes them over. Erase them with `eraseAgentMemoryProjection(tenant, agentId)` when you keep that database for longer.
2. In each `HostLedger`, let the open memory intents end. An open `replace` intent keeps its file text in the old file.
3. End every restore. `cancelRestore` cancels one that is still `preparing`; one that is `applying` ends only when its last file intent has a result, so let the device finish it. After the upgrade nothing can finish a restore.
4. Delete `HostOptions.memory` and your memory routes. Remove `agent.memory.projection` from a capability declaration that you write by hand: nothing refuses the name now, but no route serves it.

**After the upgrade:**

- A 0.57 device that still posts a projection gets HTTP 404. Its tasks are not affected; it keeps the snapshot in its local outbox.
- It works when a task with `agentMemoryCommit` still changes `MEMORY.md` and the next task of the Agent knows it.
- To repair a `MEMORY.md` that is over its limit, send a write task with `agentMemory: 'none'` and no `agentMemoryCommit`, or edit the file on the device (`docs/protocol.md`, section 2.2).
- An Agent home can keep `.byok/agent-memory-intents-v1.json` and `.byok/agent-memory-redacted-outbox-v2.json`. The SDK does not read or delete them. Delete them by hand if you want to.
- The copy-and-own example `examples/byok-mcp-server` has no `byok_memory_read` tool. A stored key with a `memory.*` scope still works and gets nothing for that scope.
