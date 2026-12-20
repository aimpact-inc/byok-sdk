# OpenCode with npm OAR

Run on macOS with Node 24.22.3 or later and one or more installed OpenCode CLIs. Build the workspace first so the adapter can import BYOK core and protocol.

```sh
bun ci && bun run build
bash packages/client/src/__tests__/runtime-contract/opencode-npm/verify.sh "$(command -v opencode)"
```

## Built adapter

Use `verify.sh --adapter-only` with a scripted ACP executable. The probe loads the public client and OpenCode entries from the workspace build. The [driver](../../../adapters/opencode/npm-driver.mjs) and relay ship under `dist/adapters/opencode`. Model discovery uses the shared `dist/adapters/npm-reader-worker.js`. The client build checks their source maps and the public adapter for vendored OAR inputs.

The [record observer](../../../adapters/opencode/npm-records.mjs) accepts a prompt failure class only when the same frame supplies native evidence. ACP auth-required, a process exit, and the recognized OpenCode provider quota and rate-limit names retain their classes. A message alone yields `unknown` and cannot trigger a model switch. The relay records whether a matching prompt had any text, reasoning or tool activity before its error. A switch requires explicit evidence that the error preceded all such activity. The adapter still drains pending updates during disposal and applies the remaining switch conditions.

The public OAR catalog API accepts a timeout. To honor an earlier caller cancellation, a cache miss runs the query in a short-lived Node process. Disconnecting it runs OAR's own native child cleanup before the worker exits. The probe checks both the v1 command and the v2 foreground server by PID. With real CLIs it also checks fresh and cached discovery against a loopback provider.

## Installed package and Windows

Use a clean checkout and verified native helper inputs as described in the release workflow. The artifact directory must be new or empty. The last command accepts `all`, `esm`, `cjs` or `sea` followed by one or more absolute CLI paths. On Windows use the native executable or a recognized global npm launcher. The relay uses BYOK's command resolver and starts the resolved program without a shell.

```sh
node scripts/release/pack-and-smoke.mjs --out-dir "$ARTIFACTS"
SEA_NODE=/path/to/node26 node packages/client/src/__tests__/runtime-contract/opencode-npm/verify-package.mjs "$ARTIFACTS" all /absolute/path/to/opencode
```

The probe checks SHA-256 against the release manifest and installs the client, server, cloud, core and protocol tarballs into a temporary Host. It loads the installed packaging plugin, compiles the Host outside the checkout and runs with a fresh home. An in-memory embedded server pairs a daemon and checks the final answer after dispatch to a real CLI using a loopback model. The client root, adapter factory and OpenCode subpath then exercise a fresh turn, history on resume, refusal of an unanswered permission request and interruption of a pending model request. The probe checks that the model-fetch opt-out prevents requests to the model catalog.

Keep the installed client and its dependencies on disk alongside the Host bundle. The ESM driver and reader worker load OAR from the installed client. The SEA recipe ships a regular Node executable beside the Host and puts that directory on the relay's PATH. Set `SEA_NODE` to a Node build with `--build-sea` support. The Node running the verification script supplies the sidecar. Bun 1.5.0 builds the workspace. Its standalone runtime lacks the Node worker locks used by queue admission.

## Cancelling a queued start

Use `verify.sh --queue-only` to run the offline handshake fixture without an installed CLI. The fixture holds one initialize request, cancels a waiter using a symlink to the same store, and leaves its successor queued. An independent store must open while the first is held. After release, the successor must open and the cancelled process must have no start record.

The [BYOK session opener](../../../adapters/opencode/npm-session.mjs) admits isolated starts before calling npm OAR. It keys a process-local Node lock by the resolved OpenCode data directory, including any missing tail. The queue wait is limited to 60 seconds. A pending abort withdraws the request before dispatch. Once dispatched, OAR owns the native initialize timeout and process tree. A successful initialize releases the lock without waiting for the turn. An open failure also releases it. A session returned after caller cancellation is disposed before the caller receives the cancellation.

All OpenCode sessions sharing a store must enter through the opener. A direct call to npm OAR's session method would bypass admission.

## Child updates at the prompt boundary

Use `verify.sh --child-only` to reproduce the ordering case. The fixture sends a valid tool call and result, then writes the root answer and two more child updates in one stdout write. The npm observer can see both late updates before its turn end. A timer or a check of the last delivered event cannot recover the original order.

The relay tracks unanswered ACP prompt IDs by root session. A matching response, including an error, closes that request. The relay marks out-of-turn child updates in ACP metadata. Status notifications, root output and valid child calls continue through the normal path. Consume the session through `observeOpenCodeRecords` for the BYOK view. Both replay and live delivery retain late native evidence as `opencode/session/child_update/after_answer` with an empty event list. The npm package's own event timeline remains unchanged.

With bounded retention, OAR can remove a frame's native payload while keeping its event kinds. BYOK retains the sequence numbers and decisions for late updates and uncorroborated failures without retaining native payloads. The probe uses a one-byte retention limit to verify replay after elision.

## Native permissions

Each CLI runs in its own disposable home. A loopback provider scripts the same shell operation in a fresh session and after resume. No provider account is needed. The test checks the marker file, the request ID and reply, and the original fixture configuration bytes.

## Why BYOK answers an ask

The [OpenCode adapter contract](../../../../../../docs/adapter-capabilities.md#opencode-implementation-and-qualification-1538) preserves native settings. The daemon's `all` mode adds no BYOK preflight. It does not represent the user's answer to a new native question. Only OpenCode determines which actions need that answer. The adapter still cannot promise per-call `auto` coverage.

| Native decision | Expected outcome in both turns |
| --- | --- |
| Allow | The tool writes the marker without intervention. |
| Ask | The BYOK process answers the ACP request with `cancelled` before it reaches OAR. No file is written. |
| Deny | The tested CLI omits the shell tool. There is no request for BYOK to answer and no file is written. |

The relay uses the public ACP stream and method definitions. OAR owns the isolated process group. No global spawn hook, post-execution filtering or modification of either npm package is involved. The fixture-only observer records the synthetic tool title, kind, request ID and reply inside the temporary home. Production configuration must never supply a receipt path.

This relay costs one process per active OpenCode session and parses the ACP stream. Replace it with a native OAR refusal option when that option passes the same checks. A release that intentionally changes how a cancelled turn ends needs a fresh observation. Versions 1.19.5 and 1.19.6 continued to completion. Versions 2.3.0, 2.5.1 and 2.6.6 returned an aborted turn.
