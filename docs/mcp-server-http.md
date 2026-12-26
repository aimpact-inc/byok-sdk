# MCP server over Streamable HTTP

`@byok-sdk/device/mcp-server/http` exports `createMcpHttpServer`.
It frames the existing tools-only MCP core over Web `Request` and `Response`.
It does not start a listener. The Host mounts it at one MCP endpoint.
The existing `@byok-sdk/device/mcp-server` stdio entry stays unchanged.

```ts
import { createMcpHttpServer } from '@byok-sdk/device/mcp-server/http';

// Create one instance for each authenticated caller. Keep it across requests.
const mcp = createMcpHttpServer({
  origin: 'https://host.example',
  serverInfo: { name: 'host-tools', version: '1' },
  tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
  callTool: async ({ arguments: args }) => ({
    content: [{ type: 'text', text: JSON.stringify(args ?? {}) }],
  }),
});

// After Host authentication, route the caller's MCP requests here.
const response = await mcp.fetch(request);
// On caller revocation or Host shutdown:
mcp.close();
```

The Host owns authentication, caller selection, TLS, routing and network deadlines.
Select the instance from trusted authenticated state. Do not share an instance
between callers or select it from an MCP session header. A session ID is not an
authentication credential. Per-Bot keys, scopes and quotas belong to beta B2.
Mount only the intended endpoint. Bind local listeners to loopback.

## Stateless tools on runtimes without instance affinity

Set `sessionMode: 'stateless'` when each request may reach a different instance.
The default remains `stateful`. No session ID is issued or retained in stateless
mode; each POST uses and releases its own tools-only core. For a Workers-style
Host, authenticate every request before constructing caller-scoped options:

```ts
export default {
  async fetch(request: Request) {
    const caller = await authenticateCaller(request); // Host implementation
    if (!caller) return new Response('Unauthorized', { status: 401 });
    const mcp = createMcpHttpServer({
      origin: 'https://host.example',
      sessionMode: 'stateless',
      serverInfo: { name: 'host-tools', version: '1' },
      tools: toolsForCaller(caller),
      callTool: call => callToolForCaller(caller, call),
    });
    try { return await mcp.fetch(request); }
    finally { mcp.close(); }
  },
};
```

Authentication and authorization above are Host-owned functions, not SDK exports.
Never choose caller identity from an MCP header. This entry uses Node streams,
crypto and Buffer; Workers deployments need Node compatibility support and must
qualify their bundle/runtime. Tests simulate independent isolates using two
instances and the standard MCP client; no deployed Workers qualification is claimed.

After initialize, send `MCP-Protocol-Version` on every POST. Missing headers
return 400 because the HTTP fallback revision `2025-03-26` is not implemented.
Unsupported versions, malformed JSON/envelopes and invalid Origins remain
rejected before tool dispatch. Supplying a session ID returns 400. GET and
DELETE return 405. `toolsListChanged` is rejected at construction. Ordinary
tool calls requesting progress streams via `_meta.progressToken` return 400
before dispatch because stateless mode does not support SSE. Ordinary
notifications return 202; cross-request cancellation notifications return 400,
since no request registry is shared between calls or instances. A disconnected
HTTP client does not cancel its call. Host shutdown still aborts active calls.

There is no session expiry, DELETE-based invalidation, replay/id deduplication
across requests, SSE or external session store in this mode. Request IDs may
repeat on separate POSTs. `maxSessions`/`idleTimeoutMs` affect only stateful mode;
body, pending-call and running-tool bounds remain per instance. A Host creating
an instance per request must enforce its own aggregate concurrency limits.
The DELETE/expiry acceptance in #607 applies to stored sessions, not this
stateless alternative; it is not claimed as completed here.

## Default stateful HTTP contract

The transport follows the [MCP 2025-11-25 Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
It supports protocol revisions `2025-11-25` and `2025-06-18`.
Legacy `2024-11-05` remains available on stdio only.
It implements no legacy HTTP+SSE fallback and no 2026-era protocol extensions.

- POST accepts `application/json`. Accept must include `application/json` and `text/event-stream`.
- Initialization returns one JSON response and a cryptographically random `Mcp-Session-Id`.
- Later requests must carry that session ID. Unknown or expired IDs return 404.
- A supplied `MCP-Protocol-Version` must be supported and match the session.
  If omitted after initialization, the session supplies the negotiated version.
- Notifications return 202 with no body. Requests normally return JSON. A `tools/call`
  with a string or finite-number `_meta.progressToken` returns a bounded POST SSE
  stream containing that call's progress and final response. Concurrent token reuse
  within a session is rejected. Invalid envelopes
  retain the core's validation. Malformed JSON and unsupported input return 400.
- DELETE closes the session and aborts active MCP calls. It returns 204.
- GET returns 405 by default. Supplying `toolsListChanged` enables one SSE stream
  per session. It sends only the core's notifications. A second open GET returns 409.
- GET SSE has no replay log or event IDs. List-change notifications without an open stream are
  dropped. A full 4 MiB stream queue closes that stream. Clients can open another.
- Cancelling a progress POST response stream aborts its call; exhausting its 4 MiB
  queue also aborts that call and errors the unfinished stream. Session disposal
  likewise errors unfinished streams, rather than presenting a successful EOF. Ordinary JSON response
  disconnection retains its existing behavior. An explicit
  `notifications/cancelled` aborts its call signal and ends the original POST with
  202 (or closes an already-started progress stream). The core suppresses late
  results and progress. It does not cancel a byok task.

Configure `origin` from trusted Host configuration. It must be one canonical
HTTPS origin or loopback HTTP origin, without a trailing slash or credentials.
An absent Origin is accepted for native clients. A present Origin must match
the configured origin, or one entry of the optional `allowedOrigins` list,
exactly, on POST, GET and DELETE. Other values return 403. Each
`allowedOrigins` entry has the same validation as `origin`. The list comes from
trusted Host configuration, never from a request. This transport sends no CORS
headers. For browser clients on loopback, mount it through `listenLoopback`
with the same `allowedOrigins`; that listener answers preflight and adds the
CORS response headers (see the
[host README](../packages/host/README.md) and [`listenLoopback`](spec.md#embedded-server-loopback-listener)).

## Bounds and ownership

The default request-body cap is 4 MiB. `maxBodyBytes` can lower it.
Declared length, streamed bytes and the encoded core message are checked before
MCP dispatch. A JSON number can grow when encoded. An oversized encoded message
returns 413 for that POST and preserves the session and its other calls.
The parser rejects invalid UTF-8. `maxOutboundFrameBytes` keeps the core's
1 MiB default. An oversized tool result becomes a tool error; the session goes on.
The inherited core writer also closes a session above 4 MiB or 256 pending frames.

`maxSessions` defaults to 64. At capacity, admission evicts the oldest session
with no pending core reply. It returns 503 when every session has a pending reply.
This covers standard clients that close their connection without sending DELETE.
`idleTimeoutMs` defaults to 15 minutes. A session expires only when it has no
pending core reply. An open SSE GET alone does not reset that idle time. Expiry
or eviction closes its stream. The client must initialize again after a 404.
`maxInFlight` defaults to 64. It bounds concurrent body reads, pending replies
and running tools for the instance. A cancelled or closed tool still counts
until its handler settles. This prevents new sessions from bypassing the bound.
These are transport resource bounds. They are not caller billing or quotas.
The Host must also bound response writes and apply network read deadlines.

`close()` is idempotent. It cancels body readers, aborts call signals, closes
streams, releases emitter subscriptions and resolves pending POSTs with 503.
It does not wait forever for a handler that ignores its signal.

## B1 evidence and design trace

P1: `mcp-server/index.ts` owns MCP method routing and stdio framing. Its injectable
streams are the reuse boundary. The new HTTP subpath does not change that entry
or the four reserved helpers. No new runtime dependency is required.

P2: a real loopback socket carries a standard `@modelcontextprotocol/client`
`StreamableHTTPClientTransport` request into `fetch`. The framing selects the
session, forwards the message through the core's streams, and maps its response
back to that HTTP POST. The core owns tool results, errors and cancellation.
GET carries optional `list_changed` events from the same core subscription.

P3: reuse the existing stream boundary instead of duplicating method handlers.
The HTTP build imports the published stdio core instead of bundling a second
copy. A distribution test verifies that the public `McpServerToolError` retains
its custom code and data through the HTTP entry.
Keep HTTP session state separate from task state. Keep caller authentication
with the Host. The standard client proves the generic transport without a
Grok Bot account, provider credential or model request.

The tests are in `packages/device/src/__tests__/mcp-server-http.test.ts`.
They exercise both supported versions, errors, cancellation, independent clients,
Origin refusal, byte limits, session limits, disposal, idle expiry and bounded SSE.
Existing stdio core and interop assertions are unchanged.
The release checks for S0 items 1–4 remain open under the plan's
2026-10-19 19:24 SGT ruling. This transport does not claim that client acceptance.

### Verification record: 2026-10-19

Node `v24.21.0`, Bun `1.4.3`, macOS arm64. The final full build ran before
the final root test, so the distribution smoke used fresh build output.

| Command from the repository root | Result |
| --- | --- |
| `bun run build` | Exit 0. |
| `bun run typecheck` | Exit 0. |
| `bun run test` | Exit 0. 9,669 Vitest tests passed; 237 skipped. All 10 Node tests passed. |
| `bun run check:api-surface` | Exit 0 in check mode. All 9 package goldens match. |
| `bun run check:version-authority` | Exit 0. |
| `bun run --cwd packages/client test src/__tests__/mcp-server-http.test.ts src/__tests__/mcp-server-core.test.ts src/__tests__/mcp-server-interop.test.ts` | Exit 0. 91 tests passed. |

The optional Docker/Postgres substrate was not started. Skips are not verified
cases. No paid model run or external client account was used. Read-only Claude
Opus review, round 2, accepted the five fixes conditional on the final root test.
That condition is now met. No existing test assertion changed.

One optional Low remains from source review. It was not reproduced: admission
can evict a session while its POST body is still being read. That POST returns
503 before MCP tool dispatch. The Host must handle this transport failure.

## Tool metadata and progress

Both stdio and HTTP tool definitions accept optional `title`, `annotations` and
`outputSchema`. These are caller-owned protocol metadata, passed through without
inferring permissions or validating handler output. `structuredContent` remains
part of the verbatim result. Existing input schema, description and `_meta`
behavior and core-owned capabilities are unchanged.

A handler receives `call.progress(progress, total?, message?)`. When the request
supplies `_meta.progressToken`, this emits `notifications/progress` with that
exact string or numeric token (including empty string and zero). Values must be
finite and strictly increase for that call; supplied total must be finite and
message must be a string. Invalid handler progress throws `TypeError`. Without a
token, or after cancellation, completion or server close, it is a no-op. Malformed
tokens are rejected before handler dispatch. Progress does not extend task
lifetimes, confer authority, or change cancellation semantics.

The official TypeScript client 2.0.0 defers notification callbacks but retires
request tokens synchronously when a result arrives. Progress immediately followed
by the result in the same incoming burst can therefore be emitted correctly yet
miss that client's callback. The SDK does not delay results to mask this client
behavior. Interop fixtures acknowledge work stages before completion; separate
raw-wire tests verify immediate progress bursts and final response ordering.
