# @byok-sdk/example-basic

End-to-end demo for the BYOK SDK.
A hono server opens a Host of `@byok-sdk/host` in its own process, on one SQLite
file, and serves a single plain-HTML/JS page (no frontend build step). A separate `byok-agent` daemon process (from
`@byok-sdk/cli`) runs on "the user's machine", uses authenticated
long-poll HTTP for both directions, and drives the local coding-agent
runtimes it detects (`pi`, `claude`, `codex`).

`server.ts` runs with the SDK defaults and is meant to be copied as is: do not
shorten `longPollHoldMs` to work around a readiness problem.
`quickstart-smoke.test.ts` starts the unmodified file and runs this loop with a
stub runtime on every CI run. `packed-cases.ts` runs it with a SQLite file on the
packed npm packages, outside the repository; `scripts/release/packed-examples.mjs`
installs and starts it.

**This example has no login.** Anyone who reaches its port can pair a machine,
start tasks and read their results. Put the login of your product before every
`/api/*` route before you make it reachable from outside your machine.

Not published — this package is `private` and lives under `examples/`.

## Prerequisites

Node.js 24.22.3 or newer is required.

From the repo root:

```sh
bun install
bun run build
```

The workspace install includes the exact supported
`@earendil-works/pi-coding-agent` package. Authenticate Pi with your own
provider credentials; the SDK does not own them. `BYOK_PI_BIN` is the explicit
override for a version-matched Node sidecar or test fixture.

## Run it

**Terminal 1 — the server:**

```sh
bun run --filter @byok-sdk/example-basic dev
```

Starts the hono app on `http://localhost:8787` (override with `PORT`).

**Terminal 2 — the daemon**, pointed at an isolated store dir so it never
touches `~/.byok`:

```sh
cat > /tmp/byok-example-config.json <<'EOF'
{
  "productName": "BYOK Example",
  "productId": "byok-example-basic",
  "serverUrl": "http://localhost:8787",
  "storeDir": "/tmp/byok-example-store",
  "agentHome": { "hostStorageRoot": "/tmp/byok-example-home" },
  "agentEgress": {}
}
EOF

# Get a pairing code from the web page (step 1 below) first, then:
node packages/cli/dist/bin/byok-agent.js pair <code> --server http://localhost:8787 --config /tmp/byok-example-config.json
node packages/cli/dist/bin/byok-agent.js start --config /tmp/byok-example-config.json
```

(`@byok-sdk/cli` ships the `byok-agent` bin; an installed copy takes the same
`pair` and `start` arguments. Invoking `dist/bin/byok-agent.js` directly here
avoids requiring a global or linked install for the demo.)

`productId` in the daemon config **must** match the server's
`BYOK_EXAMPLE_PRODUCT_ID` (defaults to `byok-example-basic` on both sides —
see `server.ts`); a mismatch is rejected by authenticated HTTP admission.

**Browser:** open `http://localhost:8787`.

1. Click **Create pairing code** and copy it into the daemon's `pair` command
   above.
2. Wait for the daemon to report that the server accepted it: `byok-agent
   start` prints a JSON Lines record with `kind: "lifecycle"` and
   `lifecycle: { phase: "running", connection: "open" }`, and
   `byok-agent status` shows the same `phase=running connection=open`. The
   earlier `{"kind":"daemon-started",...}` record only means local startup finished; it is
   printed before the server has answered. Once the daemon is open, the machine
   appears under **Connected machines** (polled every 2s). If the daemon ends
   with a halted `lifecycle` record or `daemon halted: ...`, follow the
   remedy it prints.
3. Enter an instruction and click **Dispatch**. The runtime list shows the
   runtimes the connected daemon detected and reported (the chips under
   **Connected machines** are the same report). A runtime whose credentials
   were not found is marked "(no credentials detected)", and **Dispatch** is
   disabled while no machine is connected.

   The server submits the task as a *run* (`runs.apply`), for the one Agent of
   the example (`byok-example`). An Agent home has one writer at a time, so a
   second task for the same machine is `Queued` and starts when the first one has
   ended. A run can have several attempts; this example allows one, and the device
   knows it as `<taskId>.1`. In the same commit as the run, the server writes a
   small row of its own with the instruction. `GET /api/tasks` lists these rows.

   The feed shows the state of the task, the progress and artifacts of the Agent
   and its approval requests. `task-events-route.ts` makes it from `app.watch`, as
   server-sent events. A stream starts with the stored state and the latest output,
   so a browser that reconnects needs nothing to go on from, and the page just
   starts its log again. Progress is stored nowhere: after a restart of the server,
   the feed shows the state and what comes next. The task has a `latest-value`
   egress policy, so the daemon may send only the latest progress event of each
   batch.

   The buttons call `runs.decideApproval` and `runs.cancel`. A cancelled task is
   `Stopping` until the device says that it stopped. `"agentEgress": {}`
   gives the daemon the default egress policy, which is the one the server
   sends; the daemon declines an offer whose policy differs.

## Persistent storage

The server keeps its state in one SQLite file, `examples/basic/data/byok.sqlite`
(ignored by Git); override it with `BYOK_SQLITE_PATH=/absolute/path/to/byok.sqlite`.
It holds the paired devices, the tasks with their results, the messages that a
device has not taken yet, and the artifacts. What only matters for a moment
(presence, pairing codes that nobody used, message drafts, progress) is in memory,
and a restart loses it. One process at a time can have the file open. The server
does not start when it cannot open the file.

`keepMs` says how long the content of a finished task stays (30 days here, seven
days at least). After that, only the outcome is left. The row of the example keeps
the instruction until the product writes something else there.

A restart also ends the access tokens of the devices, because `server.ts` sets no
`tokenSigner`. Each device gets a new token with its key, without a new pairing.

To exercise restart readback manually, dispatch a task, stop the
server with `Ctrl-C`, and run the same command again with the same
`BYOK_SQLITE_PATH`. The task is still in `/api/tasks`, its artifacts can still be
downloaded, and the device reconnects without another pairing.

`GET /api/blobs/:blobId/url` returns a download address that works for a short
time, or `404` when this product has no such blob. The SDK checks only the product.
If your product has several users, check in this route that the user may see the
task. `POST /api/machines/:deviceId/revoke` ends the open tasks of a device and its
access.

## Provider API key (for a *real* pi run)

`pi` needs a model provider credential to actually call an LLM. Set one of
the env vars pi/the adapter recognize before starting the daemon, e.g.:

```sh
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY, GEMINI_API_KEY, etc.
```

Without one, pi's `prompt` call fails immediately with "No API key found..."
and the task reports `task.fail`. This is normal, expected fail-closed
behavior, not a bug.

## Testing with z.ai GLM

`pi` (`@earendil-works/pi-coding-agent`) already ships a **built-in**
`zai` provider — no extension, no `models.json`, no code change anywhere in
this SDK is needed. The pinned pi release (1.9.1, `piRuntimePin` in
`@byok-sdk/worker`) defines it as:

```
provider: "zai", api: "openai-completions", baseUrl: "https://api.z.ai/api/coding/paas/v4"
```

The separate `zai-coding-cn` provider uses `ZAI_CODING_CN_API_KEY` for the
mainland-China endpoint.

### Exact model IDs (from the pinned pi 1.9.1 bundled registry)

```
zai/glm-4.7            (204.8K context, 131K max output)
zai/glm-5-turbo        (200K context,   131K max output)
zai/glm-5.2            (1M context,     131K max output)
zai/glm-5.2-highspeed  (1M context,     131K max output)
zai/glm-5.3            (1M context,     131K max output)
zai/glm-5.3-flash      (1M context,     131K max output)
zai/glm-5.3-highspeed  (1M context,     131K max output)
zai/glm-5.4            (1M context,     131K max output)
```

(`glm-4.7` remains a conservative default; newer accounts may prefer
`glm-5.2`.)

### Config mechanism

The byok-sdk `PiAdapter` never passes `--model`/`--provider` on pi's command
line (`pi-adapter.ts` only adds `--mode rpc`, an optional fail-closed
`--session <ref>`, plus
its host `--config`) — so GLM has to be pi's own **default** model, set
once, rather than something byok selects per task:

1. **API key** — the installed pi's env-var-to-provider map
   (`@earendil-works/pi-ai`'s `env-api-keys.ts`) recognizes exactly
   `ZAI_API_KEY` for the `zai` provider. None of `Z_AI_API_KEY`,
   `ZHIPUAI_API_KEY`, `ZHIPU_API_KEY`, `GLM_API_KEY`, or `BIGMODEL_API_KEY`
   are recognized by pi itself (they're other tools' conventions for the same
   underlying z.ai/Zhipu/GLM account) — only `ZAI_API_KEY` works here:

   ```sh
   export ZAI_API_KEY=your-z.ai-coding-plan-api-key
   ```

2. **Default model** — write (or merge into) `~/.pi/agent/settings.json`:

   ```json
   {
     "defaultProvider": "zai",
     "defaultModel": "glm-4.7"
   }
   ```

   (Want full isolation from your real `~/.pi/agent/`? Run the daemon with
   `HOME` pointed at a scratch directory instead, e.g.
   `HOME=/tmp/byok-glm-home node packages/cli/dist/bin/byok-agent.js start ...`,
   and put `.pi/agent/settings.json` under that scratch `HOME` instead.)

3. **Do not set `BYOK_PI_BIN`** for this — leave it unset so
   `resolvePiBin()` selects the `pi` executable of the pinned
   `@earendil-works/pi-coding-agent` package installed with `@byok-sdk/worker`.
   There is deliberately no lookup of a globally installed `pi`.

4. Run the daemon exactly as in "Run it" above (`pair` then `start`) with
   `ZAI_API_KEY` exported and the settings file in place, then dispatch:

   ```sh
   curl -s -X POST http://localhost:8787/api/tasks \
     -H 'content-type: application/json' \
     -d '{"deviceId": "<id from GET /api/machines>", "instruction": "Create a file named hello.txt containing '"'"'hello from GLM'"'"'", "runtime": "pi"}'
   ```

   or use the web UI's dispatch form with that same instruction. Verify via
   the task's SSE feed / `GET /api/tasks/:taskId`: `state: "Complete"`, and
   `hello.txt` actually written into the task's Agent home
   (`<hostStorageRoot>/agents/<agentId>/hello.txt`) containing `hello from GLM`.

### Verified mechanism, blocked on a real key

Empirically verified end-to-end **except** the final live-inference call
(no `ZAI_API_KEY`-shaped key was present in the environment this was
verified in — checked presence-only: `ZAI_API_KEY`, `Z_AI_API_KEY`,
`ZHIPUAI_API_KEY`, `ZHIPU_API_KEY`, `GLM_API_KEY`, `BIGMODEL_API_KEY` were
all absent):

- `pi --list-models` (offline, with a dummy `ZAI_API_KEY` and the
  `defaultProvider`/`defaultModel` settings above) correctly lists exactly
  the bundled `zai` models (verified with Pi 1.2.0) — confirms the config is
  recognized.
- `pi -p "say hi"` (an earlier check on an older pi release; same setup, no `--provider`/`--model` flags, dummy key)
  produced `401 token expired or incorrect` — a genuine response from the
  real `api.z.ai` endpoint, confirming the request really is routed to z.ai
  by default, authenticated with the configured key, with no further config
  needed. A real key in place of the dummy one is the only missing piece.

The pi `authPresent` probe (`adapters/pi/auth-presence.ts`) counts the
`ZAI_API_KEY` env-var name, and also a `zai` login stored in pi's own
`auth.json` (when `zai` is pi's default provider or no default is set), so a configured GLM runtime is reflected in the example's runtime
chip.

## Permission mode

The dispatch form only asks for an instruction + runtime. The offer carries no
permission policy: the user's own agent configuration applies, and what an agent
would ask is refused ([ADR-037](../../docs/adr/ADR-0037-minimal-guardrails.md)).

## Debugging a stuck task

If a dispatched task never claims, check the daemon's stdout for a
`task.fail` reason — most likely a corrupt/missing required pi install, an
explicit sidecar path that cannot execute, or an unsupported offer field.
`byok-agent start` logs daemon status every 5s.

## Goal and btw Host integration

See the private [goal/btw Host reference](./goal-btw-usage.md) for bounded goals and independent side questions using [goal-btw.ts](./goal-btw.ts). It keeps its own state and uses only public SDK APIs; `server.ts` does not use it.

The daemon needs Agent-home support, the matching `agentEgress.policy` and
a durable terminal journal, which every daemon has. Offers carry the example's frozen schema; the runtime calls the SDK `submit_result` tool. On Host restart, recover pending
records by exact taskId before reconciling their results. Drive
`tickGoal` from your Host scheduler; no timer or per-step limit is supplied.
`acceptGoalResult` must be idempotent and verify product evidence. This is a
copy-and-own SQLite reference for one Host scheduling worker, with independent
Host storage; it is not a production multi-worker scheduler or SDK storage API.

### Host clarification (copy-and-own)

For asynchronous SaaS Bot questions, see [clarification-usage.md](clarification-usage.md)
and the `clarification.ts` / `clarification-store.ts` reference. It persists
single-choice/text tickets and answers, retries notifications, and dispatches a
new run after an answer. It is not an SDK API or native Pi ask tool.
