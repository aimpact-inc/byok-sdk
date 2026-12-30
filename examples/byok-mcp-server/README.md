# MCP server for an external Bot

This example lets a Bot that you do not host, for example a Grok Bot or a Hermes
Agent, start coding tasks and routines on the paired devices of your product. The
Bot is an MCP client with a key. Copy the code and own it.

It shows three things about the SDK:

- **Work and rows of your product in one commit.** The run of a task, its owner and
  the used quota are stored together, or not at all.
- **Schedules.** A routine is one row with a wake time. Starting its run and moving
  the wake time is one commit.
- **Recovery without a recovery step.** A crash at any moment neither loses work nor
  starts it twice, so there is nothing to repair at startup.

There is no listener, no admin route and no default key here. Your Host has those.

- [Grok Bot client guide](docs/grok-bot.md)
- [Hermes Agent client guide](docs/hermes.md)

## Host composition

```ts
import type { EmbeddedHost } from '@byok-sdk/host/node';
import { BetaLedger, Routines, createBetaMcpServer, createRoutineTools, createTaskTools, type TaskToolOptions } from './src/index';

export function composeMcp(host: EmbeddedHost, origin: string, sdkOrigin: string, egressPolicy: TaskToolOptions['egressPolicy']) {
  const ledger = new BetaLedger(host);
  const routines = new Routines({ host, ledger, waitMs: 3_600_000, lateAfterMs: 300_000 });
  host.wake(routines); // The alarm of the Host starts what is due.
  const endpoint = createBetaMcpServer({ ledger, origin, serverInfo: { name: 'byok-host', version: '1' }, tools: [
    ...createTaskTools({ host, ledger, egressPolicy, blobBaseUrl: sdkOrigin }),
    ...createRoutineTools({ host, ledger, routines, egressPolicy }),
  ] });
  return { ledger, endpoint };
}
```

- `host` comes from `openEmbeddedHost`. The example keeps its rows in the store of
  the Host and has no file of its own.
- `origin` is the public origin of the MCP endpoint. Mount `endpoint.fetch` there,
  behind your TLS. Use HTTPS, or HTTP on loopback.
- `sdkOrigin` is the origin where you serve `host.fetch`. Download URLs of artifacts
  start with it.
- `egressPolicy` goes with each task. The daemon must accept it: set `agentHome` and
  `agentEgress: { policy }` there.
- `waitMs` is how long a run of a routine waits for its device. A run that starts
  more than `lateAfterMs` after its time is marked as a catch-up.
- Call `endpoint.close()` before `host.close()`.

## How the code is divided

| File | What it does |
| --- | --- |
| `src/http.ts` | Checks the key of each request, and shows a key only the tools of its scopes |
| `src/tools.ts` | The task tools |
| `src/routines.ts` | The routines: their rows, their start on time, and their tools |
| `src/ledger.ts` | Keys, quota, and which key owns which task |
| `src/rows.ts` | Reads and writes rows, and tries again when another change came first |
| `src/model.ts` | Checks and types of the input |

## Keys

Only code of your Host calls `ledger.issueKey`. It takes a label, scopes, device IDs,
runtimes, an optional AgentRef and optional limits, and returns `{ token, key }` once.
Put the token in the credential field of the Bot, and do not log it. The store has only
a salted digest of its 256-bit secret, which is compared in constant time.

- A missing, unknown, wrong or revoked key gets the same HTTP 401.
- What a key may do never changes. To change it, revoke the key and issue another one.
  The tasks of the old key do not move to it.
- The scopes are `tasks.dispatch`, `tasks.read`, `tasks.cancel`, `artifacts.read`,
  `routines.read`, `routines.write`, `memory.read` and `memory.write`. No tool uses the
  `memory.*` scopes. Dispatch, routine and memory scopes need an AgentRef: the work of
  the key runs as that Agent.
- A key sees only its own tasks and routines. A foreign ID and an ID that does not
  exist get the same `not_found`.
- `revokeKey` ends the sessions of the key. It does not stop a run that started. The
  routines of the key start nothing more: at its next time, a routine sees that its key
  is revoked, completes and gives its slot back.

## How a task starts once

`submitTask` gives the run and these rows to one `runs.apply`:

- the task: which key owns it, and a hash of the arguments;
- the use of the key: its open tasks, and the submits of the last hour;
- without a `clientRequestId`: the last task with the same arguments.

It also names the row of the key as a check, so a key that is revoked at the last moment
starts nothing. Two submits at the same time both change the row of the use. The second
one finds that its rows are no longer current, reads them again and counts again, so a
burst cannot go over the limit.

When the process stops before the commit, nothing is stored and nothing is charged. When
it stops after the commit, only the answer is lost. The Bot sends the same request in both
cases, and gets one task:

- The ID of the run follows from the tenant, the key and the `clientRequestId`, so the
  same request finds its run, with no time limit. The same `clientRequestId` with other
  arguments gives `idempotency_conflict`.
- Without a `clientRequestId`, the same arguments mean the same task for 15 minutes after
  its first submit. To run them again earlier, send a new `clientRequestId`.
- A repeated request keeps the first device and uses no quota.

## Limits of a key

| Limit | Default | Refusal |
| --- | --- | --- |
| Open tasks | 4 | `quota_exceeded` |
| New tasks in one hour | 60 | `quota_exceeded` |
| Active routines | 8 | `quota_exceeded` |
| Status reads in one minute | 120 | `rate_limited` |

A task is open until its run ends. A cancelled task that a device works on ends when the
device says that it stopped, so a cancel does not make room at once. A refused submit
costs nothing. A `retryAfterSeconds` is a hint, not a promise.

One Agent writes in one home at a time. So the second task of an Agent on a device waits
in the state `Queued`, also when the key may have more open tasks.

## Task tools

| Tool | Scope | Input | Result |
| --- | --- | --- | --- |
| `byok_whoami` | any key | `{}` | Key ID, label, scopes, runtimes, devices, limits and use |
| `byok_runtimes` | `tasks.read` | `{}` | For each device: the runtimes of the key, `installed` (`null` when the device is away), version |
| `byok_task_submit` | `tasks.dispatch` | `{ runtime, instruction, toolsets?, clientRequestId? }` | `{ taskId, state, deduplicated }` |
| `byok_task_status` | `tasks.read` | `{ taskId, waitSeconds? }` (0–50) | `{ taskId, state, finalMessage?, document?, artifacts, reason?, code?, retryable? }` |
| `byok_task_cancel` | `tasks.cancel` | `{ taskId, reason? }` | `{ taskId, state }` |
| `byok_task_list` | `tasks.read` | `{ cursor?, limit? (1–50, default 20), state? }` | `{ tasks: [{ taskId, runtime, createdAt, state }], nextCursor? }` |
| `byok_artifact_url` | `artifacts.read` | `{ taskId, index }` | `{ taskId, index, url, contentType, size }` |

A refusal is a result with `isError: true` and the JSON text `{ code, message, retryAfterSeconds? }`.

- **States.** `Queued`, `Waiting`, `Offered`, `Running` and `Stopping` are open.
  `Complete`, `Failed`, `Cancelled` and `Expired` are the end. A task that no device
  took within 24 hours expires.
- **Device.** Submit takes the first device of the key that reports the runtime now, then
  one that is offline (the task waits for it), then one that is online without it. With no
  paired device, or a device that cannot take the task, the answer is `unavailable`.
- **One try.** A failed task is not repeated. The Bot reads the reason and decides.
- **Waiting.** `byok_task_status` with `waitSeconds` watches the run until its state
  changes. When the MCP client cancels the call, only the wait ends, not the task.
- **Not accepted.** `workspace`, because the SDK has no workspace selection, and
  `resultSchema`, which only routines take.
- **Artifacts.** The daemon reports files while it works and names none in its last
  message, so its tasks list no artifacts. `byok_artifact_url` serves a device that names
  them. The URL is signed and expires (after 15 minutes by default).

The Host keeps the content of an ended run for `keepMs`. After that, a task still has its
state, but no message, document or artifact.

## Routine tools

| Tool | Scope | Input | Result |
| --- | --- | --- | --- |
| `byok_routine_create` | `routines.write` | `{ localId, schedule, task: { runtime, instruction, toolsets?, resultSchema? } }` | `{ routineId, lifecycle, nextAt, deduplicated }` |
| `byok_routine_list` | `routines.read` | `{ cursor?, limit? (1–50, default 20) }` | `{ routines: [{ routineId, localId, createdAt, lifecycle, nextAt, schedule, runtime, lastOccurrence? }], nextCursor? }` |
| `byok_routine_cancel` | `routines.write` | `{ routineId }` | `{ routineId, state: "completed" }` |

`schedule` is `{ minute, hour, tz }` with an optional `daysOfWeek`, or `dayOfMonth` with an
optional `month`. `tz` is an IANA zone.

`Routines` has the two methods that the alarm of a Host needs. `nextWake` tells when the
first routine is due. `advance` starts what is due: it submits the run
`<routineId>-<planned time>`, and the same commit moves the wake time of the row to the
next time. When the process stops before that commit, the routine is still due. When it
stops after it, the run is there and the routine is not due any more.

- A Host that was away for several planned times starts one run for them (`catch_up`).
- A cancel or a revoked key that comes first changes a row that the start checks, so
  nothing starts.
- When the device can no longer take the work, for example because it was revoked, that
  time is left out, and `lastOccurrence.refused` says why.
- When a device declines a run for now, the run is offered again after 5 and 15 minutes. A
  run that failed is not repeated, because it may have done something.
- `localId` is the ID that the Bot gives. The same `localId` with the same arguments
  returns the same routine, and with other arguments `idempotency_conflict`. A routine
  never changes: cancel it, and create one with a new `localId`.
- `lastOccurrence` has `plannedAt`, `trigger`, `taskId`, `attempts`, the `conclusion` when
  the run has ended, and its `document` when there is one. These task IDs are for this
  list only: `byok_task_status` answers `not_found` for them.
- A run that has started goes on after a cancel, and the list then shows how it ended.

## Storage

Keys, tasks, use and routines are rows in the SQLite file of the Host. The file has no raw
key, but it has the instructions of tasks and routines, so protect it and its backups. One
process at a time can have it open. Rows of tasks and keys are never removed, so that a
late repeat still finds its task.

## Tests

`ledger.test.ts` and `recovery.test.ts` need only a SQLite file. `recovery.test.ts` stops
the process just before and just after each commit, opens the file again, and checks that
nothing is lost and nothing happens twice. The other tests use the standard MCP client over
a loopback port, with the real daemon and a scripted runtime, or with the device simulator
of `@byok-sdk/testkit`. No test needs a model or an account.

```sh
bun run --cwd examples/byok-mcp-server typecheck
bun run --cwd examples/byok-mcp-server test
```
